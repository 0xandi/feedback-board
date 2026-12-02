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
import { followsOf, forgetFollows, follow } from "./updates.js";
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
  space: string;
  hidden: boolean;
  filed: boolean;
  trackerRef: string | null;
  /** Sync is sending the card to the tracker right now (its filing marker is within the lease). */
  filing: boolean;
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
 * The visibility predicate, shared by list, similar, vote, edit, operator
 * lookups and the Updates feed. Same space; operators see everything there;
 * others never see hidden cards, always see their own, and see other users'
 * cards only when the author shared them, the team published them and the
 * kind's mode allows it (FB-0007, FB-0009). The tracker cannot override sharing.
 * `userSql` replaces the viewer's id with a column (one predicate per follower).
 */
export function visibleSql(p: Params, v: Viewer, userSql?: string): string {
  const kinds = (mode: VisibilityMode) =>
    (Object.keys(v.visibility) as CardKind[]).filter((k) => v.visibility[k] === mode);
  return `(c.space = ${p.add(v.space)} AND (${p.add(v.operator)}::boolean OR (c.hidden_at IS NULL AND (
      c.author_id = ${userSql ?? p.add(v.userId)}
      OR (c.shareable AND c.published_at IS NOT NULL AND (
            c.kind = ANY(${p.add(kinds("public"))}::text[])
         OR (c.kind = ANY(${p.add(kinds("resolved"))}::text[]) AND c.stage = 'done')))))))`;
}

/** Other users' done or closed cards older than 90 days drop out of lists. */
function recentSql(p: Params, v: Viewer): string {
  return `(c.author_id IS NOT DISTINCT FROM ${p.add(v.userId)}
    OR c.stage NOT IN ('done','closed') OR c.stage_changed_at >= now() - interval '${RECENT_DAYS} days')`;
}

function columns(s: string, p: Params, userId: string): string {
  const user = p.add(userId);
  return `c.id, c.space, c.author_id, c.kind, c.title, c.body, c.locale, c.context, c.stage,
    c.stage_changed_at, c.published_at IS NOT NULL AS published, c.hidden_at IS NOT NULL AS hidden,
    c.tracker_ref, coalesce(c.filing_since >= now() - interval '${FILING_LEASE}', false) AS filing, c.duplicate_of, c.shareable, c.vote_count, c.weight, c.created_at, c.updated_at,
    EXISTS (SELECT 1 FROM ${s}.votes v WHERE v.card_id = c.id AND v.user_id = ${user}) AS voted`;
}

