/**
 * The only module with SQL for cards, votes, rate limits, forget, export and
 * import (FB-0002 seam). Follows and card events are in `updates`. Not exported
 * publicly, so another database can be added later without a breaking change.
 *
 * Driver neutrality: parameters are strings, numbers, booleans, null and
 * string arrays; JSON goes in as text with ::jsonb; card ids as text with
 * ::uuid (some drivers type every string as text); counts are cast ::int;
 * numerics are read with Number(String(v)); timestamps with new Date(v).
 * No statement returns a void column (Prisma cannot read one).
 */
import { followsOf, forgetFollows, follow, recordMergeEvent, type CardEvent } from "./updates.js";
import type {
  Card,
  CardContext,
  CardKind,
  ForgetResult,
  Sql,
  Stage,
  Transaction,
  UserExport,
  VisibilityMode,
} from "./types.js";

/** Who is looking: decides which cards a query may touch. */
export interface Viewer {
  userId: string;
  space: string;
  operator: boolean;
  visibility: Record<CardKind, VisibilityMode>;
}

/** A card row as storage returns it: the public card plus server-only fields. */
export interface CardRow {
  card: Card;
  authorId: string | null;
  /** Written by the team (FB-0014): no author, always shareable. */
  byTeam: boolean;
  space: string;
  hidden: boolean;
  filed: boolean;
  trackerRef: string | null;
  /** Sync is sending the card to the tracker right now (its filing marker is within the lease). */
  filing: boolean;
}

/** A card as `lockCards` returns it. */
export interface LockedCard {
  kind: CardKind;
  stage: Stage;
  mergedInto: string | null;
  mergedBy: "team" | "tracker" | null;
  byTeam: boolean;
  shareable: boolean;
  published: boolean;
  hidden: boolean;
}

const lockedOf = (r: Record<string, unknown>): LockedCard => ({
  kind: r.kind as CardKind,
  stage: r.stage as Stage,
  mergedInto: r.merged_into == null ? null : String(r.merged_into),
  mergedBy: r.merged_by == null ? null : (r.merged_by as "team" | "tracker"),
  byTeam: Boolean(r.by_team),
  shareable: Boolean(r.shareable),
  published: Boolean(r.published),
  hidden: Boolean(r.hidden),
});

/** A Postgres deadlock (40P01) as node-postgres, postgres.js and PGlite report it, or inside Prisma's raw query error. */
function isDeadlock(error: unknown): boolean {
  const e = error as { code?: unknown; meta?: { code?: unknown }; message?: unknown } | null | undefined;
  return e?.code === "40P01" || e?.meta?.code === "40P01" || (typeof e?.message === "string" && e.message.includes("deadlock detected"));
}

/**
 * Runs a transaction again (at most `attempts` times in all) when Postgres
 * aborted it as a deadlock victim. storage.lockGroup makes deadlocks rare, but
 * a merge committed between a group's first look and its lock can still order
 * two transactions against each other. Callers keep side effects (events,
 * hooks) out of the transaction function, so a second run is safe.
 */
export function retryDeadlocks(transaction: Transaction, attempts = 3): Transaction {
  return async (fn) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await transaction(fn);
      } catch (error) {
        if (attempt >= attempts || !isDeadlock(error)) throw error;
      }
    }
  };
}

export const RECENT_DAYS = 90;
/** How long a filing marker holds; an older one belongs to a run that died. */
export const FILING_LEASE = "5 minutes";
const LIST_LIMIT = 500;
const SIMILAR_CANDIDATES = 200;

/** Collects parameters and hands out their $n placeholders. */
export class Params {
  values: unknown[] = [];
  add(value: unknown): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }
}

const num = (v: unknown) => Number(String(v ?? 0));
const iso = (v: unknown) => new Date(v as string).toISOString();
const json = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);

/**
 * Whether a card counts as published (FB-0009 amendment of 2026-12-01): the
 * operator decision when one is set, else the tracker's state or, without a
 * tracker, the operator's `published_at`. Sync writes only `published_at`.
 */
export function publishedSql(alias?: string): string {
  const c = alias ? `${alias}.` : "";
  return `coalesce(${c}operator_published, ${c}published_at IS NOT NULL)`;
}

/**
 * The visibility predicate, shared by list, similar, vote, edit, operator
 * lookups and the Updates feed. Same space; operators see everything there;
 * others never see hidden cards, always see their own, and see other users'
 * cards only when the author shared them, the team published them and the
 * kind's mode allows it (FB-0007, FB-0009). The tracker cannot override sharing.
 * A published team card is seen by every user whatever the mode: everyone may
 * vote on it (FB-0014). `userSql` replaces the viewer's id with a column (one
 * predicate per follower).
 */
