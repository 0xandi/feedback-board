import { afterEach, beforeEach } from "vitest";

import { createBoard, type BoardConfig, type BoardUser, type OperatorKey, type Sql, type Transaction } from "../src/index.js";
import { createKey, hashKey } from "../src/keys.js";
import { testDb, type TestDb } from "./db.js";

export const alice: BoardUser = { id: "alice" };
export const bob: BoardUser = { id: "bob" };
export const carol: BoardUser = { id: "carol" };
export const op: BoardUser = { id: "op" };

let db: TestDb;
/** The board schema of the current test database. */
export let S = "feedback_board";

export const sql: Sql = (text, params) => db.sql(text, params);
export const transaction: Transaction = (fn) => db.transaction(fn);

beforeEach(async () => {
  db = await testDb();
  S = db.schema;
});

/** Background work (lazy sync, hooks) of boards made without their own waitUntil; awaited before the database closes. */
const pending: Promise<unknown>[] = [];

afterEach(async () => {
  await Promise.allSettled(pending.splice(0));
  await db.close();
});

/** getUser for handler tests: the user id comes from an `x-user` header, the space from `x-space`. */
export const getUser: BoardConfig["getUser"] = (request) => {
  const id = request.headers.get("x-user");
  const space = request.headers.get("x-space");
  return id ? { id, ...(space ? { space } : {}) } : null;
};

export const isOperator = (user: BoardUser) => user.id === "op" || user.id.startsWith("op-");

/**
 * Test boards pre-tick "Share on the public board", so tests about publication
 * and visibility modes need not share every card. Tests of sharing itself
 * pass `shareDefault: undefined` (the real default: not shared) or untick per card.
 */
export function make(extra: Partial<BoardConfig> = {}) {
  const waitUntil = (promise: Promise<unknown>) => void pending.push(promise);
  return createBoard({
    sql, transaction, getUser, isOperator, schema: S, waitUntil, shareDefault: { feature: true, bug: true }, ...extra,
  } as BoardConfig);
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

/** "YYYY-MM-DD" `days` from today (negative: in the past). */
export const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

/** A fresh operator key and its `operatorKeys` entry (expires in 30 days unless `extra` says otherwise). */
export async function operatorKey(name: string, extra: Partial<OperatorKey> = {}) {
  const key = createKey();
  return { key, entry: { name, sha256: await hashKey(key), expires: inDays(30), ...extra } };
}
