/**
 * The one way tests get a database.
 *
 * - Without TEST_DATABASE_URL: a fresh in-memory PGlite per call.
 * - With TEST_DATABASE_URL (e.g. postgres://postgres:postgres@localhost:5432/postgres):
 *   a node-postgres pool on that server and a unique schema per call
 *   (fb_t_<random>), dropped again in close().
 *
 * Tests never branch on the backend. They pass `schema` to createBoard and use
 * `sql` (and `transaction`) exactly as a host would.
 */
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";

import type { Sql } from "../src/index.js";

export interface TestDb {
  sql: Sql;
  /** Runs fn in one transaction; fn gets an `sql` bound to that transaction. */
  transaction<T>(fn: (sql: Sql) => Promise<T>): Promise<T>;
  /** Board schema name to pass to createBoard. */
  schema: string;
  close(): Promise<void>;
}

export const usingPostgres = Boolean(process.env.TEST_DATABASE_URL);

export async function testDb(): Promise<TestDb> {
  const url = process.env.TEST_DATABASE_URL;
  return url ? postgresDb(url) : pgliteDb();
}

async function pgliteDb(): Promise<TestDb> {
  const db = new PGlite();
  const bind =
    (q: Pick<PGlite, "query">): Sql =>
    (text, params) =>
      q.query(text, params).then((r) => r.rows as Record<string, unknown>[]);
  return {
    sql: bind(db),
    transaction: (fn) => db.transaction((tx) => fn(bind(tx))),
    schema: "feedback_board",
    close: () => db.close(),
  };
}

async function postgresDb(url: string): Promise<TestDb> {
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  const schema = `fb_t_${Math.random().toString(36).slice(2, 12)}`;
  const bind =
    (q: pg.Pool | pg.PoolClient): Sql =>
    (text, params) =>
      q.query(text, params).then((r) => r.rows as Record<string, unknown>[]);
  return {
    sql: bind(pool),
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn(bind(client));
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
    schema,
    async close() {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await pool.end();
    },
  };
}
