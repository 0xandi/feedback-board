import postgres from "postgres";
import type { Sql, Transaction } from "feedback-board";

// onnotice: without it postgres.js logs every server NOTICE, such as
// "schema ... already exists, skipping" on each migrate().
export const db = postgres(process.env.DATABASE_URL ?? "", { onnotice: () => {} });

type Params = postgres.ParameterOrJSON<never>[];

export const sql: Sql = (text, params) => db.unsafe(text, params as Params);

// begin() unwraps returned arrays, so the result travels in an object.
export const transaction: Transaction = (fn) =>
  db.begin(async (tx) => ({ result: await fn((t, p) => tx.unsafe(t, p as Params)) })).then((r) => r.result);
