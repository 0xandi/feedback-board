import { describe, expect, it } from "vitest";

import { SCHEMA_VERSION, schemaSql } from "../src/index.js";
import { MIGRATIONS, migrateTo } from "../src/migrations.js";
// @ts-expect-error plain JS helper shared with the contract snapshot
import { introspect } from "../scripts/introspect.mjs";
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
