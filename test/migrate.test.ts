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

  it("schemaStatus() reports the recorded and the required version, and only reads", async () => {
    const b = make();
    expect(await b.api.schemaStatus()).toEqual({ current: 0, required: SCHEMA_VERSION });
    expect(await sql(`SELECT to_regclass($1) AS t`, [`${S}.migrations`])).toEqual([{ t: null }]);
    await migrateTo(transaction, S, 2);
    expect(await b.api.schemaStatus()).toEqual({ current: 2, required: SCHEMA_VERSION });
    await b.api.migrate();
    expect(await b.api.schemaStatus()).toEqual({ current: SCHEMA_VERSION, required: SCHEMA_VERSION });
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

  it("the error names both paths: migrate(), or for Prisma the migration command and migrate deploy", async () => {
    await migrateTo(transaction, S, SCHEMA_VERSION - 1);
    const error = await make().api.list({ id: "a" }, { kind: "feature" }).catch((e: Error) => e);
    expect((error as Error).message).toMatch(
      new RegExp(`version ${SCHEMA_VERSION - 1}, this release needs ${SCHEMA_VERSION}; run migrate\\(\\).*npx feedback-board migrate\\b.*Prisma.*npx feedback-board migration, then npx prisma migrate deploy`),
    );
  });

  it("a schema newer than this release keeps working and is reported to onError once per board", async () => {
    await board();
    await sql(`INSERT INTO ${S}.migrations (version, name) VALUES ($1, 'from a newer release')`, [SCHEMA_VERSION + 1]);
    const reports: { error: unknown; where: string }[] = [];
    const b = make({ onError: (error, { where }) => void reports.push({ error, where }) });
    await Promise.all([b.api.list({ id: "a" }, { kind: "feature" }), b.api.list({ id: "b" }, { kind: "bug" })]);
    await b.api.list({ id: "a" }, { kind: "feature" });
    expect(reports).toHaveLength(1);
    expect(reports[0]!.where).toBe("schema");
    expect(String((reports[0]!.error as Error).message)).toMatch(
      new RegExp(`version ${SCHEMA_VERSION + 1}, newer than this release \\(${SCHEMA_VERSION}\\); the board keeps working`),
    );
    // migrate() on such a database changes nothing and reports the same way.
    const viaMigrate: string[] = [];
    const m = make({ onError: (_error, { where }) => void viaMigrate.push(where) });
    expect(await m.api.migrate()).toEqual({ from: SCHEMA_VERSION + 1, to: SCHEMA_VERSION + 1 });
    await m.api.list({ id: "a" }, { kind: "feature" });
    expect(viaMigrate).toEqual(["schema"]);
  });
});

describe("schemaSql() runs again safely (Prisma replays migrations onto a surviving board schema)", () => {
  const apply = async (statements: string[]) => {
    for (const statement of statements) await sql(statement, []);
  };

  it("each version after the prelude is one DO block guarded by its row in migrations", () => {
    const [schema, table, ...versions] = schemaSql(S);
    expect(schema).toBe(`CREATE SCHEMA IF NOT EXISTS ${S}`);
    expect(table).toMatch(new RegExp(`^CREATE TABLE IF NOT EXISTS ${S}\\.migrations`));
    expect(versions).toHaveLength(MIGRATIONS.length);
    versions.forEach((block, i) => {
      expect(block).toMatch(/^DO \$fb\$\nBEGIN\n/);
      expect(block).toContain(`IF NOT EXISTS (SELECT 1 FROM ${S}.migrations WHERE version = ${MIGRATIONS[i]!.version}) THEN`);
      for (const statement of MIGRATIONS[i]!.up(S)) expect(block).toContain(`EXECUTE $q$${statement}$q$;`);
    });
  });

  it("applying the whole output twice changes nothing and keeps the data", async () => {
    await apply(schemaSql(S));
    const first = { columns: await columns(), versions: await versions() };
    await sql(`INSERT INTO ${S}.cards (author_id, kind, title) VALUES ('alice', 'feature', 'Kept')`, []);
    await apply(schemaSql(S));
    expect({ columns: await columns(), versions: await versions() }).toEqual(first);
    expect(await sql(`SELECT title FROM ${S}.cards`, [])).toEqual([{ title: "Kept" }]);
  });

  it("the whole output on a schema migrate() built is a no-op", async () => {
    await board();
    const migrated = { columns: await columns(), versions: await versions() };
    await apply(schemaSql(S));
    expect({ columns: await columns(), versions: await versions() }).toEqual(migrated);
  });

  it.each(MIGRATIONS.map((m) => m.version).filter((v) => v < SCHEMA_VERSION))(
    "output from version %i on top of a schema at that version gives the fresh schema, twice",
    async (version) => {
      await board();
      const fresh = { columns: await columns(), versions: await versions() };
      await sql(`DROP SCHEMA ${S} CASCADE`, []);
      await migrateTo(transaction, S, version);
      await apply(schemaSql(S, version));
      await apply(schemaSql(S, version));
      expect({ columns: await columns(), versions: (await versions()).map((r) => r.version) }).toEqual({
        columns: fresh.columns,
        versions: fresh.versions.map((r) => r.version),
      });
      expect(await make().api.migrate()).toEqual({ from: SCHEMA_VERSION, to: SCHEMA_VERSION });
    },
  );

  it("the unguarded output of 0.1.x, then the guarded output from its version, then both again", async () => {
    // What init wrote before: plain statements and the version inserts.
    const unguarded = (from: number, to: number) => [
      `CREATE SCHEMA IF NOT EXISTS ${S}`,
      `CREATE TABLE IF NOT EXISTS ${S}.migrations (version int PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`,
      ...MIGRATIONS.filter((m) => m.version > from && m.version <= to).flatMap((m) => [
        ...m.up(S),
        `INSERT INTO ${S}.migrations (version, name) VALUES (${m.version}, '${m.name}') ON CONFLICT DO NOTHING`,
      ]),
    ];
    await apply(unguarded(0, 5));
    await apply(schemaSql(S, 5));
    expect((await versions()).map((r) => r.version)).toEqual(MIGRATIONS.map((m) => m.version));
    // A replay: the plain file fails on its first CREATE TABLE, as Prisma reports it (42P07).
    await expect(apply(unguarded(0, 5))).rejects.toThrow(/already exists/);
    await apply(schemaSql(S, 5));
    expect(await make().api.migrate()).toEqual({ from: SCHEMA_VERSION, to: SCHEMA_VERSION });
  });
});
