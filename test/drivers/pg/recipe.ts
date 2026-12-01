import pg from "pg";
import type { Sql, Transaction } from "feedback-board";

export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

export const sql: Sql = (text, params) => pool.query(text, params).then((r) => r.rows);

export const transaction: Transaction = async (fn) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn((t, p) => client.query(t, p).then((r) => r.rows));
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
};
