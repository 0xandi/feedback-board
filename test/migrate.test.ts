import { describe, expect, it } from "vitest";

import { SCHEMA_VERSION, schemaSql } from "../src/index.js";
import { board, make, sql, S } from "./helpers.js";

const columns = () =>
  sql(
    `SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
     WHERE table_schema = $1 ORDER BY table_name, column_name`,
    [S],
  );
const versions = () => sql(`SELECT version, name FROM ${S}.migrations ORDER BY version`, []);

describe("migrate", () => {
  it("creates the schema at the latest version, then does nothing", async () => {
    const b = make();
    expect(await b.api.migrate()).toEqual({ from: 0, to: SCHEMA_VERSION });
    expect(await b.api.migrate()).toEqual({ from: SCHEMA_VERSION, to: SCHEMA_VERSION });
    expect((await versions()).map((r) => r.version)).toEqual([1]);
  });

  it("applies each migration once under parallel runs", async () => {
    const b = make();
    await Promise.all([b.api.migrate(), b.api.migrate(), make().api.migrate()]);
    expect((await versions()).map((r) => r.version)).toEqual([1]);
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
