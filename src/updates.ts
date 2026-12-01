/**
 * SQL for follows and card events (Updates feed). Server core uses the write
 * helpers below; the updates list, unread count, markSeen and onUpdate belong
 * to the Updates feed feature and live here too when it lands. Every helper
 * takes the query function `q`: the host `sql` or a transaction handle.
 */
import type { Sql, Stage } from "./types.js";

export interface CardEvent {
  id: string;
  cardId: string;
  from: Stage;
  to: Stage;
  at: string;
}

export function follow(q: Sql, s: string, cardId: string, userId: string) {
  return q(
    `INSERT INTO ${s}.follows (user_id, card_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
    [userId, cardId],
  );
}

/** Removes a voter's follow, never the author's. */
export function unfollowVoter(q: Sql, s: string, cardId: string, userId: string) {
  return q(
    `DELETE FROM ${s}.follows f USING ${s}.cards c
     WHERE f.user_id = $1 AND f.card_id = $2 AND c.id = f.card_id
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
    `WITH old AS (SELECT stage FROM ${s}.cards WHERE id = $1 FOR UPDATE),
     upd AS (
       UPDATE ${s}.cards c SET stage = $2, stage_changed_at = now(), updated_at = now()
       FROM old WHERE c.id = $1 AND old.stage <> $2
       RETURNING old.stage AS from_stage)
     INSERT INTO ${s}.card_events (card_id, from_stage, to_stage)
     SELECT $1, from_stage, $2 FROM upd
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
