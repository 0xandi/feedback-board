/**
 * Follows, card events and updates (FB-0012). Every stage change is recorded
 * as a card event, and so is every merge and unmerge (FB-0014); which stages
 * count as updates (`updateStages`) is applied to stage events when reading
 * and when calling `onUpdate`, so changing it needs no migration. Followers of
 * a card merged into another one also follow that card: joined through
 * `merged_into` at read time, so unmerging needs no cleanup.
 * Every SQL helper takes the query function `q`: the host `sql` or a
 * transaction handle. Card visibility is storage's predicate, never redone here.
 */
import { configFor, type ResolvedConfig } from "./config.js";
import { Params, visibleSql, type Viewer } from "./storage.js";
import type { Sql, Stage, Update, UpdatedCard, UpdatesResult } from "./types.js";

/** Card events older than this are never updates and are pruned by sync. */
export const RETENTION = "180 days";
export const PRUNE_PER_RUN = 1000;
export const UPDATES_MAX = 50;
export const SEEN_IDS_MAX = 100;

export type CardEventType = "stage" | "merged" | "unmerged";

export interface CardEvent {
  id: string;
  type: CardEventType;
  cardId: string;
  from: Stage;
  to: Stage;
  /** Merge events: the receiving card. */
  mergedInto: string | null;
  at: string;
}

const eventOf = (row: Record<string, unknown>): CardEvent => ({
  id: String(row.id),
  type: row.type as CardEventType,
  cardId: String(row.card_id),
  from: row.from_stage as Stage,
  to: row.to_stage as Stage,
  mergedInto: row.merged_into == null ? null : String(row.merged_into),
  at: new Date(row.at as string).toISOString(),
});

export function follow(q: Sql, s: string, cardId: string, userId: string) {
  return q(
    `INSERT INTO ${s}.follows (user_id, card_id) VALUES ($1, $2::uuid) ON CONFLICT DO NOTHING`,
    [userId, cardId],
  );
}

/** Removes a voter's follow, never the author's. */
export function unfollowVoter(q: Sql, s: string, cardId: string, userId: string) {
  return q(
    `DELETE FROM ${s}.follows f USING ${s}.cards c
     WHERE f.user_id = $1 AND f.card_id = $2::uuid AND c.id = f.card_id
       AND c.author_id IS DISTINCT FROM $1`,
    [userId, cardId],
  );
}

/**
 * Moves a card to `to` and records one card event, in one statement. Returns
 * the event, or null when the stage did not change.
 */
export async function recordStageChange(q: Sql, s: string, cardId: string, to: Stage): Promise<CardEvent | null> {
  const rows = await q(
    `WITH old AS (SELECT stage FROM ${s}.cards WHERE id = $1::uuid FOR UPDATE),
     upd AS (
       UPDATE ${s}.cards c SET stage = $2, stage_changed_at = now(), updated_at = now()
       FROM old WHERE c.id = $1::uuid AND old.stage <> $2
       RETURNING old.stage AS from_stage)
     INSERT INTO ${s}.card_events (card_id, from_stage, to_stage)
     SELECT $1::uuid, from_stage, $2 FROM upd
     RETURNING id, type, card_id, from_stage, to_stage, merged_into, at`,
    [cardId, to],
  );
  return rows[0] ? eventOf(rows[0]) : null;
}

/** Records that `cardId` was merged into (or out of) `target`, showing `from` before and `to` after. */
export async function recordMergeEvent(
  q: Sql,
  s: string,
  cardId: string,
  type: "merged" | "unmerged",
  target: string,
  from: Stage,
  to: Stage,
): Promise<CardEvent> {
  const [row] = await q(
    `INSERT INTO ${s}.card_events (card_id, type, merged_into, from_stage, to_stage) VALUES ($1::uuid, $2, $3::uuid, $4, $5)
     RETURNING id, type, card_id, from_stage, to_stage, merged_into, at`,
    [cardId, type, target, from, to],
  );
  return eventOf(row!);
}

/** Deletes every follow of a user (forgetUser). Returns how many. */
export async function forgetFollows(q: Sql, s: string, userId: string): Promise<number> {
  const [row] = await q(
    `WITH d AS (DELETE FROM ${s}.follows WHERE user_id = $1 RETURNING 1) SELECT count(*)::int AS n FROM d`,
    [userId],
  );
  return Number(row?.n ?? 0);
}

