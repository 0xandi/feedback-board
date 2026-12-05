import { background, safeReport } from "./background.js";
import { createChangelogCache } from "./changelog.js";
import { configFor, resolveConfig, type SpaceConfig } from "./config.js";
import { BoardError, notFound } from "./errors.js";
import { createHandler } from "./handler.js";
import { migrateTo, readVersion, SCHEMA_VERSION } from "./migrations.js";
import { likePatterns, queryPrefixes, rank, searchText } from "./search.js";
import { createStorage, FILING_LEASE, retryDeadlocks, shownToOthers, type CardRow, type Viewer } from "./storage.js";
import { createSync } from "./sync.js";
import {
  createNotifier,
  follow,
  markSeen,
  readUpdates,
  recordStageChange,
  SEEN_IDS_MAX,
  unfollowVoter,
  UPDATES_MAX,
  type CardEvent,
} from "./updates.js";
import {
  KINDS,
  STAGES,
  type BoardConfig,
  type BoardUser,
  type Card,
  type CardContext,
  type CardDetail,
  type CardEdit,
  type CardKind,
  type ChangelogResult,
  type ForgetResult,
  type ImportCard,
  type ListResult,
  type NewCard,
  type Sql,
  type Stage,
  type SyncResult,
  type TriageResult,
  type UpdatesResult,
  type UserExport,
} from "./types.js";

export interface BoardApi {
  list(user: BoardUser, options: { space?: string; kind: CardKind }): Promise<ListResult>;
  /** `asTeam: true` (operators only): a team card, published at once, without the per-user limits. */
  create(user: BoardUser, input: NewCard): Promise<{ card: Card }>;
  /**
   * Title and body while editable; `shareable` at any time (author only).
   * Operators change the title and body of team cards at any time.
   */
  edit(user: BoardUser, cardId: string, input: CardEdit): Promise<{ card: Card }>;
  /** The author's editable card; for operators a team card nothing is merged into. */
  remove(user: BoardUser, cardId: string): Promise<void>;
  vote(user: BoardUser, cardId: string, on: boolean): Promise<{ card: Card }>;
  similar(user: BoardUser, options: { space?: string; kind: CardKind; text: string }): Promise<{ cards: Card[] }>;
  /**
   * Operator: user cards waiting for triage (not hidden, merged or published,
   * stage received), oldest first. `kind` omitted gives both; `limit` 1..100, default 20.
   */
  triage(user: BoardUser, options?: { space?: string; kind?: CardKind | null; limit?: number }): Promise<TriageResult>;
  /** Operator: one card with operator fields and the cards merged into it. */
  get(user: BoardUser, cardId: string): Promise<CardDetail>;
  /** Unseen updates on followed cards in the space. `limit` 0..50 (default 50); 0 only counts, in one query. */
  updates(user: BoardUser, options?: { space?: string; limit?: number }): Promise<UpdatesResult>;
  /** Marks updates seen: on `cardIds` only (at most 100; unknown ids are ignored), or all when omitted. */
  markSeen(user: BoardUser, cardIds?: string[], options?: { space?: string }): Promise<{ unread: number }>;
  /** Operator, with or without a tracker. `on = false` undoes a hide. */
  hide(user: BoardUser, cardId: string, on?: boolean): Promise<{ card: Card }>;
  /**
   * Operator, with or without a tracker. Without one it sets or clears the
   * publication; with one it stores the operator decision, which overrides the
   * tracker and which sync never changes (FB-0009). A rewritten title or body
   * replaces the card text and wins over text from the tracker. Publishing a
   * card its author did not share is a `conflict`.
   */
  publish(user: BoardUser, cardId: string, options?: { on?: boolean; title?: string; body?: string }): Promise<{ card: Card }>;
  /** Operator, only without a tracker. Cards merged into it show the new stage. */
  setStage(user: BoardUser, cardId: string, stage: Stage): Promise<{ card: Card }>;
  /**
   * Operator, with or without a tracker (FB-0014): merges the card into
   * another published card of the same space and kind, or moves it there when
   * it is merged already.
   */
  merge(user: BoardUser, cardId: string, into: string): Promise<{ card: Card }>;
  /** Operator, with or without a tracker: the card stands on its own again. */
  unmerge(user: BoardUser, cardId: string): Promise<{ card: Card }>;
  /** FB-0011: deletes the user's votes, follows and unpublished cards; anonymises published ones. All spaces. */
  forgetUser(userId: string): Promise<ForgetResult>;
  /** FB-0011: the user's cards, votes and follows. All spaces. */
  exportUser(userId: string): Promise<UserExport>;
  /**
   * Server only: inserts unpublished cards with their author follow, skipping limits.
   * Sync does not file them unless `file: true`; `refile(id)` files one later.
   * Imported cards never count toward `openCardsPerUser`.
   */
  importCards(rows: ImportCard[], options?: { file?: boolean }): Promise<{ ids: string[] }>;
  /**
   * Server only: files a card again that sync stopped, clearing its attempts,
   * error and backoff. For a card stopped with "outcome unknown", check the
   * tracker first: the card may already be there.
   */
  refile(cardId: string): Promise<void>;
  sync(options?: { force?: boolean }): Promise<SyncResult>;
  /** The changelog, newest first. Takes no user: call it after your own session check. */
  changelog(): Promise<ChangelogResult>;
  /** Brings the schema to the latest version. Safe to call on every start. */
  migrate(): Promise<{ from: number; to: number }>;
  /**
   * Server only: the schema version the database records (`current`, 0 when
   * the board has no tables yet) and the one this release needs (`required`).
   * Reads only; `npx feedback-board doctor` calls it.
   */
  schemaStatus(): Promise<{ current: number; required: number }>;
}