function toRow(r: Record<string, unknown>, userId: string, operator: boolean): CardRow {
  const authorId = r.author_id == null ? null : String(r.author_id);
  const mine = authorId === userId;
  const published = Boolean(r.published);
  const hidden = Boolean(r.hidden);
  const trackerRef = r.tracker_ref == null ? null : String(r.tracker_ref);
  const filing = Boolean(r.filing);
  const stage = r.stage as Stage;
  const card: Card = {
    id: String(r.id),
    kind: r.kind as CardKind,
    title: String(r.title),
    body: String(r.body),
    locale: r.locale == null ? null : String(r.locale),
    stage,
    stageChangedAt: iso(r.stage_changed_at),
    published,
    duplicateOf: r.duplicate_of == null ? null : String(r.duplicate_of),
    voters: num(r.vote_count),
    weight: num(r.weight),
    votedByMe: Boolean(r.voted),
    mine,
    editable: mine && stage === "received" && !published && !hidden && trackerRef === null && !filing,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
  if (mine || operator) card.shareable = Boolean(r.shareable);
  if (operator) {
    card.context = r.context == null ? null : (json(r.context) as CardContext);
    card.hidden = hidden;
    card.filed = trackerRef !== null;
  }
  return { card, authorId, space: String(r.space), hidden, filed: trackerRef !== null, trackerRef, filing };
}

export interface NewCardRow {
  space: string;
  authorId: string;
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
}

export function createStorage(options: { sql: Sql; transaction: Transaction; schema: string }) {
  const { sql, transaction } = options;
  const s = options.schema;

  async function select(q: Sql, v: Viewer, where: (p: Params) => string, tail = ""): Promise<CardRow[]> {
    const p = new Params();
    const cols = columns(s, p, v.userId);
    const text = `SELECT ${cols} FROM ${s}.cards c WHERE ${visibleSql(p, v)} AND ${where(p)} ${tail}`;
    const rows = await q(text, p.values);
    return rows.map((r) => toRow(r, v.userId, v.operator));
  }

  return {
    sql,
    transaction,
    schema: s,

    list(v: Viewer, kind: CardKind): Promise<CardRow[]> {
      return select(
        sql,
        v,
        (p) => `c.kind = ${p.add(kind)} AND ${recentSql(p, v)}`,
        `ORDER BY c.vote_count DESC, c.created_at DESC LIMIT ${LIST_LIMIT}`,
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
        `SELECT ${cols}, ${visibleSql(p, v)} AS visible FROM ${s}.cards c
         WHERE c.id = ${p.add(id)}::uuid AND c.space = ${p.add(v.space)} ${lock ? "FOR UPDATE OF c" : ""}`,
        p.values,
      );
      const r = rows[0];
      return r ? { ...toRow(r, v.userId, v.operator), visible: Boolean(r.visible) } : null;
    },

    /** Candidates for similar-card search: visible, not hidden, closed, a duplicate or old. */
    similar(v: Viewer, kind: CardKind, patterns: string[]): Promise<CardRow[]> {
      return select(
        sql,
        v,
        (p) => `c.kind = ${p.add(kind)} AND c.hidden_at IS NULL AND c.stage <> 'closed'
          AND c.duplicate_of IS NULL AND ${recentSql(p, v)}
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
        (p) => `c.author_id IS NOT NULL AND c.hidden_at IS NULL AND c.duplicate_of IS NULL
          AND c.published_at IS NULL AND c.stage = 'received'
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
     * The cards merged into `id` in the viewer's space, oldest first. Every
     * card is user-written today, also those with a NULL author_id (a
     * forgotten user's text), so `author` is always "user" and the CLI wraps
     * the title as untrusted. Team cards must bring their own marker column
     * and map it here; a NULL author_id alone never means "team".
     */
    async mergedInto(v: Viewer, id: string): Promise<{ id: string; title: string; author: "user" | "team" }[]> {
      const rows = await sql(
        `SELECT id, title FROM ${s}.cards WHERE duplicate_of = $1::uuid AND space = $2 ORDER BY created_at, id`,
        [id, v.space],
      );
      return rows.map((r) => ({ id: String(r.id), title: String(r.title), author: "user" as const }));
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
        `SELECT count(*)::int AS n FROM ${s}.cards WHERE space = $1 AND created_at > now() - interval '1 day'`,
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
      const [row] = await q(
        `INSERT INTO ${s}.cards (space, author_id, kind, title, body, search_text, locale, context, fill_ms,
           shareable, created_at, updated_at, stage_changed_at, next_file_at, imported)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $11::boolean,
           coalesce($10::timestamptz, now()), coalesce($10::timestamptz, now()), coalesce($10::timestamptz, now()),
           CASE WHEN $12::boolean THEN NULL ELSE 'infinity'::timestamptz END, $13::boolean)
         RETURNING id`,
        [
          c.space, c.authorId, c.kind, c.title, c.body, c.searchText, c.locale,
          c.context === null ? null : JSON.stringify(c.context), c.fillMs, c.createdAt ?? null, c.shareable, c.file !== false,
          c.imported === true,
        ],
      );
      const id = String(row!.id);
      await follow(q, s, id, c.authorId);
      return id;
    },

    async updateText(q: Sql, id: string, text: { title?: string; body?: string; searchText: string }) {
      await q(
        `UPDATE ${s}.cards SET title = coalesce($2, title), body = coalesce($3, body), search_text = $4,
           updated_at = now() WHERE id = $1::uuid`,
        [id, text.title ?? null, text.body ?? null, text.searchText],
      );
    },

    /** The author's choice; allowed at any stage, also after filing and publishing. */
    async setShareable(q: Sql, id: string, on: boolean) {
      await q(`UPDATE ${s}.cards SET shareable = $2::boolean, updated_at = now() WHERE id = $1::uuid`, [id, on]);
    },

    async deleteCard(q: Sql, id: string) {
      await q(`DELETE FROM ${s}.cards WHERE id = $1::uuid`, [id]);
    },

    /** Adds or removes one vote and keeps vote_count and weight in step. Returns whether anything changed. */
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
      await q(
        `UPDATE ${s}.cards SET vote_count = vote_count + $2::int, weight = weight + $2::int * $3::numeric,
           weight_changed_at = now() WHERE id = $1::uuid`,
        [cardId, on ? 1 : -1, String(row.factor)],
      );
      return true;
    },

    async setHidden(q: Sql, id: string, on: boolean) {
      await q(
        `UPDATE ${s}.cards SET hidden_at = CASE WHEN $2::boolean THEN coalesce(hidden_at, now()) END,
           updated_at = now() WHERE id = $1::uuid`,
        [id, on],
      );
    },

    async setPublished(q: Sql, id: string, on: boolean) {
      await q(
        `UPDATE ${s}.cards SET published_at = CASE WHEN $2::boolean THEN coalesce(published_at, now()) END,
           updated_at = now() WHERE id = $1::uuid`,
        [id, on],
      );
    },

    /** Ids of the cards marked as duplicates of this one. */
    async duplicatesOf(q: Sql, id: string): Promise<string[]> {
      const rows = await q(`SELECT id FROM ${s}.cards WHERE duplicate_of = $1::uuid ORDER BY id FOR UPDATE`, [id]);
      return rows.map((r) => String(r.id));
    },

    /** Locks the given cards in id order (no deadlocks) and returns their space, stage and link. */
    async lockCards(q: Sql, ids: string[]) {
      const rows = await q(
        `SELECT id, space, stage, duplicate_of FROM ${s}.cards WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
        [ids],
      );
      return new Map(
        rows.map((r) => [
          String(r.id),
          { space: String(r.space), stage: r.stage as Stage, duplicateOf: r.duplicate_of == null ? null : String(r.duplicate_of) },
        ]),
      );
    },

    async setDuplicateOf(q: Sql, id: string, of: string | null) {
      await q(`UPDATE ${s}.cards SET duplicate_of = $2::uuid, updated_at = now() WHERE id = $1::uuid`, [id, of]);
    },

    /**
     * FB-0011, inside the caller's transaction: votes (lowering counts and
     * weights), follows, rate-limit rows and unpublished cards go; published
     * cards lose their author. Returns the refs of deleted filed cards.
     */
    async forgetUser(q: Sql, userId: string): Promise<ForgetResult & { withdrawRefs: string[] }> {
      const [votes] = await q(
        `WITH d AS (DELETE FROM ${s}.votes WHERE user_id = $1 RETURNING card_id, factor),
         g AS (SELECT card_id, count(*)::int AS n, sum(factor) AS w FROM d GROUP BY card_id),
         u AS (UPDATE ${s}.cards c SET vote_count = c.vote_count - g.n, weight = c.weight - g.w,
                 weight_changed_at = now() FROM g WHERE c.id = g.card_id RETURNING 1)
         SELECT coalesce(sum(n), 0)::int AS n, (SELECT count(*) FROM u)::int AS cards FROM g`,
        [userId],
      );
      const follows = await forgetFollows(q, s, userId);
      await q(`DELETE FROM ${s}.rate_limits WHERE user_id = $1`, [userId]);
      const deleted = await q(
        `DELETE FROM ${s}.cards WHERE author_id = $1 AND published_at IS NULL RETURNING tracker_ref`,
        [userId],
      );
      const [anonymised] = await q(
        `WITH u AS (UPDATE ${s}.cards SET author_id = NULL, updated_at = now() WHERE author_id = $1 RETURNING 1)
         SELECT count(*)::int AS n FROM u`,
        [userId],
      );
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
        `SELECT id, space, kind, title, body, locale, context, stage, shareable, published_at IS NOT NULL AS published,
           hidden_at IS NOT NULL AS hidden, created_at, updated_at
         FROM ${s}.cards WHERE author_id = $1 ORDER BY created_at`,
        [userId],
      );
      const votes = await sql(
        `SELECT v.card_id, v.segment, v.factor, v.created_at,
           CASE WHEN c.published_at IS NOT NULL THEN c.title END AS card_title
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