export function visibleSql(p: Params, v: Viewer, userSql?: string): string {
  return `(c.space = ${p.add(v.space)} AND (${p.add(v.operator)}::boolean OR (c.hidden_at IS NULL AND (
      c.author_id = ${userSql ?? p.add(v.userId)} OR ${shownToOthersSql(p, v.visibility)}))))`;
}

const kindsIn = (visibility: Record<CardKind, VisibilityMode>, mode: VisibilityMode) =>
  (Object.keys(visibility) as CardKind[]).filter((k) => visibility[k] === mode);

/** Whether other users of the space see card `c` (not hidden is checked by the caller). */
function shownToOthersSql(p: Params, visibility: Record<CardKind, VisibilityMode>): string {
  return `(${publishedSql("c")} AND (c.by_team OR (c.shareable AND (
      c.kind = ANY(${p.add(kindsIn(visibility, "public"))}::text[])
      OR (c.kind = ANY(${p.add(kindsIn(visibility, "resolved"))}::text[]) AND c.stage = 'done')))))`;
}

/**
 * Whether other users of the space see a locked card: the same rule as
 * visibleSql. Only such a card may receive merges, because the authors and
 * voters of the merged cards see it (FB-0014); one that stops being shown
 * releases its merged cards.
 */
export function shownToOthers(card: LockedCard, visibility: Record<CardKind, VisibilityMode>): boolean {
  if (card.hidden || !card.published) return false;
  if (card.byTeam) return true;
  const mode = visibility[card.kind];
  return card.shareable && (mode === "public" || (mode === "resolved" && card.stage === "done"));
}

/**
 * Other users' done or closed cards older than 90 days drop out of lists. A
 * merged card goes by the stage it shows, that of the card it was merged into
 * (`m`), so it drops out together with that card.
 */
function recentSql(p: Params, v: Viewer): string {
  return `(c.author_id IS NOT DISTINCT FROM ${p.add(v.userId)}
    OR coalesce(m.stage, c.stage) NOT IN ('done','closed')
    OR coalesce(m.stage_changed_at, c.stage_changed_at) >= now() - interval '${RECENT_DAYS} days')`;
}

/** Card columns of `c`, with the card it was merged into (`m`, joined by `FROM_CARDS`). */
function columns(s: string, p: Params, userId: string): string {
  const user = p.add(userId);
  return `c.id, c.space, c.author_id, c.by_team, c.kind, c.title, c.body, c.locale, c.context, c.stage,
    c.stage_changed_at, ${publishedSql("c")} AS published, c.hidden_at IS NOT NULL AS hidden,
    c.tracker_ref, coalesce(c.filing_since >= now() - interval '${FILING_LEASE}', false) AS filing, c.merged_into, m.title AS merged_title, m.stage AS merged_stage,
    m.stage_changed_at AS merged_stage_changed_at, c.shareable, c.vote_count, c.weight, c.created_at, c.updated_at,
    EXISTS (SELECT 1 FROM ${s}.votes v WHERE v.card_id = c.id AND v.user_id = ${user}) AS voted`;
}

/** Cards `c` and the card each was merged into, `m` (published by invariant, FB-0014). */
const fromCards = (s: string) => `${s}.cards c LEFT JOIN ${s}.cards m ON m.id = c.merged_into`;