export interface Board {
  /** Web-standard handler; mount it under any base path. */
  handler(request: Request): Promise<Response>;
  api: BoardApi;
}

/** What the handler needs beyond the api for operator keys. Internal. */
export interface KeyAccess {
  /** Marks this user object as an operator by key: the api then skips `isOperator`. */
  asOperator(user: BoardUser): BoardUser;
  /** Counts one request of the key; throws `rate` over `operatorKeyRequestsPerMinute`. */
  countRequest(name: string): Promise<void>;
  /** Runs a hook after the response; its failure goes to onError. */
  fire(where: string, cardId: string | undefined, fn: () => unknown): void;
}

const TRIAGE_DEFAULT = 20;
const TRIAGE_MAX = 100;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A card id prefix an operator may give instead of the full id (the CLI, FB-0013). */
const ID_PREFIX = /^[0-9a-f-]{8,35}$/i;
const CONTEXT_KEY = /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/;
const LOCALE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/;
const MIN_TITLE = 3;

/** ISO 8601 date and time with `Z` or an offset, e.g. `2023-01-01T00:00:00Z`; a bare date is not enough. */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;
/** Also rejects days a month does not have (`2023-02-30`), which `Date.parse` rolls over and Postgres refuses. */
const isIsoTime = (v: unknown): v is string => {
  if (typeof v !== "string" || !ISO_TIME.test(v) || !Number.isFinite(Date.parse(v))) return false;
  const [y, m, d] = v.slice(0, 10).split("-").map(Number) as [number, number, number];
  return d >= 1 && d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
};

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function invalid(message: string, detail?: BoardError["detail"]): never {
  throw new BoardError("invalid", message, detail);
}

function cardIdOf(id: unknown): string {
  if (typeof id !== "string" || !UUID.test(id)) throw notFound();
  return id.toLowerCase();
}

function spaceOf(space: unknown): string {
  const value = space ?? "default";
  if (typeof value !== "string" || value.length < 1 || value.length > 200) {
    invalid("The space must be 1 to 200 characters", { field: "space" });
  }
  return value;
}

function userOf(user: unknown): BoardUser & { space: string } {
  if (!isObject(user) || typeof user.id !== "string" || user.id.length === 0) {
    throw new BoardError("unauthorized", "Sign in to use the board");
  }
  return { id: user.id, space: spaceOf(user.space) };
}

function titleOf(value: unknown, max: number): string {
  const title = typeof value === "string" ? value.trim() : "";
  if (title.length < MIN_TITLE) invalid("The title is too short", { field: "title" });
  if (title.length > max) invalid(`The title can have at most ${max} characters`, { field: "title", max });
  return title;
}

function bodyOf(value: unknown, max: number): string {
  if (value !== undefined && value !== null && typeof value !== "string") invalid("The description must be text", { field: "body" });
  const body = typeof value === "string" ? value.trim() : "";
  if (body.length > max) invalid(`The description can have at most ${max} characters`, { field: "body", max });
  return body;
}

function contextOf(value: unknown): CardContext | null {
  if (value === undefined || value === null) return null;
  const bad = () => invalid("The context must be an object of short text values", { field: "context" });
  if (!isObject(value)) bad();
  const entries = Object.entries(value);
  if (entries.length > 20) bad();
  const context: CardContext = {};
  for (const [key, v] of entries) {
    if (!CONTEXT_KEY.test(key) || typeof v !== "string") bad();
    // Lone surrogate halves (an emoji cut at 500) would make Postgres refuse the JSON.
    context[key] = (v as string).trim().slice(0, 500).replace(/[\ud800-\udbff][\udc00-\udfff]|[\ud800-\udfff]/g, (p) => (p.length > 1 ? p : ""));
  }
  if (new TextEncoder().encode(JSON.stringify(context)).length > 4096) bad();
  return context;
}

function localeOf(value: unknown): string | null {
  return typeof value === "string" && value.length <= 35 && LOCALE.test(value) ? value : null;
}

function fillMsOf(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.min(Math.round(value), 86_400_000))
    : null;
}

