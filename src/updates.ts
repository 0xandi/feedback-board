/**
 * Follows, card events and updates (FB-0012). Every stage change is recorded
 * as a card event; which stages count as updates (`updateStages`) is applied
 * when reading and when calling `onUpdate`, so changing it needs no migration.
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

export interface CardEvent {
  id: string;
  cardId: string;
  from: Stage;
  to: Stage;
  at: string;
}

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
     RETURNING id, card_id, from_stage, to_stage, at`,
    [cardId, to],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    id: String(row.id),
    cardId: String(row.card_id),
    from: row.from_stage as Stage,
    to: row.to_stage as Stage,
    at: new Date(row.at as string).toISOString(),
  };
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

/** The update condition on event `e` of follow `f`. */
function unseenSql(p: Params, stages: readonly Stage[]): string {
  return `e.card_id = f.card_id AND e.at > f.seen_at AND e.to_stage = ANY(${p.add(stages)}::text[])
    AND e.at > now() - interval '${RETENTION}'`;
}

/**
 * The viewer's updates in their space, in one query: one per card (its latest
 * unseen event in `stages`), newest first. `limit = 0` only counts. The
 * viewer must not be an operator, so hidden cards never appear.
 */
export async function readUpdates(q: Sql, s: string, v: Viewer, stages: readonly Stage[], limit: number): Promise<UpdatesResult> {
  const p = new Params();
  const user = p.add(v.userId);
  const visible = visibleSql(p, v);
  if (limit === 0) {
    const [row] = await q(
      `SELECT count(*)::int AS n FROM ${s}.follows f JOIN ${s}.cards c ON c.id = f.card_id
       WHERE f.user_id = ${user} AND ${visible}
         AND EXISTS (SELECT 1 FROM ${s}.card_events e WHERE ${unseenSql(p, stages)})`,
      p.values,
    );
    return { unread: Number(row?.n ?? 0), updates: [] };
  }
  const rows = await q(
    `WITH u AS (
       SELECT DISTINCT ON (c.id) c.id, c.kind, c.title, e.id AS event_id, e.from_stage, e.to_stage, e.at
       FROM ${s}.follows f JOIN ${s}.cards c ON c.id = f.card_id JOIN ${s}.card_events e ON e.card_id = f.card_id
       WHERE f.user_id = ${user} AND ${visible} AND ${unseenSql(p, stages)}
       ORDER BY c.id, e.at DESC, e.id DESC)
     SELECT *, count(*) OVER ()::int AS unread FROM u ORDER BY at DESC, event_id DESC LIMIT ${p.add(limit)}`,
    p.values,
  );
  const updates: Update[] = rows.map((r) => ({
    cardId: String(r.id),
    kind: r.kind as Update["kind"],
    title: String(r.title),
    from: r.from_stage as Stage,
    to: r.to_stage as Stage,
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
 * promise handed to `waitUntil`, never awaited by the caller. An event counts
 * when its stage is in the card space's `updateStages`, the card is not hidden
 * and at least one follower who followed before the change can see the card.
 * `exclude` is the operator who made the change.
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
    const [card] = await sql(`SELECT space, kind, title, hidden_at IS NOT NULL AS hidden FROM ${s}.cards WHERE id = $1::uuid`, [event.cardId]);
    if (!card || card.hidden) return null;
    const space = String(card.space);
    const sc = await configFor(config, space);
    if (!sc.updateStages.includes(event.to)) return null;
    const p = new Params();
    const viewer: Viewer = { userId: "", space, operator: false, visibility: sc.visibility };
    const rows = await sql(
      `SELECT f.user_id FROM ${s}.follows f JOIN ${s}.cards c ON c.id = f.card_id
       WHERE f.card_id = ${p.add(event.cardId)}::uuid
         AND f.created_at <= (SELECT at FROM ${s}.card_events WHERE id = ${p.add(event.id)}::bigint)
         AND f.user_id IS DISTINCT FROM ${p.add(exclude)}::text AND ${visibleSql(p, viewer, "f.user_id")}
       ORDER BY f.created_at, f.user_id`,
      p.values,
    );
    if (rows.length === 0) return null;
    const updated: UpdatedCard = {
      cardId: event.cardId, kind: card.kind as UpdatedCard["kind"], title: String(card.title),
      from: event.from, to: event.to, at: event.at, eventId: event.id, space,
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