function toRow(r: Record<string, unknown>, userId: string, operator: boolean): CardRow {
  const authorId = r.author_id == null ? null : String(r.author_id);
  const mine = authorId === userId;
  const published = Boolean(r.published);
  const hidden = Boolean(r.hidden);
  const trackerRef = r.tracker_ref == null ? null : String(r.tracker_ref);
  const filing = Boolean(r.filing);
  const byTeam = Boolean(r.by_team);
  const ownStage = r.stage as Stage;
  const merged = r.merged_into != null && r.merged_title != null;
  const card: Card = {
    id: String(r.id),
    kind: r.kind as CardKind,
    title: String(r.title),
    body: String(r.body),
    locale: r.locale == null ? null : String(r.locale),
    stage: merged ? (r.merged_stage as Stage) : ownStage,
    stageChangedAt: iso(merged ? r.merged_stage_changed_at : r.stage_changed_at),
    published,
    mergedInto: merged
      ? { id: String(r.merged_into), title: String(r.merged_title), stage: r.merged_stage as Stage }
      : null,
    author: byTeam ? "team" : "user",
    voters: num(r.vote_count),
    weight: num(r.weight),
    votedByMe: Boolean(r.voted),
    mine,
    editable: (mine && ownStage === "received" && !published && !hidden && trackerRef === null && !filing) || (operator && byTeam),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
  if (mine || operator) card.shareable = Boolean(r.shareable);
  if (operator) {
    card.ownStage = ownStage;
    card.context = r.context == null ? null : (json(r.context) as CardContext);
    card.hidden = hidden;
    card.filed = trackerRef !== null;
  }
  return { card, authorId, byTeam, space: String(r.space), hidden, filed: trackerRef !== null, trackerRef, filing };
}

export interface NewCardRow {
  space: string;
  /** Null for a card written by the team. */
  authorId: string | null;
  kind: CardKind;
  title: string;
  body: string;
  searchText: string;
  locale: string | null;
  context: CardContext | null;
  fillMs: number | null;
  shareable: boolean;
  createdAt?: string | null;
  /** false: sync never files the card (`next_file_at = 'infinity'`) until `refile`. Default true. */
  file?: boolean;
  /** From `importCards`: never counts toward `openCardsPerUser`. Default false. */
  imported?: boolean;
  /** FB-0014: written by the team, published at once, no author follow. */
  byTeam?: boolean;
}

export function createStorage(options: { sql: Sql; transaction: Transaction; schema: string }) {
  const { sql, transaction } = options;
  const s = options.schema;

  async function select(q: Sql, v: Viewer, where: (p: Params) => string, tail = ""): Promise<CardRow[]> {
    const p = new Params();
    const cols = columns(s, p, v.userId);
    const text = `SELECT ${cols} FROM ${fromCards(s)} WHERE ${visibleSql(p, v)} AND ${where(p)} ${tail}`;
    const rows = await q(text, p.values);
    return rows.map((r) => toRow(r, v.userId, v.operator));
  }

  /**
   * Sets vote_count and weight of a card from the distinct people among its
   * voters, the voters of the cards merged into it and their authors (not
   * hidden ones), leaving out its own author (FB-0014). Weight: per person the
   * highest factor of their votes, 1 for an author. Locks the card first, so
   * the count statement sees every vote committed before it. `touch` marks
   * the snapshot changed even when the numbers are the same (merge, unmerge).
   */
  async function recount(q: Sql, targetId: string, touch = false) {
    await q(`SELECT 1 FROM ${s}.cards WHERE id = $1::uuid FOR UPDATE`, [targetId]);
    await q(
      `WITH p AS (
         SELECT user_id AS person, factor FROM ${s}.votes WHERE card_id = $1::uuid
         UNION ALL SELECT v.user_id, v.factor FROM ${s}.votes v JOIN ${s}.cards c ON c.id = v.card_id
           WHERE c.merged_into = $1::uuid AND c.hidden_at IS NULL
         UNION ALL SELECT c.author_id, 1 FROM ${s}.cards c
           WHERE c.merged_into = $1::uuid AND c.hidden_at IS NULL AND c.author_id IS NOT NULL),
       d AS (SELECT person, max(factor) AS f FROM p
             WHERE person IS DISTINCT FROM (SELECT author_id FROM ${s}.cards WHERE id = $1::uuid) GROUP BY person),
       t AS (SELECT count(*)::int AS n, coalesce(sum(f), 0) AS w FROM d)
       UPDATE ${s}.cards c SET vote_count = t.n, weight = t.w,
         weight_changed_at = CASE WHEN $2::boolean OR c.vote_count <> t.n OR c.weight <> t.w THEN clock_timestamp() ELSE c.weight_changed_at END
       FROM t WHERE c.id = $1::uuid`,
      [targetId, touch],
    );
  }

  /** Stage a card shows, read under the caller's locks: the receiving card's while merged. */
  async function shownStage(q: Sql, id: string): Promise<Stage | null> {
    const [row] = await q(
      `SELECT coalesce(m.stage, c.stage) AS stage FROM ${fromCards(s)} WHERE c.id = $1::uuid`,
      [id],
    );
    return row ? (row.stage as Stage) : null;
  }

  /**
   * Merges `cardId` into `target` (checked by the caller), or moves it there
   * from another card: one transaction, one merged event. Recounts the old and
   * the new receiving card and marks both cards' snapshots changed, so a
   * tracker gets the distinct count and 0. Null when it was merged there already.
   */
  async function mergeInto(q: Sql, cardId: string, target: string, by: "team" | "tracker"): Promise<CardEvent | null> {
    const [row] = await q(`SELECT merged_into FROM ${s}.cards WHERE id = $1::uuid FOR UPDATE`, [cardId]);
    if (!row) return null;
    const old = row.merged_into == null ? null : String(row.merged_into);
    if (old === target) {
      await q(`UPDATE ${s}.cards SET merged_by = $2 WHERE id = $1::uuid`, [cardId, by]);
      return null;
    }
    const from = (await shownStage(q, cardId))!;
    await q(
      `UPDATE ${s}.cards SET merged_into = $2::uuid, merged_by = $3, weight_changed_at = clock_timestamp(), updated_at = now() WHERE id = $1::uuid`,
      [cardId, target, by],
    );
    if (old) await recount(q, old, true);
    await recount(q, target, true);
    return recordMergeEvent(q, s, cardId, "merged", target, from, (await shownStage(q, cardId))!);
  }

  /**
   * Undoes a merge; the card shows its own stage again. Null when it was not
   * merged. `by` 'team' (an operator's unmerge) keeps `merged_by = 'team'`
   * with no `merged_into`, so a tracker duplicate link no longer merges the
   * card (FB-0014: the operator's decision wins); null lets the tracker link
   * it again (the tracker dropped its link, or the receiving card stopped
   * being shown).
   */
  async function unmerge(q: Sql, cardId: string, by: "team" | null = null): Promise<CardEvent | null> {
    const [row] = await q(`SELECT merged_into FROM ${s}.cards WHERE id = $1::uuid FOR UPDATE`, [cardId]);
    if (row?.merged_into == null) return null;
    const old = String(row.merged_into);
    const from = (await shownStage(q, cardId))!;
    await q(
      `UPDATE ${s}.cards SET merged_into = NULL, merged_by = $2, weight_changed_at = clock_timestamp(), updated_at = now() WHERE id = $1::uuid`,
      [cardId, by],
    );
    await recount(q, old, true);
    return recordMergeEvent(q, s, cardId, "unmerged", old, from, (await shownStage(q, cardId))!);
  }

  /**
   * The one lock order for cards (no deadlocks, FB-0014): every transaction
   * that changes a card, its votes or its merges first locks, in id order, the
   * given cards, the cards they are merged into and the cards merged into
   * them, because a vote, merge, unmerge, hide or delete recounts or releases
   * those. Once the given cards are locked their merges cannot change, so a
   * second look catches what changed before the lock. `space` null: any space.
   */
  async function lockGroup(q: Sql, ids: string[], space: string | null): Promise<void> {
    let held = new Set<string>();
    for (let round = 0; round < 3; round++) {
      const rows = await q(
        `SELECT id FROM ${s}.cards
         WHERE ($2::text IS NULL OR space = $2)
           AND (id = ANY($1::uuid[]) OR merged_into = ANY($1::uuid[])
             OR id IN (SELECT merged_into FROM ${s}.cards WHERE id = ANY($1::uuid[])))
         ORDER BY id FOR UPDATE`,
        [ids, space],
      );
      const group = new Set(rows.map((r) => String(r.id)));
      if ([...group].every((id) => held.has(id))) return;
      held = new Set([...held, ...group]);
    }
  }

  /**
   * FB-0014: every card merged into `targetId` stands on its own again (the
   * card stopped being visible to other users). One unmerged event each.
   */
  async function releaseMerged(q: Sql, targetId: string): Promise<CardEvent[]> {
    const rows = await q(`SELECT id FROM ${s}.cards WHERE merged_into = $1::uuid ORDER BY id FOR UPDATE`, [targetId]);
    const events: CardEvent[] = [];
    for (const r of rows) {
      const event = await unmerge(q, String(r.id));
      if (event) events.push(event);
    }
    return events;
  }

  /**
   * Serialises one user's writes with forgetUser until the transaction ends.
   * Taken before any card lock. A hash collision only makes two users wait.
   */
  async function lockUser(q: Sql, userId: string) {
    await q(`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext($1), 2)`, [`${s}:${userId}`]);
  }

  return {
    sql,
    transaction,
    schema: s,

    /**
     * Operators see every card of their space: the 90-day rule is for other
     * users. Their list puts the cards the rule keeps first, so old done or
     * closed cards with votes never push new ones past the limit.
     */
    list(v: Viewer, kind: CardKind): Promise<CardRow[]> {
      const oldLast = v.operator
        ? `(c.stage NOT IN ('done','closed') OR c.stage_changed_at >= now() - interval '${RECENT_DAYS} days') DESC, `
        : "";
      return select(
        sql,
        v,
        (p) => `c.kind = ${p.add(kind)}${v.operator ? "" : ` AND ${recentSql(p, v)}`}`,
        `ORDER BY ${oldLast}c.vote_count DESC, c.created_at DESC LIMIT ${LIST_LIMIT}`,
      );
    },

    /** One card through the visibility predicate, optionally locked. */
    async get(q: Sql, v: Viewer, id: string, lock = false): Promise<CardRow | null> {
      const rows = await select(q, v, (p) => `c.id = ${p.add(id)}::uuid`, lock ? "FOR UPDATE OF c" : "");
      return rows[0] ?? null;
    },

    /**
     * One card of the space whatever its visibility, with whether the viewer
     * could see it. For author and operator checks that need to tell
     * "not yours" from "not there".
     */
    async getInSpace(q: Sql, v: Viewer, id: string, lock = false): Promise<(CardRow & { visible: boolean }) | null> {
      const p = new Params();
      const cols = columns(s, p, v.userId);
      const rows = await q(
        `SELECT ${cols}, ${visibleSql(p, v)} AS visible FROM ${fromCards(s)}
         WHERE c.id = ${p.add(id)}::uuid AND c.space = ${p.add(v.space)} ${lock ? "FOR UPDATE OF c" : ""}`,
        p.values,
      );
      const r = rows[0];
      return r ? { ...toRow(r, v.userId, v.operator), visible: Boolean(r.visible) } : null;
    },

    /** Candidates for similar-card search: visible, not hidden, closed, merged or old. */
    similar(v: Viewer, kind: CardKind, patterns: string[]): Promise<CardRow[]> {
      return select(
        sql,
        v,
        (p) => `c.kind = ${p.add(kind)} AND c.hidden_at IS NULL AND c.stage <> 'closed'
          AND c.merged_into IS NULL AND ${recentSql(p, v)}
          AND c.search_text LIKE ANY(${p.add(patterns)}::text[])`,
        `ORDER BY c.vote_count DESC LIMIT ${SIMILAR_CANDIDATES}`,
      );
    },

    /**
     * Cards waiting for triage: written by a user, not hidden, not merged, not
     * published, still received. Oldest first.
     */
    triage(v: Viewer, kind: CardKind | null, limit: number): Promise<CardRow[]> {
      return select(
        sql,
        v,
        (p) => `c.author_id IS NOT NULL AND c.hidden_at IS NULL AND c.merged_into IS NULL
          AND NOT ${publishedSql("c")} AND c.stage = 'received'
          AND (${p.add(kind)}::text IS NULL OR c.kind = ${p.add(kind)})`,
        `ORDER BY c.created_at, c.id LIMIT ${Math.trunc(limit)}`,
      );
    },

    /**
     * Up to two ids in the space starting with `prefix` (hex and hyphens only,
     * so no LIKE wildcards), whatever their visibility or age: for operators.
     */
    async idsStartingWith(space: string, prefix: string): Promise<string[]> {
      const rows = await sql(
        `SELECT id FROM ${s}.cards WHERE space = $1 AND id::text LIKE $2 ORDER BY id LIMIT 2`,
        [space, `${prefix}%`],
      );
      return rows.map((r) => String(r.id));
    },

    /**
     * The cards merged into `id` in the viewer's space, oldest first. `author`
     * is "team" only for team cards (by_team); a NULL author_id alone (a
     * forgotten user's text) stays "user", so the CLI wraps the title as untrusted.
     */
    async mergedInto(v: Viewer, id: string): Promise<{ id: string; title: string; author: "user" | "team" }[]> {
      const rows = await sql(
        `SELECT id, title, by_team FROM ${s}.cards WHERE merged_into = $1::uuid AND space = $2 ORDER BY created_at, id`,
        [id, v.space],
      );
      return rows.map((r) => ({ id: String(r.id), title: String(r.title), author: r.by_team ? ("team" as const) : ("user" as const) }));
    },

    /** Takes the board-wide create lock until the transaction ends. */
    async lockCreates(q: Sql) {
      await q(`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext($1), 1)`, [s]);
    },

    /** Imported cards do not count, filed or not. */
    async openCardsOf(q: Sql, userId: string): Promise<number> {
      const [row] = await q(
        `SELECT count(*)::int AS n FROM ${s}.cards
         WHERE author_id = $1 AND stage NOT IN ('done','closed') AND hidden_at IS NULL AND NOT imported`,
        [userId],
      );
      return num(row?.n);
    },

    async cardsTodayIn(q: Sql, space: string): Promise<number> {
      const [row] = await q(
        `SELECT count(*)::int AS n FROM ${s}.cards WHERE space = $1 AND NOT by_team AND created_at > now() - interval '1 day'`,
        [space],
      );
      return num(row?.n);
    },

    /**
     * Counts one action in the user's rolling window and returns the new count
     * and the seconds until the window ends. The caller throws when over the
     * cap, which rolls the increment back.
     */
    async countAction(q: Sql, userId: string, action: "create" | "vote" | "operator" | "similar", window: "1 day" | "1 minute") {
      await lockUser(q, userId);
      const [row] = await q(
        `INSERT INTO ${s}.rate_limits AS r (user_id, action, window_start, count)
         VALUES ($1, $2, now(), 1)
         ON CONFLICT (user_id, action) DO UPDATE SET
           count = CASE WHEN r.window_start <= now() - $3::interval THEN 1 ELSE r.count + 1 END,
           window_start = CASE WHEN r.window_start <= now() - $3::interval THEN now() ELSE r.window_start END
         RETURNING count,
           greatest(1, ceil(extract(epoch FROM (window_start + $3::interval - now()))))::int AS retry_after`,
        [userId, action, window],
      );
      return { count: num(row?.count), retryAfter: num(row?.retry_after) };
    },

    async insertCard(q: Sql, c: NewCardRow): Promise<string> {
      const byTeam = c.byTeam === true;
      const [row] = await q(
        `INSERT INTO ${s}.cards (space, author_id, kind, title, body, search_text, locale, context, fill_ms,
           shareable, by_team, published_at, created_at, updated_at, stage_changed_at, next_file_at, imported)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $11::boolean, $12::boolean,
           CASE WHEN $12::boolean THEN coalesce($10::timestamptz, now()) END,
           coalesce($10::timestamptz, now()), coalesce($10::timestamptz, now()), coalesce($10::timestamptz, now()),
           CASE WHEN $13::boolean THEN NULL ELSE 'infinity'::timestamptz END, $14::boolean)
         RETURNING id`,
        [
          c.space, byTeam ? null : c.authorId, c.kind, c.title, c.body, c.searchText, c.locale,
          c.context === null ? null : JSON.stringify(c.context), c.fillMs, c.createdAt ?? null,
          byTeam || c.shareable, byTeam, c.file !== false, c.imported === true,
        ],
      );
      const id = String(row!.id);
      if (!byTeam && c.authorId !== null) await follow(q, s, id, c.authorId);
      return id;
    },

    /** `byOperator`: an operator rewrite with publish, which tracker text never replaces (FB-0009). */
    async updateText(q: Sql, id: string, text: { title?: string; body?: string; searchText: string; byOperator?: boolean }) {
      await q(
        `UPDATE ${s}.cards SET title = coalesce($2, title), body = coalesce($3, body), search_text = $4,
           operator_text = operator_text OR $5::boolean, updated_at = now() WHERE id = $1::uuid`,
        [id, text.title ?? null, text.body ?? null, text.searchText, text.byOperator === true],
      );
    },

    /** The author's choice; allowed at any stage, also after filing and publishing. */
    async setShareable(q: Sql, id: string, on: boolean) {
      await q(`UPDATE ${s}.cards SET shareable = $2::boolean, updated_at = now() WHERE id = $1::uuid`, [id, on]);
    },

    async deleteCard(q: Sql, id: string) {
      await q(`DELETE FROM ${s}.cards WHERE id = $1::uuid`, [id]);
    },

    /**
     * Adds or removes one vote and keeps vote_count and weight in step:
     * incrementally on a card without merges; a card with merges is recounted,
     * and a merged card keeps its own count and recounts the card it was merged
     * into. The caller holds the card's row lock. Returns whether anything changed.
     */
    async setVote(q: Sql, cardId: string, userId: string, on: boolean): Promise<boolean> {
      const rows = on
        ? await q(
            `INSERT INTO ${s}.votes (card_id, user_id, segment, factor) VALUES ($1::uuid, $2, NULL, 1)
             ON CONFLICT DO NOTHING RETURNING factor`,
            [cardId, userId],
          )
        : await q(`DELETE FROM ${s}.votes WHERE card_id = $1::uuid AND user_id = $2 RETURNING factor`, [cardId, userId]);
      const row = rows[0];
      if (!row) return false;
      const [card] = await q(
        `SELECT merged_into, EXISTS (SELECT 1 FROM ${s}.cards WHERE merged_into = $1::uuid) AS has_merges
         FROM ${s}.cards WHERE id = $1::uuid`,
        [cardId],
      );
      if (card?.has_merges) {
        await recount(q, cardId);
        return true;
      }
      await q(
        `UPDATE ${s}.cards SET vote_count = vote_count + $2::int, weight = weight + $2::int * $3::numeric,
           weight_changed_at = clock_timestamp() WHERE id = $1::uuid`,
        [cardId, on ? 1 : -1, String(row.factor)],
      );
      if (card?.merged_into != null) await recount(q, String(card.merged_into));
      return true;
    },

    recount,

    async setHidden(q: Sql, id: string, on: boolean) {
      await q(
        `UPDATE ${s}.cards SET hidden_at = CASE WHEN $2::boolean THEN coalesce(hidden_at, now()) END,
           updated_at = now() WHERE id = $1::uuid`,
        [id, on],
      );
    },

    /**
     * Without a tracker: publication follows published_at, so a decision left from
     * tracker mode (operator_published) is cleared or it would win (FB-0009).
     */
    async setPublished(q: Sql, id: string, on: boolean) {
      await q(
        `UPDATE ${s}.cards SET published_at = CASE WHEN $2::boolean THEN coalesce(published_at, now()) END,
           operator_published = NULL, updated_at = now() WHERE id = $1::uuid`,
        [id, on],
      );
    },

    /** With a tracker: the operator decision, which sync never changes (FB-0009). */
    async setOperatorPublished(q: Sql, id: string, on: boolean) {
      await q(`UPDATE ${s}.cards SET operator_published = $2::boolean, updated_at = now() WHERE id = $1::uuid`, [id, on]);
    },

    /** Ids of the cards merged into this one. */
    async mergedIds(q: Sql, id: string): Promise<string[]> {
      const rows = await q(`SELECT id FROM ${s}.cards WHERE merged_into = $1::uuid ORDER BY id`, [id]);
      return rows.map((r) => String(r.id));
    },

    /** Whether any card is merged into this one. */
    async hasMerges(q: Sql, id: string): Promise<boolean> {
      const [row] = await q(`SELECT EXISTS (SELECT 1 FROM ${s}.cards WHERE merged_into = $1::uuid) AS ok`, [id]);
      return Boolean(row?.ok);
    },

    /**
     * Locks the given cards of one space in id order (no deadlocks) and returns
     * them. Cards of other spaces are neither locked nor returned (FB-0007).
     */
    async lockCards(q: Sql, ids: string[], space: string) {
      const rows = await q(
        `SELECT id, kind, stage, merged_into, merged_by, by_team, shareable,
           ${publishedSql()} AS published, hidden_at IS NOT NULL AS hidden
         FROM ${s}.cards WHERE id = ANY($1::uuid[]) AND space = $2 ORDER BY id FOR UPDATE`,
        [ids, space],
      );
      return new Map(rows.map((r) => [String(r.id), lockedOf(r)]));
    },

    mergeInto,
    unmerge,

    releaseMerged,

    lockGroup,

    /**
     * Releases the cards merged into `id` when other users no longer see it
     * (unshared, unpublished, hidden, or moved out of done in a resolved kind).
     * The caller holds the group lock. One unmerged event each.
     */
    async releaseIfNotShown(q: Sql, id: string, visibility: Record<CardKind, VisibilityMode>): Promise<CardEvent[]> {
      const [row] = await q(
        `SELECT id, kind, stage, merged_into, merged_by, by_team, shareable,
           ${publishedSql()} AS published, hidden_at IS NOT NULL AS hidden
         FROM ${s}.cards WHERE id = $1::uuid`,
        [id],
      );
      if (!row || shownToOthers(lockedOf(row), visibility)) return [];
      return releaseMerged(q, id);
    },

    /**
     * FB-0011, inside the caller's transaction: votes (lowering counts and
     * weights), follows, rate-limit rows and unpublished cards go; published
     * cards lose their author, context, locale and fill time. Returns the
     * refs of deleted filed cards.
     */
    async forgetUser(q: Sql, userId: string): Promise<ForgetResult & { withdrawRefs: string[] }> {
      // Every write by the user counts an action, which takes this lock before any card: the same
      // order here, so forgetUser neither deadlocks with a vote nor misses one (a first vote included).
      await lockUser(q, userId);
      // The cards whose votes, author or count change, locked in id order like any other change.
      const touched = await q(
        `SELECT card_id AS id FROM ${s}.votes WHERE user_id = $1 UNION SELECT id FROM ${s}.cards WHERE author_id = $1`,
        [userId],
      );
      await lockGroup(q, touched.map((r) => String(r.id)), null);
      // Cards with merges whose distinct count includes this user (as a voter or a merged card's author).
      const targets = await q(
        `SELECT DISTINCT x.t FROM (
           SELECT coalesce(c.merged_into, c.id) AS t FROM ${s}.votes v JOIN ${s}.cards c ON c.id = v.card_id WHERE v.user_id = $1
           UNION SELECT merged_into FROM ${s}.cards WHERE author_id = $1 AND merged_into IS NOT NULL) x
         WHERE EXISTS (SELECT 1 FROM ${s}.cards m WHERE m.merged_into = x.t) ORDER BY x.t`,
        [userId],
      );
      const [votes] = await q(
        `WITH d AS (DELETE FROM ${s}.votes WHERE user_id = $1 RETURNING card_id, factor),
         g AS (SELECT card_id, count(*)::int AS n, sum(factor) AS w FROM d GROUP BY card_id),
         u AS (UPDATE ${s}.cards c SET vote_count = c.vote_count - g.n, weight = c.weight - g.w,
                 weight_changed_at = clock_timestamp() FROM g WHERE c.id = g.card_id RETURNING 1)
         SELECT coalesce(sum(n), 0)::int AS n, (SELECT count(*) FROM u)::int AS cards FROM g`,
        [userId],
      );
      const follows = await forgetFollows(q, s, userId);
      await q(`DELETE FROM ${s}.rate_limits WHERE user_id = $1`, [userId]);
      const deleted = await q(
        `DELETE FROM ${s}.cards WHERE author_id = $1 AND NOT ${publishedSql()} RETURNING tracker_ref`,
        [userId],
      );
      const [anonymised] = await q(
        `WITH u AS (UPDATE ${s}.cards SET author_id = NULL, context = NULL, locale = NULL, fill_ms = NULL, updated_at = now()
                    WHERE author_id = $1 RETURNING 1)
         SELECT count(*)::int AS n FROM u`,
        [userId],
      );
      for (const t of targets) await recount(q, String(t.t));
      return {
        votes: num(votes?.n),
        follows,
        cardsDeleted: deleted.length,
        cardsAnonymised: num(anonymised?.n),
        withdrawRefs: deleted.filter((r) => r.tracker_ref != null).map((r) => String(r.tracker_ref)),
      };
    },

    async exportUser(userId: string): Promise<Omit<UserExport, "userId" | "exportedAt">> {
      const cards = await sql(
        `SELECT id, space, kind, title, body, locale, context, stage, shareable, ${publishedSql()} AS published,
           hidden_at IS NOT NULL AS hidden, created_at, updated_at
         FROM ${s}.cards WHERE author_id = $1 ORDER BY created_at`,
        [userId],
      );
      const votes = await sql(
        `SELECT v.card_id, v.segment, v.factor, v.created_at,
           CASE WHEN ${publishedSql("c")} THEN c.title END AS card_title
         FROM ${s}.votes v JOIN ${s}.cards c ON c.id = v.card_id
         WHERE v.user_id = $1 ORDER BY v.created_at`,
        [userId],
      );
      return {
        cards: cards.map((r) => ({
          id: String(r.id),
          space: String(r.space),
          kind: r.kind as CardKind,
          title: String(r.title),
          body: String(r.body),
          locale: r.locale == null ? null : String(r.locale),
          context: r.context == null ? null : (json(r.context) as CardContext),
          stage: r.stage as Stage,
          shareable: Boolean(r.shareable),
          published: Boolean(r.published),
          hidden: Boolean(r.hidden),
          createdAt: iso(r.created_at),
          updatedAt: iso(r.updated_at),
        })),
        votes: votes.map((r) => ({
          cardId: String(r.card_id),
          ...(r.card_title == null ? {} : { cardTitle: String(r.card_title) }),
          segment: r.segment == null ? null : String(r.segment),
          factor: num(r.factor),
          createdAt: iso(r.created_at),
        })),
        follows: await followsOf(sql, s, userId),
      };
    },
  };
}

export type Storage = ReturnType<typeof createStorage>;