/** A user's follows across all spaces (exportUser). */
export async function followsOf(q: Sql, s: string, userId: string) {
  const rows = await q(
    `SELECT card_id, created_at, seen_at FROM ${s}.follows WHERE user_id = $1 ORDER BY created_at`,
    [userId],
  );
  return rows.map((r) => ({
    cardId: String(r.card_id),
    since: new Date(r.created_at as string).toISOString(),
    seenAt: new Date(r.seen_at as string).toISOString(),
  }));
}

/**
 * The update condition on event `e` for follow `f` of card `c`: the card's own
 * merge events, and stage events in `stages` of the card it shows the stage
 * of (the receiving card while merged, else itself). A follower of both a
 * merged card and the receiving card gets that stage change once, on the
 * receiving card.
 */
function unseenSql(p: Params, s: string, stages: readonly Stage[]): string {
  return `e.at > f.seen_at AND e.at > now() - interval '${RETENTION}'
    AND ((e.card_id = c.id AND e.type <> 'stage')
      OR (e.type = 'stage' AND e.to_stage = ANY(${p.add(stages)}::text[]) AND (
        (c.merged_into IS NULL AND e.card_id = c.id)
        OR (e.card_id = c.merged_into
          AND NOT EXISTS (SELECT 1 FROM ${s}.follows f2 WHERE f2.user_id = f.user_id AND f2.card_id = c.merged_into)))))`;
}

/**
 * The viewer's updates in their space, in one query: one per card (its latest
 * unseen event in `stages`), newest first. `limit = 0` only counts. The
 * viewer must not be an operator, so hidden cards never appear. A merge
 * event names the receiving card only while the viewer sees it: an unmerge
 * after the card was hidden, unpublished or un-shared leaves `mergedInto` out.
 */
export async function readUpdates(q: Sql, s: string, v: Viewer, stages: readonly Stage[], limit: number): Promise<UpdatesResult> {
  const p = new Params();
  const user = p.add(v.userId);
  const visible = visibleSql(p, v);
  if (limit === 0) {
    const [row] = await q(
      `SELECT count(*)::int AS n FROM ${s}.follows f JOIN ${s}.cards c ON c.id = f.card_id
       WHERE f.user_id = ${user} AND ${visible}
         AND EXISTS (SELECT 1 FROM ${s}.card_events e
                     WHERE (e.card_id = c.id OR e.card_id = c.merged_into) AND ${unseenSql(p, s, stages)})`,
      p.values,
    );
    return { unread: Number(row?.n ?? 0), updates: [] };
  }
  const rows = await q(
    `WITH u AS (
       SELECT DISTINCT ON (c.id) c.id, c.kind, c.title, e.id AS event_id, e.type, e.from_stage, e.to_stage,
         e.merged_into, e.at
       FROM ${s}.follows f JOIN ${s}.cards c ON c.id = f.card_id
         JOIN ${s}.card_events e ON e.card_id = c.id OR e.card_id = c.merged_into
       WHERE f.user_id = ${user} AND ${visible} AND ${unseenSql(p, s, stages)}
       ORDER BY c.id, e.at DESC, e.id DESC)
     SELECT u.*, c.title AS merged_title, count(*) OVER ()::int AS unread
     FROM u LEFT JOIN ${s}.cards c ON c.id = u.merged_into AND ${visible}
     ORDER BY u.at DESC, u.event_id DESC LIMIT ${p.add(limit)}`,
    p.values,
  );
  const updates: Update[] = rows.map((r) => ({
    type: r.type as Update["type"],
    cardId: String(r.id),
    kind: r.kind as Update["kind"],
    title: String(r.title),
    from: r.from_stage as Stage,
    to: r.to_stage as Stage,
    ...(r.type !== "stage" && r.merged_title != null
      ? { mergedInto: { id: String(r.merged_into), title: String(r.merged_title) } }
      : {}),
    at: new Date(r.at as string).toISOString(),
  }));
  return { unread: Number(rows[0]?.unread ?? 0), updates };
}

/** Marks the user's follows in `space` seen: all of them, or only `cardIds` (valid UUIDs). */
export function markSeen(q: Sql, s: string, userId: string, space: string, cardIds: string[] | null) {
  return q(
    `UPDATE ${s}.follows f SET seen_at = now() FROM ${s}.cards c
     WHERE c.id = f.card_id AND f.user_id = $1 AND c.space = $2
       AND ($3::uuid[] IS NULL OR f.card_id = ANY($3::uuid[]))`,
    [userId, space, cardIds],
  );
}

