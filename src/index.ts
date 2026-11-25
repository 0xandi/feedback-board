import { assertSchemaName, schemaSql } from "./schema.js";
import {
  STAGES,
  TrackerBusyError,
  type BoardConfig,
  type BoardUser,
  type Card,
  type CardKind,
  type NewCard,
  type Stage,
  type SyncResult,
} from "./types.js";

export * from "./types.js";
export { schemaSql } from "./schema.js";

const KINDS: readonly CardKind[] = ["feature", "bug"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_SYNC_ATTEMPTS = 5;
const STATUS_BATCH = 50;
const LIST_LIMIT = 500;

/** A rejected request. `code` is stable; `message` is safe to show the user. */
export class BoardError extends Error {
  constructor(
    public code: "invalid" | "limit" | "not_found",
    message: string,
  ) {
    super(message);
    this.name = "BoardError";
  }
}

export interface Board {
  /** Creates the schema and tables if missing. Idempotent. */
  migrate(): Promise<void>;
  /** Cards this user may see in this scope, most voted first. */
  list(user: BoardUser, scope: string): Promise<Card[]>;
  create(user: BoardUser, scope: string, input: NewCard): Promise<Card>;
  /** Adds (on = true) or removes this user's vote. Returns the new count. */
  vote(user: BoardUser, scope: string, cardId: string, on: boolean): Promise<number>;
  /** Pushes new cards to the tracker and pulls status changes. Run it on a timer. */
  sync(): Promise<SyncResult>;
}

export function createBoard(config: BoardConfig): Board {
  const sql = config.sql;
  const s = assertSchemaName(config.schema ?? "feedback_board");
  const showAll = config.visibility === "all";
  const publicKinds = config.publicKinds ?? ["feature"];
  const cardsPerDay = config.limits?.cardsPerDay ?? 10;
  const titleMax = config.limits?.titleMax ?? 120;
  const bodyMax = config.limits?.bodyMax ?? 4000;
  const pushPerSync = config.pushPerSync ?? 4;

  // $1 scope, $2 user id, $3 public kinds, $4 show all. Own cards always; other
  // users' only when their kind is public and (show all, or tracker approved).
  const visibleTo = `c.scope = $1 AND (c.author_id = $2 OR (c.kind = ANY($3::text[]) AND ($4::boolean OR c.is_public)))`;

  async function toCards(rows: Record<string, unknown>[]): Promise<Card[]> {
    let names = new Map<string, string>();
    if (config.showAuthors && config.resolveNames && rows.length > 0) {
      const ids = [...new Set(rows.map((r) => String(r.author_id)))];
      names = await config.resolveNames(ids);
    }
    return rows.map((r) => {
      const card: Card = {
        id: String(r.id),
        kind: r.kind as CardKind,
        title: String(r.title),
        body: String(r.body),
        stage: r.stage as Stage,
        votes: Number(r.votes),
        votedByMe: Boolean(r.voted),
        mine: Boolean(r.mine),
        createdAt: new Date(r.created_at as string).toISOString(),
      };
      const name = config.showAuthors ? names.get(String(r.author_id)) : undefined;
      if (name) card.authorName = name;
      return card;
    });
  }

  const selectCards = `
    SELECT c.id, c.kind, c.title, c.body, c.stage, c.created_at, c.author_id,
           c.author_id = $2 AS mine,
           (SELECT count(*)::int FROM ${s}.votes v WHERE v.card_id = c.id) AS votes,
           EXISTS (SELECT 1 FROM ${s}.votes v WHERE v.card_id = c.id AND v.user_id = $2) AS voted
    FROM ${s}.cards c`;

  function requireUser(user: BoardUser, scope: string) {
    if (!user || typeof user.id !== "string" || user.id.length === 0) {
      throw new BoardError("invalid", "No user");
    }
    if (typeof scope !== "string" || scope.length === 0) {
      throw new BoardError("invalid", "No scope");
    }
  }

  return {
    async migrate() {
      for (const statement of schemaSql(s)) await sql(statement, []);
    },

    async list(user, scope) {
      requireUser(user, scope);
      const rows = await sql(
        `${selectCards} WHERE ${visibleTo} ORDER BY votes DESC, c.created_at DESC LIMIT ${LIST_LIMIT}`,
        [scope, user.id, publicKinds, showAll],
      );
      return toCards(rows);
    },

    async create(user, scope, input) {
      requireUser(user, scope);
      const kind = input?.kind;
      if (!KINDS.includes(kind)) throw new BoardError("invalid", "Choose feature or bug");
      const title = typeof input.title === "string" ? input.title.trim() : "";
      if (title.length < 3) throw new BoardError("invalid", "The title is too short");
      if (title.length > titleMax) {
        throw new BoardError("invalid", `The title can have at most ${titleMax} characters`);
      }
      const body = typeof input.body === "string" ? input.body.trim() : "";
      if (body.length > bodyMax) {
        throw new BoardError("invalid", `The description can have at most ${bodyMax} characters`);
      }
      const fillMs =
        typeof input.fillMs === "number" && Number.isFinite(input.fillMs)
          ? Math.max(0, Math.min(Math.round(input.fillMs), 86_400_000))
          : null;

      const recent = await sql(
        `SELECT count(*)::int AS n FROM ${s}.cards
         WHERE scope = $1 AND author_id = $2 AND created_at > now() - interval '1 day'`,
        [scope, user.id],
      );
      if (Number(recent[0]?.n ?? 0) >= cardsPerDay) {
        throw new BoardError("limit", "You have added a lot of cards today. Please try again tomorrow.");
      }

      const inserted = await sql(
        `INSERT INTO ${s}.cards (scope, author_id, kind, title, body, fill_ms)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [scope, user.id, kind, title, body, fillMs],
      );
      const rows = await sql(`${selectCards} WHERE c.id = $5 AND ${visibleTo}`, [
        scope,
        user.id,
        publicKinds,
        showAll,
        inserted[0]!.id,
      ]);
      const [card] = await toCards(rows);
      return card!;
    },

    async vote(user, scope, cardId, on) {
      requireUser(user, scope);
      if (typeof cardId !== "string" || !UUID.test(cardId)) {
        throw new BoardError("not_found", "Card not found");
      }
      // Only on a card this user can see, and not on their own.
      const visible = await sql(
        `SELECT c.id FROM ${s}.cards c WHERE c.id = $5 AND c.author_id <> $2 AND ${visibleTo}`,
        [scope, user.id, publicKinds, showAll, cardId],
      );
      if (visible.length === 0) throw new BoardError("not_found", "Card not found");

      if (on) {
        await sql(
          `INSERT INTO ${s}.votes (card_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [cardId, user.id],
        );
      } else {
        await sql(`DELETE FROM ${s}.votes WHERE card_id = $1 AND user_id = $2`, [cardId, user.id]);
      }
      const count = await sql(`SELECT count(*)::int AS n FROM ${s}.votes WHERE card_id = $1`, [cardId]);
      return Number(count[0]?.n ?? 0);
    },

    async sync() {
      const result: SyncResult = { pushed: 0, failed: 0, updated: 0, throttled: false };
      const tracker = config.tracker;
      if (!tracker) return result;

      const pending = await sql(
        `SELECT id, kind, title, body, fill_ms FROM ${s}.cards
         WHERE tracker_ref IS NULL AND sync_attempts < $1
         ORDER BY created_at LIMIT $2`,
        [MAX_SYNC_ATTEMPTS, pushPerSync],
      );
      for (const row of pending) {
        try {
          const { ref } = await tracker.submit({
            kind: row.kind as CardKind,
            title: String(row.title),
            body: String(row.body),
            fillMs: row.fill_ms == null ? null : Number(row.fill_ms),
          });
          await sql(
            `UPDATE ${s}.cards SET tracker_ref = $2, sync_error = NULL, updated_at = now() WHERE id = $1`,
            [row.id, ref],
          );
          result.pushed++;
        } catch (error) {
          if (error instanceof TrackerBusyError) {
            result.throttled = true;
            break;
          }
          await sql(
            `UPDATE ${s}.cards SET sync_attempts = sync_attempts + 1, sync_error = $2 WHERE id = $1`,
            [row.id, String((error as Error)?.message ?? error).slice(0, 500)],
          );
          result.failed++;
        }
      }

      const tracked = await sql(
        `SELECT id, tracker_ref, stage, is_public FROM ${s}.cards WHERE tracker_ref IS NOT NULL`,
        [],
      );
      for (let i = 0; i < tracked.length; i += STATUS_BATCH) {
        const batch = tracked.slice(i, i + STATUS_BATCH);
        let states;
        try {
          states = await tracker.statuses(batch.map((r) => String(r.tracker_ref)));
        } catch (error) {
          if (error instanceof TrackerBusyError) {
            result.throttled = true;
            break;
          }
          throw error;
        }
        for (const row of batch) {
          const state = states.get(String(row.tracker_ref));
          if (!state || !STAGES.includes(state.stage)) continue;
          if (state.stage === row.stage && state.public === row.is_public) continue;
          await sql(
            `UPDATE ${s}.cards SET stage = $2, is_public = $3, updated_at = now() WHERE id = $1`,
            [row.id, state.stage, state.public],
          );
          result.updated++;
        }
      }
      return result;
    },
  };
}
