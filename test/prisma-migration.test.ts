/**
 * `feedback-board migration` on the Prisma 7 fixture project after init: finds
 * the board migrations, writes the next one when this release is ahead of them,
 * and with --check fails instead of writing.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { main } from "../src/cli/main.js";
import { findBoardMigrations, migrationsDir } from "../src/cli/prisma-migration.js";
import { schemaSql, SCHEMA_VERSION } from "../src/index.js";
import { MIGRATIONS } from "../src/migrations.js";
import { make, S, sql } from "./helpers.js";

const INIT = new Date("2026-12-02T10:11:12Z");
const LATER = new Date("2026-12-20T08:09:10Z");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function run(cwd: string, argv: string[], now = LATER) {
  let out = "";
  let err = "";
  const code = await main(argv, {
    env: {},
    cwd,
    now: () => now,
    fetch: (() => Promise.reject(new Error("no network"))) as never,
    stdout: { write: (t: string) => (out += t) },
    stderr: { write: (t: string) => (err += t) },
  });
  return { code, out, err, json: () => JSON.parse(out) };
}

/** The Prisma 7 fixture after `feedback-board init`. */
async function initialised(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "fb-migration-"));
  dirs.push(dir);
  cpSync(join(import.meta.dirname, "fixtures", "init", "next-prisma7"), dir, { recursive: true });
  expect((await run(dir, ["init"], INIT)).code).toBe(0);
  return dir;
}

const MIGRATIONS_DIR = "prisma/migrations";
const INIT_FOLDER = "20261202101112_feedback_board";
const NEW_PATH = `${MIGRATIONS_DIR}/20261220080910_feedback_board_v${SCHEMA_VERSION}/migration.sql`;

/** Rewrites init's migration as an older release wrote it: plain statements up to `version`. */
function olderInit(dir: string, version: number) {
  const statements = [
    `CREATE SCHEMA IF NOT EXISTS feedback_board`,
    `CREATE TABLE IF NOT EXISTS feedback_board.migrations (version int PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`,
    ...MIGRATIONS.filter((m) => m.version <= version).flatMap((m) => [
      ...m.up("feedback_board"),
      `INSERT INTO feedback_board.migrations (version, name) VALUES (${m.version}, '${m.name}') ON CONFLICT DO NOTHING`,
    ]),
  ];
  const header = `-- Written by \`feedback-board init\`: the feedback board's tables in their own schema,\n-- at board schema version ${version}.\n`;
  writeFileSync(join(dir, MIGRATIONS_DIR, INIT_FOLDER, "migration.sql"), `${header}${statements.join(";\n\n")};\n`);
}

/** A migration file run statement by statement, in the test schema, as Prisma runs it. */
async function applyFile(dir: string, path: string) {
  const body = readFileSync(join(dir, path), "utf8").replace(/^--.*\n/gm, "").replaceAll("feedback_board", S).replace(/;\n$/, "");
  for (const statement of body.split(";\n\n")) await sql(statement, []);
}