function kindOf(value: unknown, allowed: readonly CardKind[] = KINDS): CardKind {
  if (!allowed.includes(value as CardKind)) invalid(`Choose one of: ${allowed.join(", ")}`, { field: "kind" });
  return value as CardKind;
}

function booleanOf(value: unknown, fallback: boolean, field: "on" | "shareable"): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") invalid(`\`${field}\` must be true or false`, { field });
  return value;
}

/** The card without operator fields. */
function plain(card: Card): Card {
  const { context: _c, hidden: _h, filed: _f, ownStage: _o, ...rest } = card;
  return rest;
}

const conflict = (message: string, detail?: BoardError["detail"]) => new BoardError("conflict", message, detail);

export function createBoard(input: BoardConfig): Board {
  const config = resolveConfig(input);
  const raw = config.raw;
  const { limits } = config;
  const s = config.schema;
  const sql: Sql = raw.sql;
  // A deadlock aborts one of two transactions (40P01); it ran no side effects, so it runs again.
  const transaction = retryDeadlocks(raw.transaction);
  const storage = createStorage({ sql, transaction, schema: s });
  const syncer = createSync(config, storage);
  const notify = createNotifier(config, sql, s);
  const tracked = raw.tracker !== undefined;
  const changelog = createChangelogCache({
    ...(raw.changelog ? { source: raw.changelog } : {}),
    ...(raw.tracker ? { tracker: raw.tracker } : {}),
    ...(raw.waitUntil ? { waitUntil: raw.waitUntil } : {}),
    onError: config.onError,
  });
  let ready = false;
  let warnedAhead = false;

  /**
   * A schema newer than this release (an app rolled back to an older board
   * release) keeps working, since board migrations only add (FB-0002); it is
   * reported to onError once per board.
   */
  function warnIfAhead(version: number) {
    if (version <= SCHEMA_VERSION || warnedAhead) return;
    warnedAhead = true;
    const message =
      `feedback-board: database schema is at version ${version}, newer than this release (${SCHEMA_VERSION}); ` +
      `the board keeps working, since board migrations only add. Update feedback-board to match.`;
    safeReport(config.onError, new Error(message), "schema");
  }

  async function ensureReady() {
    if (ready) return;
    const version = await readVersion(sql, s);
    if (version < SCHEMA_VERSION) {
      throw new Error(
        `feedback-board: database schema is at version ${version}, this release needs ${SCHEMA_VERSION}; ` +
          `run migrate() (board.api.migrate() or npx feedback-board migrate), or with Prisma migrations: ` +
          `npx feedback-board migration, then npx prisma migrate deploy`,
      );
    }
    warnIfAhead(version);
    ready = true;
  }

  /** Runs a hook after commit. Its failure goes to onError and never fails the request. */
  function fire(where: string, cardId: string | undefined, fn: () => unknown) {
    const promise = Promise.resolve()
      .then(fn)
      .catch((error) => safeReport(config.onError, error, where, cardId));
    background(promise, raw.waitUntil, config.onError);
  }

  /** User objects the handler authenticated with an operator key. Hosts cannot add to it. */
  const keyUsers = new WeakSet<BoardUser>();

  /**
   * Whether `user` operates `user.space`, the space being read or changed.
   * `original` is the object the caller passed (a key user, or a user with
   * `operator: true` from getUser: operator of its own space, OR-ed with
   * `isOperator`), `user` the normalised one for the host.
   */
  async function isOperator(user: BoardUser & { space: string }, original: BoardUser = user): Promise<boolean> {
    if (keyUsers.has(original)) return user.space === spaceOf(original.space);
    if (original.operator === true && user.space === spaceOf(original.space)) return true;
    return raw.isOperator ? (await raw.isOperator(user)) === true : false;
  }

  /** As `userOf` with the space acted in (default the user's), and not an operator of that space is forbidden. */
  async function operatorOf(user: BoardUser, space?: unknown): Promise<BoardUser & { space: string }> {
    const u = userOf(user);
    const forbidden = () => new BoardError("forbidden", "Only operators can do this");
    let acting: BoardUser & { space: string } = u;
    if (space !== undefined) {
      try {
        acting = { id: u.id, space: spaceOf(space) };
      } catch (error) {
        // A bad space is invalid for an operator of the user's own space, forbidden for anyone else.
        if (!(await isOperator(u, user))) throw forbidden();
        throw error;
      }
    }
    if (!(await isOperator(acting, user))) throw forbidden();
    return acting;
  }

  async function viewerOf(user: BoardUser & { space: string }, space: string, operator: boolean): Promise<{ viewer: Viewer; sc: SpaceConfig }> {
    const sc = await configFor(config, space);
    return { viewer: { userId: user.id, space, operator, visibility: sc.visibility }, sc };
  }

  /** Author-only actions: not there or invisible is not_found, not yours is forbidden. */
  function assertAuthor(row: (CardRow & { visible: boolean }) | null, userId: string): CardRow {
    if (!row) throw notFound();
    if (row.authorId !== userId) {
      if (row.visible) throw new BoardError("forbidden", "Only the author can change this card");
      throw notFound();
    }
    return row;
  }

  /**
   * As `assertAuthor`, and not editable is conflict. Called on the locked row,
   * so a card sync marked for filing meanwhile is seen here.
   */
  function assertEditable(row: (CardRow & { visible: boolean }) | null, userId: string): CardRow {
    const own = assertAuthor(row, userId);
    if (own.filing) throw new BoardError("conflict", "This card is being sent to the team");
    if (!own.card.editable) throw new BoardError("conflict", "This card can no longer be changed");
    return own;
  }

  /** The one card id in the space that starts with `prefix`; none is not_found, several is conflict. */
  async function idOfPrefix(space: string, prefix: string): Promise<string> {
    const ids = await storage.idsStartingWith(space, prefix);
    if (ids.length === 0) throw notFound();
    if (ids.length > 1) throw new BoardError("conflict", `Several cards start with ${prefix}; give more characters`);
    return ids[0]!;
  }

  /** Team cards are changed by operators only: invisible is not_found, visible is forbidden. */
  async function assertTeamCard(row: CardRow & { visible: boolean }, u: BoardUser & { space: string }, original: BoardUser): Promise<CardRow> {
    if (!(await isOperator(u, original))) {
      if (row.visible) throw new BoardError("forbidden", "Only operators can change a team card");
      throw notFound();
    }
    return row;
  }

  async function readCard(viewer: Viewer, id: string, q: Sql = sql): Promise<Card> {
    const row = await storage.get(q, viewer, id);
    if (!row) throw notFound();
    return row.card;
  }

  /**
   * `options.body` checks the request body once the caller is known to be an
   * operator and before the card id or any lock: forbidden, then invalid, then not_found.
   */
  async function operatorAction<B = undefined>(
    user: BoardUser,
    cardId: unknown,
    options: { trackerAllowed: boolean; lockIds?: string[]; body?: () => B },
    action: (q: Sql, row: CardRow, viewer: Viewer, body: B) => Promise<CardEvent[]>,
  ): Promise<{ card: Card }> {
    await ensureReady();
    const u = await operatorOf(user);
    if (tracked && !options.trackerAllowed) throw new BoardError("forbidden", "The tracker decides this");
    const body = options.body ? options.body() : (undefined as B);
    const id = cardIdOf(cardId);
    const { viewer } = await viewerOf(u, u.space, true);
    const events = await transaction(async (q) => {
      await storage.lockGroup(q, [id, ...(options.lockIds ?? [])], viewer.space);
      const row = await storage.get(q, viewer, id, true);
      if (!row) throw notFound();
      const found = await action(q, row, viewer, body);
      await seenByOperator(q, viewer, found);
      return found;
    });
    notify(events, u.id);
    return { card: await readCard(viewer, id) };
  }

  /**
   * The acting operator does not get an update for their own change: marks
   * the event cards seen, and for a stage change the cards merged into it.
   */
  async function seenByOperator(q: Sql, viewer: Viewer, events: CardEvent[]) {
    if (events.length === 0) return;
    const ids = events.map((e) => e.cardId);
    for (const e of events) if (e.type === "stage") ids.push(...(await storage.mergedIds(q, e.cardId)));
    await markSeen(q, s, viewer.userId, viewer.space, ids);
  }

  const api: BoardApi = {
    async list(user, options) {
      await ensureReady();
      const u = userOf(user);
      const space = spaceOf(options?.space ?? u.space);
      const kind = kindOf(options?.kind);
      // Operator of the space being read, not of the user's own (FB-0007).
      const operator = await isOperator({ id: u.id, space }, user);
      const { viewer, sc } = await viewerOf(u, space, operator);
      const rows = await storage.list(viewer, kind);
      if (sc.showAuthors && raw.resolveNames && rows.length > 0) {
        const ids = [...new Set(rows.map((r) => r.authorId).filter((id): id is string => id !== null))];
        const names = ids.length > 0 ? await raw.resolveNames(ids) : new Map<string, string>();
        for (const row of rows) {
          const name = row.authorId === null ? undefined : names.get(row.authorId);
          if (name) row.card.authorName = name;
        }
      }
      syncer.afterRead();
      return {
        cards: rows.map((r) => r.card),
        info: {
          operator,
          tracker: tracked,
          kinds: sc.kinds,
          tabs: raw.changelog ? sc.tabs : sc.tabs.filter((t) => t !== "changelog"),
          visibility: sc.visibility,
          shareDefault: config.shareDefault,
          showAuthors: sc.showAuthors,
          titleMax: limits.titleMax,
          bodyMax: limits.bodyMax,
        },
      };
    },

    async create(user, input) {
      await ensureReady();
      const u = userOf(user);
      const { viewer, sc } = await viewerOf(u, u.space, true);
      if (!isObject(input)) invalid("Send a card", { field: "title" });
      const kind = kindOf(input.kind, sc.kinds);
      const title = titleOf(input.title, limits.titleMax);
      const body = bodyOf(input.body, limits.bodyMax);
      const context = contextOf(input.context);
      const locale = localeOf(input.locale);
      const fillMs = fillMsOf(input.fillMs);
      const shareable = booleanOf(input.shareable, config.shareDefault[kind], "shareable");
      if (input.asTeam !== undefined && typeof input.asTeam !== "boolean") invalid("`asTeam` must be true or false");
      const asTeam = input.asTeam === true;
      if (asTeam && !(await isOperator(u, user))) throw new BoardError("forbidden", "Only operators can write team cards");

      const id = await transaction(async (q) => {
        await storage.lockCreates(q);
        if (!asTeam && (await storage.openCardsOf(q, u.id)) >= limits.openCardsPerUser) {
          throw new BoardError("limit", "You have many open cards. Please wait until some are resolved.", {
            limit: "openCardsPerUser",
            max: limits.openCardsPerUser,
          });
        }
        // Team cards neither count toward nor hit the space cap, so the team can still write when users fill it.
        if (!asTeam && (await storage.cardsTodayIn(q, u.space)) >= sc.cardsPerSpacePerDay) {
          throw new BoardError("limit", "This board received many cards today. Please try again tomorrow.", {
            limit: "cardsPerSpacePerDay",
            max: sc.cardsPerSpacePerDay,
          });
        }
        if (!asTeam) {
          const counted = await storage.countAction(q, u.id, "create", "1 day");
          if (counted.count > limits.cardsPerDay) {
            throw new BoardError("limit", "You have added a lot of cards today. Please try again tomorrow.", {
              limit: "cardsPerDay",
              max: limits.cardsPerDay,
              retryAfter: counted.retryAfter,
            });
          }
        }
        return storage.insertCard(q, {
          space: u.space, authorId: asTeam ? null : u.id, kind, title, body, searchText: searchText(title, body),
          locale, context, fillMs, shareable, byTeam: asTeam,
        });
      });

      // Read as the author with operator fields, for the hook; the author gets the plain card.
      const full = await readCard(viewer, id);
      if (raw.onCardCreated) {
        const hook = raw.onCardCreated;
        fire("onCardCreated", id, () => hook({ ...full, space: u.space, authorId: asTeam ? null : u.id }));
      }
      return { card: asTeam ? full : plain(full) };
    },

    async edit(user, cardId, input) {
      await ensureReady();
      const u = userOf(user);
      const id = cardIdOf(cardId);
      if (!isObject(input) || (input.title === undefined && input.body === undefined && input.shareable === undefined)) {
        invalid("Send a title, a description or shareable", { field: "title" });
      }
      const title = input.title === undefined ? undefined : titleOf(input.title, limits.titleMax);
      const body = input.body === undefined ? undefined : bodyOf(input.body, limits.bodyMax);
      const shareable = input.shareable === undefined ? undefined : booleanOf(input.shareable, false, "shareable");
      const textChange = title !== undefined || body !== undefined;
      const { viewer } = await viewerOf(u, u.space, false);
      let team = false;
      const events = await transaction(async (q): Promise<CardEvent[]> => {
        await storage.lockGroup(q, [id], viewer.space);
        const found = await storage.getInSpace(q, viewer, id, true);
        let row: CardRow;
        if (found?.byTeam) {
          // FB-0014: operators edit a team card's text at any time; it is always shared.
          row = await assertTeamCard(found, u, user);
          if (shareable !== undefined) throw conflict("A team card is always shared");
          team = true;
        } else {
          // Sharing is outside the editable rule: withdrawing consent must always work (FB-0009).
          row = textChange ? assertEditable(found, u.id) : assertAuthor(found, u.id);
        }
        if (textChange) {
          await storage.updateText(q, id, {
            title, body, searchText: searchText(title ?? row.card.title, body ?? row.card.body),
          });
        }
        if (shareable === undefined) return [];
        await storage.setShareable(q, id, shareable);
        // Un-shared: no longer visible to others, so the cards merged into it stand alone (FB-0014).
        return storage.releaseIfNotShown(q, id, viewer.visibility);
      });
      notify(events);
      // Through getInSpace: an author may change sharing on a card an operator hid.
      const row = await storage.getInSpace(sql, team ? { ...viewer, operator: true } : viewer, id);
      if (!row) throw notFound();
      return { card: row.card };
    },

    async remove(user, cardId) {
      await ensureReady();
      const u = userOf(user);
      const id = cardIdOf(cardId);
      const { viewer } = await viewerOf(u, u.space, false);
      const { withdrawRef, events } = await transaction(async (q) => {
        await storage.lockGroup(q, [id], viewer.space);
        const found = await storage.getInSpace(q, viewer, id, true);
        let row: CardRow;
        if (found?.byTeam) {
          row = await assertTeamCard(found, u, user);
          // FB-0014: no request is lost silently.
          if (await storage.hasMerges(q, id)) throw conflict("Unmerge or move its cards first");
        } else {
          row = assertEditable(found, u.id);
        }
        const events = await storage.releaseMerged(q, id);
        await storage.deleteCard(q, id);
        if (row.card.mergedInto) await storage.recount(q, row.card.mergedInto.id);
        // A filed card is withdrawn from the tracker (FB-0011), as for forgetUser.
        if (row.trackerRef) await syncer.queueWithdrawals(q, [row.trackerRef]);
        return { withdrawRef: row.trackerRef, events };
      });
      notify(events, u.id);
      if (withdrawRef && raw.tracker?.withdraw) fire("withdraw", undefined, () => syncer.withdrawNow(withdrawRef));
    },

    async vote(user, cardId, on) {
      await ensureReady();
      const u = userOf(user);
      const id = cardIdOf(cardId);
      if (typeof on !== "boolean") invalid("`on` must be true or false", { field: "on" });
      const { viewer } = await viewerOf(u, u.space, false);
      const card = await transaction(async (q) => {
        const counted = await storage.countAction(q, u.id, "vote", "1 minute");
        if (counted.count > limits.votesPerMinute) {
          throw new BoardError("rate", "You are voting very fast. Please wait a moment.", {
            limit: "votesPerMinute",
            max: limits.votesPerMinute,
            retryAfter: counted.retryAfter,
          });
        }
        await storage.lockGroup(q, [id], viewer.space);
        const row = await storage.get(q, viewer, id, true);
        if (!row || row.hidden) throw notFound();
        if (row.authorId === u.id) throw new BoardError("forbidden", "You cannot vote on your own card");
        // FB-0014: vote on the receiving card instead; taking a vote back still works.
        if (on && row.card.mergedInto) {
          throw conflict("This request was merged", { mergedInto: row.card.mergedInto.id });
        }
        if (await storage.setVote(q, id, u.id, on)) {
          if (on) await follow(q, s, id, u.id);
          else await unfollowVoter(q, s, id, u.id);
        }
        return readCard(viewer, id, q);
      });
      return { card };
    },

    async similar(user, options) {
      await ensureReady();
      const u = userOf(user);
      const space = spaceOf(options?.space ?? u.space);
      const kind = kindOf(options?.kind);
      const text = options?.text;
      if (typeof text !== "string") invalid("Send the text to match", { field: "q" });
      const prefixes = queryPrefixes(text);
      if (prefixes.length === 0) return { cards: [] };
      const { viewer } = await viewerOf(u, space, false);
      // Counted only when a search would run; the throw rolls the count back.
      await raw.transaction(async (q) => {
        const counted = await storage.countAction(q, u.id, "similar", "1 minute");
        if (counted.count > limits.similarPerMinute) {
          throw new BoardError("rate", "You are searching very fast. Please wait a moment.", {
            limit: "similarPerMinute",
            max: limits.similarPerMinute,
            retryAfter: counted.retryAfter,
          });
        }
      });
      const rows = await storage.similar(viewer, kind, likePatterns(prefixes));
      return { cards: rank(rows.map((r) => r.card), prefixes) };
    },

    async triage(user, options) {
      await ensureReady();
      const u = await operatorOf(user, isObject(options) ? (options.space ?? undefined) : undefined);
      if (options !== undefined && !isObject(options)) invalid("Send { space?, kind?, limit? }");
      const space = u.space;
      const kind = options?.kind === undefined || options.kind === null ? null : kindOf(options.kind);
      const limit = options?.limit ?? TRIAGE_DEFAULT;
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > TRIAGE_MAX) {
        invalid(`\`limit\` must be an integer from 1 to ${TRIAGE_MAX}`, { field: "limit", max: TRIAGE_MAX });
      }
      const { viewer } = await viewerOf(u, space, true);
      const rows = await storage.triage(viewer, kind, limit);
      return { cards: rows.map((r) => r.card) };
    },

    async get(user, cardId) {
      await ensureReady();
      const u = await operatorOf(user);
      const { viewer } = await viewerOf(u, u.space, true);
      const id = typeof cardId === "string" && ID_PREFIX.test(cardId) && !UUID.test(cardId)
        ? await idOfPrefix(viewer.space, cardId.toLowerCase())
        : cardIdOf(cardId);
      const card = await readCard(viewer, id);
      return { card, merged: await storage.mergedInto(viewer, id) };
    },

    async updates(user, options) {
      await ensureReady();
      const u = userOf(user);
      if (options !== undefined && !isObject(options)) invalid("Send { space?, limit? }");
      const space = spaceOf(options?.space ?? u.space);
      const limit = options?.limit ?? UPDATES_MAX;
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0 || limit > UPDATES_MAX) {
        invalid(`\`limit\` must be an integer from 0 to ${UPDATES_MAX}`, { field: "limit", max: UPDATES_MAX });
      }
      // Never as an operator: updates leave out hidden cards for everyone.
      const { viewer, sc } = await viewerOf(u, space, false);
      const result = await readUpdates(sql, s, viewer, sc.updateStages, limit);
      syncer.afterRead();
      return result;
    },

    async markSeen(user, cardIds, options) {
      await ensureReady();
      const u = userOf(user);
      if (options !== undefined && !isObject(options)) invalid("Send { space? }");
      const space = spaceOf(options?.space ?? u.space);
      let ids: string[] | null = null;
      if (cardIds !== undefined && cardIds !== null) {
        if (!Array.isArray(cardIds)) invalid("`cardIds` must be an array of card ids", { field: "cardIds" });
        if (cardIds.length > SEEN_IDS_MAX) {
          invalid(`At most ${SEEN_IDS_MAX} card ids at a time`, { field: "cardIds", max: SEEN_IDS_MAX });
        }
        // Malformed ids are dropped, unknown ones match nothing: the answer reveals no card.
        ids = cardIds.filter((id): id is string => typeof id === "string" && UUID.test(id)).map((id) => id.toLowerCase());
      }
      const { viewer, sc } = await viewerOf(u, space, false);
      await markSeen(sql, s, u.id, space, ids);
      const { unread } = await readUpdates(sql, s, viewer, sc.updateStages, 0);
      return { unread };
    },

    // Bodies are checked by operatorAction: a non-operator gets forbidden, never invalid.
    async hide(user, cardId, on = true) {
      const body = () => booleanOf(on, true, "on");
      return operatorAction(user, cardId, { trackerAllowed: true, body }, async (q, row, viewer, hidden) => {
        await storage.setHidden(q, row.card.id, hidden);
        // A hidden card's cards stand alone again; a hidden merged card no longer counts (FB-0014).
        const events = await storage.releaseIfNotShown(q, row.card.id, viewer.visibility);
        if (row.card.mergedInto) await storage.recount(q, row.card.mergedInto.id);
        return events;
      });
    },

    async publish(user, cardId, options = {}) {
      const parse = () => {
        if (!isObject(options)) invalid("Send { on, title?, body? }", { field: "on" });
        return {
          published: booleanOf(options.on, true, "on"),
          title: options.title === undefined ? undefined : titleOf(options.title, limits.titleMax),
          body: options.body === undefined ? undefined : bodyOf(options.body, limits.bodyMax),
        };
      };
      return operatorAction(user, cardId, { trackerAllowed: true, body: parse }, async (q, row, viewer, { published, title, body }) => {
        // Without a tracker publishing needs the author's consent first. With one the
        // decision is recorded either way and takes effect once the author shares
        // the card; until then it stays invisible to others (FB-0009).
        if (published && !tracked && !row.card.shareable) {
          throw new BoardError("conflict", "The author did not share this card");
        }
        if (tracked) await storage.setOperatorPublished(q, row.card.id, published);
        else await storage.setPublished(q, row.card.id, published);
        if (title !== undefined || body !== undefined) {
          await storage.updateText(q, row.card.id, {
            title, body, searchText: searchText(title ?? row.card.title, body ?? row.card.body), byOperator: true,
          });
        }
        // Only a card other users see receives merges (FB-0014).
        return storage.releaseIfNotShown(q, row.card.id, viewer.visibility);
      });
    },

    setStage(user, cardId, stage) {
      return operatorAction(user, cardId, { trackerAllowed: false }, async (q, row, viewer) => {
        if (!STAGES.includes(stage)) invalid(`Choose one of: ${STAGES.join(", ")}`, { field: "stage" });
        if (row.card.mergedInto) {
          throw conflict("A merged card shows the stage of the card it was merged into; unmerge it first", { field: "stage" });
        }
        const event = await recordStageChange(q, s, row.card.id, stage);
        // In a resolved kind a card leaving done is no longer shown to others (FB-0009, FB-0014).
        const released = await storage.releaseIfNotShown(q, row.card.id, viewer.visibility);
        return event ? [event, ...released] : released;
      });
    },

    merge(user, cardId, into) {
      const target = typeof into === "string" && UUID.test(into) ? into.toLowerCase() : undefined;
      return operatorAction(user, cardId, { trackerAllowed: true, lockIds: target ? [target] : [] }, async (q, row, viewer) => {
        if (target === undefined) invalid("`into` must be a card id", { field: "into" });
        if (target === row.card.id) throw conflict("A card cannot be merged into itself", { field: "into" });
        // Locked with the card's group; a card of another space is not there (FB-0007).
        const other = (await storage.lockCards(q, [target], viewer.space)).get(target);
        if (!other) throw new BoardError("not_found", "Card not found", { field: "into" });
        if (other.kind !== row.card.kind) throw conflict("Only cards of the same kind can be merged", { field: "into" });
        // The authors and voters of the merged card must see it (FB-0014): a team card,
        // or a shared, published card the kind's visibility mode shows to everyone.
        if (!shownToOthers(other, viewer.visibility)) {
          throw conflict("Only a card other users can see can receive merges", { field: "into" });
        }
        if (other.mergedInto) throw conflict("That card is merged itself", { field: "into" });
        if (await storage.hasMerges(q, row.card.id)) {
          throw conflict("Cards are merged into this one; move them first", { field: "into" });
        }
        const event = await storage.mergeInto(q, row.card.id, target, "team");
        return event ? [event] : [];
      });
    },

    unmerge(user, cardId) {
      return operatorAction(user, cardId, { trackerAllowed: true }, async (q, row) => {
        const event = await storage.unmerge(q, row.card.id, "team");
        return event ? [event] : [];
      });
    },

    async forgetUser(userId) {
      await ensureReady();
      if (typeof userId !== "string" || userId.length === 0) invalid("Send a user id", { field: "user" });
      const { withdrawRefs, ...result } = await transaction(async (q) => {
        const forgotten = await storage.forgetUser(q, userId);
        await syncer.queueWithdrawals(q, forgotten.withdrawRefs);
        return forgotten;
      });
      if (raw.tracker?.withdraw) for (const ref of withdrawRefs) fire("withdraw", undefined, () => syncer.withdrawNow(ref));
      return result;
    },

    async exportUser(userId) {
      await ensureReady();
      if (typeof userId !== "string" || userId.length === 0) invalid("Send a user id", { field: "user" });
      const data = await storage.exportUser(userId);
      return { userId, exportedAt: new Date().toISOString(), ...data };
    },

    async importCards(rows, options) {
      await ensureReady();
      if (!Array.isArray(rows)) invalid("Send an array of cards", { field: "row" });
      if (options !== undefined && (!isObject(options) || (options.file !== undefined && typeof options.file !== "boolean"))) {
        invalid("Send { file? }");
      }
      const file = options?.file === true;
      const cards = rows.map((row, i) => {
        try {
          if (!isObject(row)) invalid("Each row must be an object", { field: "row" });
          if (typeof row.authorId !== "string" || row.authorId.length === 0) invalid("Each row needs an authorId", { field: "user" });
          const createdAt = row.createdAt === undefined ? null : row.createdAt;
          if (createdAt !== null && !isIsoTime(createdAt)) {
            invalid("createdAt must be an ISO 8601 date and time with Z or an offset", { field: "row" });
          }
          const title = titleOf(row.title, limits.titleMax);
          const body = bodyOf(row.body, limits.bodyMax);
          return {
            space: spaceOf(row.space), authorId: row.authorId, kind: kindOf(row.kind), title, body,
            searchText: searchText(title, body), locale: localeOf(row.locale), context: contextOf(row.context),
            fillMs: null, shareable: false, createdAt, file, imported: true,
          };
        } catch (error) {
          if (error instanceof BoardError) throw new BoardError(error.code, `Row ${i}: ${error.message}`, error.detail);
          throw error;
        }
      });
      const ids = await transaction(async (q) => {
        const out: string[] = [];
        for (const card of cards) out.push(await storage.insertCard(q, card));
        return out;
      });
      return { ids };
    },

    async refile(cardId) {
      await ensureReady();
      const id = cardIdOf(cardId);
      await raw.transaction(async (q) => {
        const [row] = await q(
          `SELECT tracker_ref IS NOT NULL AS filed, coalesce(filing_since >= now() - interval '${FILING_LEASE}', false) AS filing
           FROM ${s}.cards WHERE id = $1::uuid FOR UPDATE`,
          [id],
        );
        if (!row) throw notFound();
        if (row.filed) throw new BoardError("conflict", "This card is already filed");
        if (row.filing) throw new BoardError("conflict", "This card is being sent to the team");
        await q(`UPDATE ${s}.cards SET sync_attempts = 0, sync_error = NULL, next_file_at = NULL, filing_since = NULL WHERE id = $1::uuid`, [id]);
      });
    },

    async sync(options) {
      await ensureReady();
      if (options !== undefined && !isObject(options)) invalid("Send { force? }");
      return syncer.sync({ force: options?.force === true });
    },

    changelog() {
      return changelog();
    },

    async migrate() {
      const result = await migrateTo(raw.transaction, s);
      warnIfAhead(result.to);
      ready = true;
      return result;
    },

    async schemaStatus() {
      return { current: await readVersion(sql, s), required: SCHEMA_VERSION };
    },
  };

  const keys: KeyAccess = {
    asOperator(user) {
      keyUsers.add(user);
      return user;
    },
    async countRequest(name) {
      await ensureReady();
      const max = limits.operatorKeyRequestsPerMinute;
      await transaction(async (q) => {
        const counted = await storage.countAction(q, `key:${name}`, "operator", "1 minute");
        if (counted.count > max) {
          throw new BoardError("rate", "This operator key is sending too many requests. Please wait a moment.", {
            limit: "operatorKeyRequestsPerMinute",
            max,
            retryAfter: counted.retryAfter,
          });
        }
      });
    },
    fire,
  };

  return { api, handler: createHandler({ api, config, keys }) };
}
