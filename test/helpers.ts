import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach } from "vitest";

import { createBoard, type BoardConfig, type BoardUser, type Sql, type Transaction } from "../src/index.js";

export const alice: BoardUser = { id: "alice" };
export const bob: BoardUser = { id: "bob" };
export const carol: BoardUser = { id: "carol" };
export const op: BoardUser = { id: "op" };
/** The board schema of the current test database. */
export let S = "feedback_board";

export let pg: PGlite;
export const sql: Sql = (text, params) => pg.query(text, params).then((r) => r.rows as Record<string, unknown>[]);
export const transaction: Transaction = (fn) =>
  pg.transaction((tx) => fn((t, p) => tx.query(t, p).then((r) => r.rows as Record<string, unknown>[])));

beforeEach(async () => {
  pg = new PGlite();
});

afterEach(async () => {
  await pg.close();
});

/** getUser for handler tests: the user id comes from an `x-user` header, the space from `x-space`. */
export const getUser: BoardConfig["getUser"] = (request) => {
  const id = request.headers.get("x-user");
  const space = request.headers.get("x-space");
  return id ? { id, ...(space ? { space } : {}) } : null;
};

export const isOperator = (user: BoardUser) => user.id === "op" || user.id.startsWith("op-");

export function make(extra: Partial<BoardConfig> = {}) {
  return createBoard({ sql, transaction, getUser, isOperator, schema: S, ...extra } as BoardConfig);
}

export async function board(extra: Partial<BoardConfig> = {}) {
  const b = make(extra);
  await b.api.migrate();
  return b;
}

/** Creates a card as `user` and publishes it as an operator of the same space. */
export async function published(b: ReturnType<typeof make>, user: BoardUser, title: string, kind: "feature" | "bug" = "feature") {
  const { card } = await b.api.create(user, { kind, title });
  await b.api.publish({ id: "op", ...(user.space ? { space: user.space } : {}) }, card.id);
  return card;
}

/** Sends a request through the handler as `user` (or nobody). */
export function request(
  b: ReturnType<typeof make>,
  method: string,
  path: string,
  options: { user?: BoardUser | null; body?: unknown; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.user) {
    headers["x-user"] = options.user.id;
    if (options.user.space) headers["x-space"] = options.user.space;
  }
  let body: string | undefined;
  if (options.body !== undefined) {
    body = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
    headers["content-type"] ??= "application/json";
  }
  return b.handler(new Request(`http://host.test/api/feedback${path}`, { method, headers, body }));
}

/** No card where vote_count or weight differ from its votes rows. */
export async function assertVoteInvariant() {
  const rows = await sql(
    `SELECT c.id FROM ${S}.cards c LEFT JOIN (
       SELECT card_id, count(*)::int AS n, sum(factor) AS w FROM ${S}.votes GROUP BY card_id) v ON v.card_id = c.id
     WHERE c.vote_count <> coalesce(v.n, 0) OR c.weight <> coalesce(v.w, 0)`,
    [],
  );
  if (rows.length > 0) throw new Error(`vote invariant broken for ${rows.length} card(s)`);
}