describe("feedback-board migration", () => {
  it("right after init: up to date, writes nothing, --check passes", async () => {
    const dir = await initialised();
    const { code, out } = await run(dir, ["migration"]);
    expect(code).toBe(0);
    expect(out).toContain(`cover board schema version ${SCHEMA_VERSION}, the version of this feedback-board: nothing to write`);
    expect(readdirSync(join(dir, MIGRATIONS_DIR))).toEqual([INIT_FOLDER]);
    expect((await run(dir, ["migration", "--check"])).code).toBe(0);
    expect((await run(dir, ["migration", "--json"])).json()).toEqual({
      dir: MIGRATIONS_DIR,
      schemas: [{ schema: "feedback_board", covered: SCHEMA_VERSION, upToDate: true, migrations: [{ folder: INIT_FOLDER, version: SCHEMA_VERSION }] }],
      current: SCHEMA_VERSION,
      upToDate: true,
      written: false,
    });
  });

  it("board migrations newer than this feedback-board (a rolled-back package): writes nothing, --check passes", async () => {
    const dir = await initialised();
    const file = join(dir, MIGRATIONS_DIR, INIT_FOLDER, "migration.sql");
    writeFileSync(file, `${readFileSync(file, "utf8")}\nINSERT INTO feedback_board.migrations (version, name) VALUES (${SCHEMA_VERSION + 1}, 'x');\n`);
    for (const argv of [["migration"], ["migration", "--check"]]) {
      const { code, out } = await run(dir, argv);
      expect(code, argv.join(" ")).toBe(0);
      expect(out).toContain(`cover board schema version ${SCHEMA_VERSION + 1}, newer than this feedback-board (${SCHEMA_VERSION}): nothing to write`);
    }
    expect(readdirSync(join(dir, MIGRATIONS_DIR))).toEqual([INIT_FOLDER]);
  });

  it("behind: writes schemaSql(schema, covered) under a timestamped folder, then is up to date", async () => {
    const dir = await initialised();
    olderInit(dir, 5);
    const { code, out } = await run(dir, ["migration"]);
    expect(code).toBe(0);
    expect(out).toContain(`cover board schema version 5; this feedback-board needs ${SCHEMA_VERSION}`);
    expect(out).toContain(`wrote  ${NEW_PATH}`);
    expect(out).toContain("npx prisma migrate deploy");
    const written = readFileSync(join(dir, NEW_PATH), "utf8");
    expect(written).toMatch(/^-- Written by `feedback-board migration`/);
    expect(written).toContain(`${schemaSql("feedback_board", 5).join(";\n\n")};\n`);
    expect(findBoardMigrations(join(dir, MIGRATIONS_DIR)).map((m) => m.version)).toEqual([5, SCHEMA_VERSION]);
    expect((await run(dir, ["migration", "--check"])).code).toBe(0);
    expect((await run(dir, ["migration"])).out).toContain("nothing to write");
  });

  it("the old init file and the written one build the schema migrate() expects, also when Prisma replays the new one", async () => {
    const dir = await initialised();
    olderInit(dir, 5);
    await run(dir, ["migration"]);
    await applyFile(dir, `${MIGRATIONS_DIR}/${INIT_FOLDER}/migration.sql`);
    await applyFile(dir, NEW_PATH);
    await applyFile(dir, NEW_PATH);
    expect(await make().api.migrate()).toEqual({ from: SCHEMA_VERSION, to: SCHEMA_VERSION });
  });

  it("--check: exits 3 and writes nothing when a board migration is missing", async () => {
    const dir = await initialised();
    olderInit(dir, 7);
    const { code, err, out } = await run(dir, ["migration", "--check"]);
    expect(code).toBe(3);
    expect(out).toBe("");
    expect(err).toBe(`The board migrations in ${MIGRATIONS_DIR} cover board schema version 7; this feedback-board needs ${SCHEMA_VERSION}.\nRun npx feedback-board migration and commit the new migration.\n`);
    expect(readdirSync(join(dir, MIGRATIONS_DIR))).toEqual([INIT_FOLDER]);
    const json = await run(dir, ["migration", "--check", "--json"]);
    expect(json.code).toBe(3);
    expect(json.json()).toMatchObject({ error: { code: "migration_missing" }, schemas: [{ covered: 7, upToDate: false }], current: SCHEMA_VERSION, upToDate: false, written: false });
  });

  it("--dry-run: says what it would write and writes nothing", async () => {
    const dir = await initialised();
    olderInit(dir, 7);
    const { code, out } = await run(dir, ["migration", "--dry-run"]);
    expect(code).toBe(0);
    expect(out).toContain(`Dry run: nothing written. Would write ${NEW_PATH}.`);
    expect(existsSync(join(dir, NEW_PATH))).toBe(false);
    expect((await run(dir, ["migration", "--dry-run", "--json"])).json()).toMatchObject({ written: false, dryRun: true, path: NEW_PATH });
  });

  it("finds the board migration by its version inserts in another schema, and by init's header alone", async () => {
    const dir = await initialised();
    const file = join(dir, MIGRATIONS_DIR, INIT_FOLDER, "migration.sql");
    writeFileSync(file, `${schemaSql("board", 0).slice(0, 4).join(";\n\n")};\n`);
    mkdirSync(join(dir, MIGRATIONS_DIR, "20260101000000_init"));
    writeFileSync(join(dir, MIGRATIONS_DIR, "20260101000000_init", "migration.sql"), `CREATE TABLE "User" (id text PRIMARY KEY);\n`);
    expect(findBoardMigrations(join(dir, MIGRATIONS_DIR))).toEqual([{ folder: INIT_FOLDER, schema: "board", version: 2 }]);
    await run(dir, ["migration"]);
    expect(readFileSync(join(dir, NEW_PATH), "utf8")).toContain(`${schemaSql("board", 2).join(";\n\n")};\n`);

    writeFileSync(file, "-- Written by `feedback-board init`: the feedback board's tables in their own schema,\n-- at board schema version 4.\nSELECT 1;\n");
    rmSync(join(dir, NEW_PATH, ".."), { recursive: true });
    expect(findBoardMigrations(join(dir, MIGRATIONS_DIR))).toEqual([{ folder: INIT_FOLDER, schema: "feedback_board", version: 4 }]);
  });

  it("reads migrations.path from prisma.config.ts", async () => {
    const dir = await initialised();
    writeFileSync(
      join(dir, "prisma.config.ts"),
      `import { defineConfig, env } from "prisma/config";\nexport default defineConfig({ schema: "db/schema.prisma", migrations: { path: "./db/migrations" }, datasource: { url: env("DATABASE_URL") } });\n`,
    );
    expect(migrationsDir(dir)).toBe("db/migrations");
    olderInit(dir, 3);
    cpSync(join(dir, MIGRATIONS_DIR), join(dir, "db/migrations"), { recursive: true });
    rmSync(join(dir, "prisma"), { recursive: true });
    const { code, out } = await run(dir, ["migration"]);
    expect(code).toBe(0);
    expect(out).toContain(`wrote  db/migrations/20261220080910_feedback_board_v${SCHEMA_VERSION}/migration.sql`);
  });

  it("finds init's migration next to a schema folder, where init writes it", async () => {
    const dir = await initialised();
    olderInit(dir, 3);
    mkdirSync(join(dir, "prisma/schema"));
    cpSync(join(dir, "prisma/schema.prisma"), join(dir, "prisma/schema/schema.prisma"));
    rmSync(join(dir, "prisma/schema.prisma"));
    writeFileSync(join(dir, "prisma.config.ts"), readFileSync(join(dir, "prisma.config.ts"), "utf8").replace('"prisma/schema.prisma"', '"prisma/schema"'));
    cpSync(join(dir, MIGRATIONS_DIR), join(dir, "prisma/schema/migrations"), { recursive: true });
    rmSync(join(dir, MIGRATIONS_DIR), { recursive: true });
    expect(migrationsDir(dir)).toBe("prisma/schema/migrations");
    const { code, out } = await run(dir, ["migration"]);
    expect(code).toBe(0);
    expect(out).toContain(`wrote  prisma/schema/migrations/20261220080910_feedback_board_v${SCHEMA_VERSION}/migration.sql`);
  });

  it("no migrations folder, or no board migration in it: a usage error that says what to do", async () => {
    const dir = await initialised();
    rmSync(join(dir, MIGRATIONS_DIR, INIT_FOLDER), { recursive: true });
    const none = await run(dir, ["migration"]);
    expect(none.code).toBe(1);
    expect(none.err).toContain(`No board migration in ${MIGRATIONS_DIR}`);
    expect(none.err).toContain("npx feedback-board init");
    rmSync(join(dir, "prisma"), { recursive: true });
    const missing = await run(dir, ["migration", "--json"]);
    expect(missing.code).toBe(1);
    expect(missing.json().error).toMatchObject({ code: "usage", message: expect.stringContaining(`No Prisma migrations folder (${MIGRATIONS_DIR})`) });
  });

  it("several board schemas: compares each on its own, one migration for the ones behind", async () => {
    const dir = await initialised();
    const other = join(dir, MIGRATIONS_DIR, "20261203000000_other_board");
    mkdirSync(other);
    writeFileSync(join(other, "migration.sql"), `${schemaSql("other_board").join(";\n\n")};\n`);
    const current = await run(dir, ["migration", "--check"]);
    expect(current.code).toBe(0);
    expect(current.out).toContain(`for schema feedback_board cover board schema version ${SCHEMA_VERSION}, the version`);
    expect(current.out).toContain(`for schema other_board cover board schema version ${SCHEMA_VERSION}, the version`);

    writeFileSync(join(other, "migration.sql"), `${schemaSql("other_board").slice(0, 6).join(";\n\n")};\n`);
    const check = await run(dir, ["migration", "--check"]);
    expect(check.code).toBe(3);
    expect(check.err).toContain(`for schema other_board cover board schema version 4; this feedback-board needs ${SCHEMA_VERSION}`);
    expect(check.err).not.toContain("for schema feedback_board");

    expect((await run(dir, ["migration"])).code).toBe(0);
    const written = readFileSync(join(dir, NEW_PATH), "utf8");
    expect(written).toContain(`${schemaSql("other_board", 4).join(";\n\n")};\n`);
    expect(written).not.toContain("feedback_board.");
    expect((await run(dir, ["migration", "--check"])).code).toBe(0);
  });

  it("the target folder exists: exits 3 and writes nothing", async () => {
    const dir = await initialised();
    olderInit(dir, 7);
    mkdirSync(join(dir, NEW_PATH, ".."), { recursive: true });
    const { code, err } = await run(dir, ["migration"]);
    expect(code).toBe(3);
    expect(err).toContain("exists already");
    expect(existsSync(join(dir, NEW_PATH))).toBe(false);
  });

  it("is in --help", async () => {
    expect((await run(process.cwd(), ["--help"])).out).toContain("migration [--check] [--dry-run]");
  });
});