/** Deletes at most PRUNE_PER_RUN card events past the retention window. Returns how many. */
export async function pruneEvents(q: Sql, s: string): Promise<number> {
  const [row] = await q(
    `WITH d AS (DELETE FROM ${s}.card_events WHERE id IN (
       SELECT id FROM ${s}.card_events WHERE at < now() - interval '${RETENTION}' ORDER BY at LIMIT ${PRUNE_PER_RUN})
       RETURNING 1)
     SELECT count(*)::int AS n FROM d`,
    [],
  );
  return Number(row?.n ?? 0);
}

/**
 * Calls `onUpdate` for committed card events, sequentially in one background
 * promise handed to `waitUntil`, never awaited by the caller. A stage event
 * counts when its stage is in the card space's `updateStages` and the card is
 * not merged (a merged card shows another card's stage); its followers are
 * the card's and those of the cards merged into it. A merge event always
 * counts and goes to the merged card's own followers. Either way the card is
 * not hidden and at least one follower who followed before the event can see
 * the card they follow. `exclude` is the operator who made the change. A
 * merge event names the receiving card only while other users see it.
 */
export function createNotifier(config: ResolvedConfig, sql: Sql, s: string) {
  const hook = config.raw.onUpdate;

  function report(error: unknown, where: string, cardId?: string) {
    try {
      config.onError(error, cardId ? { where, cardId } : { where });
    } catch {
      // a throwing onError must not surface either
    }
  }

  async function prepare(event: CardEvent, exclude: string | null): Promise<[UpdatedCard, string[]] | null> {
    const [card] = await sql(
      `SELECT c.space, c.kind, c.title, c.hidden_at IS NOT NULL AS hidden, c.merged_into IS NOT NULL AS merged
       FROM ${s}.cards c WHERE c.id = $1::uuid`,
      [event.cardId],
    );
    if (!card || card.hidden) return null;
    const space = String(card.space);
    const sc = await configFor(config, space);
    const stage = event.type === "stage";
    if (stage && (card.merged || !sc.updateStages.includes(event.to))) return null;
    const p = new Params();
    const viewer: Viewer = { userId: "", space, operator: false, visibility: sc.visibility };
    const id = p.add(event.cardId);
    const rows = await sql(
      `SELECT f.user_id FROM ${s}.follows f JOIN ${s}.cards c ON c.id = f.card_id
       WHERE (c.id = ${id}::uuid${stage ? ` OR c.merged_into = ${id}::uuid` : ""})
         AND f.created_at <= (SELECT at FROM ${s}.card_events WHERE id = ${p.add(event.id)}::bigint)
         AND f.user_id IS DISTINCT FROM ${p.add(exclude)}::text AND ${visibleSql(p, viewer, "f.user_id")}
       GROUP BY f.user_id ORDER BY min(f.created_at), f.user_id`,
      p.values,
    );
    if (rows.length === 0) return null;
    // The receiving card is named only while every user sees it (viewer "" is no author).
    let mergedTitle: string | null = null;
    if (!stage && event.mergedInto) {
      const m = new Params();
      const [target] = await sql(
        `SELECT c.title FROM ${s}.cards c WHERE c.id = ${m.add(event.mergedInto)}::uuid AND ${visibleSql(m, viewer)}`,
        m.values,
      );
      mergedTitle = target ? String(target.title) : null;
    }
    const updated: UpdatedCard = {
      type: event.type, cardId: event.cardId, kind: card.kind as UpdatedCard["kind"], title: String(card.title),
      from: event.from, to: event.to,
      ...(event.mergedInto && mergedTitle !== null ? { mergedInto: { id: event.mergedInto, title: mergedTitle } } : {}),
      at: event.at, eventId: event.id, space,
    };
    return [updated, rows.map((r) => String(r.user_id))];
  }

  return function notify(events: CardEvent[], exclude: string | null = null): void {
    if (!hook || events.length === 0) return;
    const promise = (async () => {
      for (const event of events) {
        try {
          const call = await prepare(event, exclude);
          if (call) await hook(...call);
        } catch (error) {
          report(error, "onUpdate", event.cardId);
        }
      }
    })();
    try {
      config.raw.waitUntil?.(promise);
    } catch (error) {
      report(error, "waitUntil");
    }
  };
}
