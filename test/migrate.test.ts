import { describe, expect, it } from "vitest";

import { SCHEMA_VERSION, schemaSql, type Transaction } from "../src/index.js";
import { MIGRATIONS, migrateTo } from "../src/migrations.js";
// @ts-expect-error plain JS helper shared with the contract snapshot
import { introspect } from "../scripts/introspect.mjs";
import { usingPostgres } from "./db.js";
import { board, make, sql, S, transaction } from "./helpers.js";

const columns = (): Promise<string> => introspect(sql, S);
const versions = () => sql(`SELECT version, name FROM ${S}.migrations ORDER BY version`, []);

describe("migrate", () => {
  it("creates the schema at the latest version, then does nothing", async () => {
    const b = make();
    expect(await b.api.migrate()).toEqual({ from: 0, to: SCHEMA_VERSION });
    expect(await b.api.migrate()).toEqual({ from: SCHEMA_VERSION, to: SCHEMA_VERSION });
    expect((await versions()).map((r) => r.version)).toEqual(MIGRATIONS.map((m) => m.version));
  });

  it("applies each migration once under parallel runs", async () => {
    const b = make();
    await Promise.all([b.api.migrate(), b.api.migrate(), make().api.migrate()]);
    expect((await versions()).map((r) => r.version)).toEqual(MIGRATIONS.map((m) => m.version));
  });

  it("upgrades a version 1 schema to the latest", async () => {
    await migrateTo(transaction, S, 1);
    expect(await make().api.migrate()).toEqual({ from: 1, to: SCHEMA_VERSION });
    expect(await sql(`SELECT count(*)::int AS n FROM ${S}.withdrawals`, [])).toEqual([{ n: 0 }]);
  });

  it("version 3 adds cards.shareable; existing cards become not shareable", async () => {
    await migrateTo(transaction, S, 2);
    await sql(`INSERT INTO ${S}.cards (author_id, kind, title) VALUES ('alice', 'feature', 'Old card')`, []);
    expect(await make().api.migrate()).toEqual({ from: 2, to: SCHEMA_VERSION });
    expect(await sql(`SELECT shareable FROM ${S}.cards`, [])).toEqual([{ shareable: false }]);
  });

  it("version 4 lets rate_limits count operator key requests", async () => {
    await migrateTo(transaction, S, 3);
    const insert = () => sql(`INSERT INTO ${S}.rate_limits (user_id, action, window_start, count) VALUES ('key:agent', 'operator', now(), 1)`, []);
    await expect(insert()).rejects.toThrow(/rate_limits_action_check/);
    expect(await make().api.migrate()).toEqual({ from: 3, to: SCHEMA_VERSION });
    await insert();
    await expect(sql(`INSERT INTO ${S}.rate_limits (user_id, action, window_start, count) VALUES ('a', 'other', now(), 1)`, [])).rejects.toThrow(
      /rate_limits_action_check/,
    );
  });

  it("version 6 lets rate_limits count similar searches", async () => {
    await migrateTo(transaction, S, 5);
    const insert = () => sql(`INSERT INTO ${S}.rate_limits (user_id, action, window_start, count) VALUES ('alice', 'similar', now(), 1)`, []);
    await expect(insert()).rejects.toThrow(/rate_limits_action_check/);
    expect(await make().api.migrate()).toEqual({ from: 5, to: SCHEMA_VERSION });
    await insert();
    await sql(`INSERT INTO ${S}.rate_limits (user_id, action, window_start, count) VALUES ('key:agent', 'operator', now(), 1)`, []);
    await expect(sql(`INSERT INTO ${S}.rate_limits (user_id, action, window_start, count) VALUES ('a', 'other', now(), 1)`, [])).rejects.toThrow(
      /rate_limits_action_check/,
    );
  });

  it("sets a 5 s lock_timeout in every migration transaction and names the table when it runs out", async () => {
    const seen: string[] = [];
    const timingOut: Transaction = (fn) =>
      transaction((q) =>
        fn(async (text, params) => {
          seen.push(text);
          if (/^ALTER TABLE/.test(text.trim())) {
            throw Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
          }
          return q(text, params);
        }),
      );
    await migrateTo(transaction, S, 2);
    const error = await migrateTo(timingOut, S).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(
      new RegExp(`migration 3 \\(shareable cards\\) waited more than 5s for a lock on table ${S}\\.cards.*migrate\\(\\) again`),
    );
    expect((error as Error).cause).toMatchObject({ code: "55P03" });
    const lockLine = seen.findIndex((t) => t === "SET LOCAL lock_timeout = '5s'");
    expect(lockLine).toBeGreaterThan(-1);
    expect(seen.findIndex((t) => t.startsWith("ALTER TABLE"))).toBeGreaterThan(lockLine);
    // Other errors pass through unchanged.
    const failing: Transaction = (fn) =>
      transaction((q) => fn((text, params) => (/^ALTER TABLE/.test(text.trim()) ? Promise.reject(new Error("boom")) : q(text, params))));
    await expect(migrateTo(failing, S)).rejects.toThrow(/^boom$/);
    expect(await make().api.migrate()).toEqual({ from: 2, to: SCHEMA_VERSION });
  });

  it.skipIf(!usingPostgres)("fails after 5 s when a host transaction holds a table lock (real Postgres)", async () => {
    await migrateTo(transaction, S, 3);
    let release!: () => void;
    let locked!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const ready = new Promise<void>((r) => (locked = r));
    const holder = transaction(async (q) => {
      await q(`SELECT * FROM ${S}.rate_limits`, []);
      locked();
      await held;
    });
    await ready;
    const started = Date.now();
    try {
      await expect(make().api.migrate()).rejects.toThrow(/migration 4 .*lock on table .*\.rate_limits/);
    } finally {
      release();
      await holder;
    }
    expect(Date.now() - started).toBeGreaterThanOrEqual(4_500);
    expect(await make().api.migrate()).toEqual({ from: 3, to: SCHEMA_VERSION });
  });

  it("version 8 keeps existing duplicate links as merges by the team", async () => {
    await migrateTo(transaction, S, 7);
    const [target] = await sql(
      `INSERT INTO ${S}.cards (author_id, kind, title, published_at, shareable) VALUES ('bob', 'feature', 'Target', now(), true) RETURNING id`,
      [],
    );
    await sql(`INSERT INTO ${S}.cards (author_id, kind, title, duplicate_of) VALUES ('alice', 'feature', 'Dup', $1)`, [target!.id]);
    await sql(`INSERT INTO ${S}.card_events (card_id, from_stage, to_stage) VALUES ($1, 'received', 'planned')`, [target!.id]);
    expect(await make().api.migrate()).toEqual({ from: 7, to: SCHEMA_VERSION });
    expect(await sql(`SELECT title, merged_into, merged_by, by_team FROM ${S}.cards ORDER BY title`, [])).toEqual([
      { title: "Dup", merged_into: target!.id, merged_by: "team", by_team: false },
      { title: "Target", merged_into: null, merged_by: null, by_team: false },
    ]);
    expect(await sql(`SELECT type, merged_into FROM ${S}.card_events`, [])).toEqual([{ type: "stage", merged_into: null }]);
  });

  it("refuses a v0.1 schema", async () => {
    await sql(`CREATE SCHEMA ${S}`, []);
    await sql(`CREATE TABLE ${S}.cards (id uuid PRIMARY KEY, scope text)`, []);
    await expect(make().api.migrate()).rejects.toThrow(/v0.1 schema exists.*drop the schema/);
  });

  it("schemaSql() through plain sql equals migrate()", async () => {
    await board();
    const migrated = { columns: await columns(), versions: await versions() };
    await sql(`DROP SCHEMA ${S} CASCADE`, []);
    for (const statement of schemaSql(S)) await sql(statement, []);
    expect({ columns: await columns(), versions: await versions() }).toEqual(migrated);
    expect(await make().api.migrate()).toEqual({ from: SCHEMA_VERSION, to: SCHEMA_VERSION });
    expect(schemaSql(S, SCHEMA_VERSION).some((s) => s.includes(`CREATE TABLE ${S}.cards`))).toBe(false);
  });

  it("refuses api calls before the schema is current", async () => {
    const b = make();
    await expect(b.api.list({ id: "a" }, { kind: "feature" })).rejects.toThrow(/schema is at version 0.*run migrate\(\)/);
    await b.api.migrate();
    await expect(b.api.list({ id: "a" }, { kind: "feature" })).resolves.toBeDefined();
  });
});
