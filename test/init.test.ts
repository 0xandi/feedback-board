/**
 * `feedback-board init` and `migrate` on fixture project trees (test/fixtures/init),
 * copied to a temporary folder per test. The generated Next.js projects are
 * built and served against Postgres in CI (scripts/init-apps.mjs).
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { BOARD_SEGMENTS, componentFile, exportedNames, GET_USER_STUB, migratesBoard } from "../src/cli/init.js";
import { main } from "../src/cli/main.js";
import { routes } from "../src/contract.js";
import { schemaSql, SCHEMA_VERSION } from "../src/index.js";
import { make, S, sql } from "./helpers.js";

const NOW = new Date("2026-12-02T10:11:12Z");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(fixture: string): string {
  const dir = mkdtempSync(join(tmpdir(), "fb-init-"));
  dirs.push(dir);
  cpSync(join(import.meta.dirname, "fixtures", "init", fixture), dir, { recursive: true });
  return dir;
}

async function run(cwd: string, argv: string[], env: Record<string, string | undefined> = {}) {
  let out = "";
  let err = "";
  const code = await main(argv, {
    env,
    cwd,
    now: () => NOW,
    fetch: (() => Promise.reject(new Error("no network"))) as never,
    stdout: { write: (t: string) => (out += t) },
    stderr: { write: (t: string) => (err += t) },
  });
  return { code, out, err, json: () => JSON.parse(out) };
}

const read = (dir: string, path: string) => readFileSync(join(dir, path), "utf8");
const ROUTE = "app/api/feedback/[...path]/route.ts";

describe("init for Next.js + Prisma", () => {
  it("Prisma 7: config with the adapter and the generated client, route, migration from schemaSql(), env placeholders", async () => {
    const dir = project("next-prisma7");
    const { code, out } = await run(dir, ["init"]);
    expect(code).toBe(0);

    const config = read(dir, "lib/feedback-board.ts");
    expect(config).toContain('import { PrismaPg } from "@prisma/adapter-pg";');
    expect(config).toContain('import { PrismaClient } from "../generated/prisma/client";');
    expect(config).toContain("new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) })");
    expect(config).toContain("operatorKeys: parseOperatorKeys(process.env.FEEDBACK_BOARD_KEYS)");
    expect(config).toContain("syncSecret: process.env.FEEDBACK_BOARD_SYNC_SECRET || undefined");
    expect(config).toContain(GET_USER_STUB);
    // Recipes for the common auth libraries, as comments.
    for (const name of ["Auth.js", "Clerk", "Better Auth"]) expect(config).toContain(name);
    // getUser may return operator; the isOperator comment names both ways.
    expect(config).toContain('operator: session.user.role === "admin"');
    expect(config).toMatch(/Two ways, either one is enough: getUser returns operator: true[\s\S]*or isOperator decides here/);
    expect(config).not.toMatch(/migrate\(/);

    const route = read(dir, ROUTE);
    expect(route).toContain('import { board } from "../../../../lib/feedback-board";');
    for (const method of ["GET", "POST", "PATCH", "DELETE"]) expect(route).toContain(`export const ${method} = board.handler;`);

    const migration = read(dir, "prisma/migrations/20261202101112_feedback_board/migration.sql");
    for (const statement of schemaSql()) expect(migration).toContain(statement);
    // Later upgrades go through feedback-board migration, which finds this file by its header.
    expect(migration).toMatch(new RegExp(`^-- Written by \`feedback-board init\`[\\s\\S]*at board schema version ${SCHEMA_VERSION}\\. After updating feedback-board, run npx feedback-board migration`));
    expect(migration).not.toContain("schemaSql(");
    expect(existsSync(join(dir, "instrumentation.ts"))).toBe(false);

    expect(read(dir, ".env.example")).toMatch(/^FEEDBACK_BOARD_KEYS=$/m);
    expect(read(dir, ".env.example")).toMatch(/^FEEDBACK_BOARD_SYNC_SECRET=$/m);

    expect(out).toContain("wrote     lib/feedback-board.ts");
    expect(out).toContain("npx prisma migrate dev");
    expect(out).toContain("After each feedback-board update, run npx feedback-board migration");
    expect(out).not.toContain("schemaSql");
    expect(out).toContain("you use Auth.js / NextAuth");
    expect(out).toContain("init did not write it in: it found no file that exports auth from NextAuth()");
    expect(read(dir, "components/feedback-board.tsx")).toBe(componentFile());
    expect(out).toContain("wrote     components/feedback-board.tsx");
    expect(out).toContain("Put <FeedbackBoard /> from components/feedback-board.tsx on any page, e.g. app/feedback/page.tsx");
    expect(out).toContain('import { FeedbackBoard } from "../../components/feedback-board";');
    expect(out).toContain("Route groups and your app's own login gate decide where it really belongs.");
    expect(out).not.toContain("npm install @prisma/adapter-pg");
  });

  it("the migration applied as plain SQL gives the schema migrate() expects", async () => {
    const dir = project("next-prisma7");
    await run(dir, ["init"]);
    const migration = read(dir, "prisma/migrations/20261202101112_feedback_board/migration.sql");
    // The file without its comment header, run statement by statement in this test's schema.
    const body = migration.replace(/^--.*\n/gm, "").replaceAll("feedback_board", S).replace(/;\n$/, "");
    for (const statement of body.split(";\n\n")) await sql(statement, []);
    expect(await make().api.migrate()).toEqual({ from: SCHEMA_VERSION, to: SCHEMA_VERSION });
  });

  it("Prisma 6 in src/: client from @prisma/client, the datasource's env variable, src/ paths", async () => {
    const dir = project("next-prisma6");
    const { code, out } = await run(dir, ["init"]);
    expect(code).toBe(0);
    const config = read(dir, "src/lib/feedback-board.ts");
    expect(config).toContain('import { PrismaClient } from "@prisma/client";');
    expect(config).toContain("new PrismaClient()");
    expect(config).not.toContain("adapter");
    expect(existsSync(join(dir, `src/${ROUTE}`))).toBe(true);
    expect(existsSync(join(dir, "prisma/migrations/20261202101112_feedback_board/migration.sql"))).toBe(true);
    expect(out).toContain("Set POSTGRES_PRISMA_URL");
  });

  it("Prisma 7 without @prisma/adapter-pg says to install it", async () => {
    const dir = project("next-prisma7");
    const pkg = JSON.parse(read(dir, "package.json"));
    delete pkg.dependencies["@prisma/adapter-pg"];
    writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
    expect((await run(dir, ["init"])).out).toContain("npm install @prisma/adapter-pg");
  });

  it("a Prisma 7 client generated elsewhere is imported by its relative path", async () => {
    const dir = project("next-prisma7");
    writeFileSync(join(dir, "prisma/schema.prisma"), 'generator client {\n  provider = "prisma-client"\n  output = "../src/db/generated"\n}\n');
    mkdirSync(join(dir, "src"));
    // src/ without src/app: the app stays at the root, so the config is lib/.
    await run(dir, ["init"]);
    expect(read(dir, "lib/feedback-board.ts")).toContain('from "../src/db/generated/client"');
  });
});

describe("init for Next.js + pg and postgres.js", () => {
  it("pg: config, route, instrumentation.ts that migrates on server start only; .env.example appended", async () => {
    const dir = project("next-pg");
    const { code, out } = await run(dir, ["init"]);
    expect(code).toBe(0);

    const config = read(dir, "lib/feedback-board.ts");
    expect(config).toContain('import pg from "pg";');
    expect(config).toContain("new pg.Pool({ connectionString: process.env.DATABASE_URL })");
    // The config never migrates at module level: next build must not need a database.
    expect(config).not.toMatch(/migrate\(/);

    const instrumentation = read(dir, "instrumentation.ts");
    expect(instrumentation).toContain("export async function register()");
    expect(instrumentation).toContain('process.env.NEXT_RUNTIME === "nodejs"');
    expect(instrumentation).toContain('process.env.NEXT_PHASE !== "phase-production-build"');
    expect(instrumentation).toContain('await import("./lib/feedback-board")');
    expect(instrumentation).toContain("board.api.migrate()");

    // Appended, the host's lines kept.
    expect(read(dir, ".env.example")).toMatch(/^DATABASE_URL=\nOTHER=1\n\n# feedback-board/);
    expect(out).toContain("appended  .env.example");
    expect(out).toContain("npx feedback-board migrate");
    expect(out).toContain("getUser in lib/feedback-board.ts uses Clerk");
    expect(out).not.toContain("instrumentationHook");
    expect(existsSync(join(dir, "prisma"))).toBe(false);
  });

  it("postgres.js in src/: postgres() with onnotice, src/instrumentation.ts", async () => {
    const dir = project("next-postgres");
    expect((await run(dir, ["init"])).code).toBe(0);
    const config = read(dir, "src/lib/feedback-board.ts");
    expect(config).toContain('import postgres from "postgres";');
    expect(config).toContain("onnotice: () => {}");
    expect(config).toContain("db.begin(");
    expect(read(dir, "src/instrumentation.ts")).toContain('await import("./lib/feedback-board")');
    expect(existsSync(join(dir, "instrumentation.ts"))).toBe(false);
    expect(read(dir, ".env.example").startsWith("# feedback-board")).toBe(true);
  });

  it("Next.js 14 is told to enable the instrumentation hook", async () => {
    const dir = project("next-pg");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { next: "14.2.3", pg: "8.0.0" } }));
    expect((await run(dir, ["init"])).out).toContain("experimental: { instrumentationHook: true }");
  });
});

describe("init never overwrites", () => {
  it("any existing target stops it before it writes anything, listing the files", async () => {
    const dir = project("next-pg");
    mkdirSync(join(dir, "lib"));
    writeFileSync(join(dir, "lib/feedback-board.ts"), "// mine\n");
    const before = read(dir, ".env.example");
    const { code, err } = await run(dir, ["init"]);
    expect(code).toBe(3);
    expect(err).toContain("init wrote nothing");
    expect(err).toContain("lib/feedback-board.ts");
    expect(read(dir, "lib/feedback-board.ts")).toBe("// mine\n");
    expect(existsSync(join(dir, ROUTE))).toBe(false);
    expect(existsSync(join(dir, "instrumentation.ts"))).toBe(false);
    expect(read(dir, ".env.example")).toBe(before);
  });

  it("a second run finds its own files and stops; --json names the conflicts", async () => {
    const dir = project("next-prisma7");
    expect((await run(dir, ["init"])).code).toBe(0);
    const again = await run(dir, ["init", "--json"], {});
    expect(again.code).toBe(3);
    expect(again.json()).toMatchObject({
      error: { code: "conflict" },
      conflicts: expect.arrayContaining(["lib/feedback-board.ts", ROUTE, "prisma/migrations/20261202101112_feedback_board"]),
    });
  });

  it("an existing instrumentation.ts stops init with the lines to add; once they are in, init goes on", async () => {
    const dir = project("next-pg");
    const own = "export async function register() {\n  await startTracing();\n}\n";
    writeFileSync(join(dir, "instrumentation.ts"), own);
    const first = await run(dir, ["init"]);
    expect(first.code).toBe(3);
    expect(first.err).toContain("Add to register() in instrumentation.ts");
    expect(first.err).toContain("board.api.migrate()");
    expect(read(dir, "instrumentation.ts")).toBe(own);

    writeFileSync(join(dir, "instrumentation.ts"), own.replace("startTracing();", 'startTracing();\n  const { board } = await import("./lib/feedback-board");\n  await board.api.migrate();'));
    const second = await run(dir, ["init"]);
    expect(second.code).toBe(0);
    expect(second.out).toContain("kept      instrumentation.ts");
    expect(existsSync(join(dir, "lib/feedback-board.ts"))).toBe(true);
  });

  it("an instrumentation.ts that only mentions feedback-board, in a comment, is not taken as migrating it", async () => {
    const dir = project("next-pg");
    writeFileSync(join(dir, "instrumentation.ts"), "// TODO: wire feedback-board later\nexport async function register() {}\n");
    const { code, err } = await run(dir, ["init"]);
    expect(code).toBe(3);
    expect(err).toContain("Add to register() in instrumentation.ts");
    expect(migratesBoard('// const { board } = await import("./lib/feedback-board");\n// await board.api.migrate();\n')).toBe(false);
    expect(migratesBoard('const { board } = await import("@/lib/feedback-board");\nawait board.api.migrate();\n')).toBe(true);
  });

  it("appends only the key .env.example lacks", async () => {
    const dir = project("next-pg");
    writeFileSync(join(dir, ".env.example"), "DATABASE_URL=\nFEEDBACK_BOARD_KEYS=\n");
    expect((await run(dir, ["init"])).code).toBe(0);
    const env = read(dir, ".env.example");
    expect(env.match(/^FEEDBACK_BOARD_KEYS=/gm)).toHaveLength(1);
    expect(env.match(/^FEEDBACK_BOARD_SYNC_SECRET=/gm)).toHaveLength(1);
    expect(env.startsWith("DATABASE_URL=\nFEEDBACK_BOARD_KEYS=\n\n# feedback-board: optional")).toBe(true);
  });

  it("leaves .env.example alone when it has both keys", async () => {
    const dir = project("next-postgres");
    writeFileSync(join(dir, ".env.example"), "FEEDBACK_BOARD_KEYS=\nFEEDBACK_BOARD_SYNC_SECRET=\n");
    const { json } = await run(dir, ["init", "--json"]);
    expect(json().files.map((f: { path: string }) => f.path)).not.toContain(".env.example");
    expect(read(dir, ".env.example")).toBe("FEEDBACK_BOARD_KEYS=\nFEEDBACK_BOARD_SYNC_SECRET=\n");
  });
});

describe("init --dry-run, --json and other stacks", () => {
  it("--dry-run prints the plan and writes nothing", async () => {
    const dir = project("next-pg");
    const before = read(dir, ".env.example");
    const { code, out } = await run(dir, ["init", "--dry-run"]);
    expect(code).toBe(0);
    expect(out).toContain("Dry run: nothing written");
    expect(out).toContain("would write   lib/feedback-board.ts");
    expect(out).toContain("would append  .env.example");
    expect(existsSync(join(dir, "lib"))).toBe(false);
    expect(existsSync(join(dir, "instrumentation.ts"))).toBe(false);
    expect(read(dir, ".env.example")).toBe(before);
  });

  it("--json lists files, steps and the page to add", async () => {
    const dir = project("next-postgres");
    const { code, json } = await run(dir, ["--json", "init"]);
    expect(code).toBe(0);
    expect(json()).toMatchObject({
      written: true,
      db: "postgres",
      files: [
        { path: "src/lib/feedback-board.ts", action: "create" },
        { path: `src/${ROUTE}`, action: "create" },
        { path: "src/components/feedback-board.tsx", action: "create" },
        { path: "src/instrumentation.ts", action: "create" },
        { path: ".env.example", action: "create" },
      ],
      getUser: "stub",
      component: { path: "src/components/feedback-board.tsx", content: componentFile() },
      page: { path: "src/app/feedback/page.tsx", content: expect.stringContaining('import { FeedbackBoard } from "../../components/feedback-board";') },
    });
    expect(json().steps.length).toBeGreaterThanOrEqual(3);
    // The last step is the setup check.
    expect(json().steps.at(-1)).toMatch(/^Run npx feedback-board doctor/);
  });

  it("a project without Next.js gets manual steps and no files", async () => {
    const dir = project("no-next");
    const { code, out } = await run(dir, ["init"]);
    expect(code).toBe(0);
    expect(out).toContain("init sets up Next.js App Router apps");
    expect(out).toContain("board.handler");
    expect(out).toContain("No files written.");
    expect(existsSync(join(dir, "lib"))).toBe(false);
    expect(existsSync(join(dir, ".env.example"))).toBe(false);
  });

  it("Next.js without a Postgres client is told what to install", async () => {
    const dir = project("next-no-db");
    const { code, json } = await run(dir, ["init", "--json"]);
    expect(code).toBe(0);
    expect(json()).toMatchObject({ written: false, manual: expect.arrayContaining([expect.stringContaining("npm install pg")]) });
  });

  it("outside a project it is a usage error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fb-init-"));
    dirs.push(dir);
    const { code, err } = await run(dir, ["init"]);
    expect(code).toBe(1);
    expect(err).toContain("no package.json");
  });

  it("refuses positional arguments", async () => {
    const dir = project("next-pg");
    expect((await run(dir, ["init", "app"])).code).toBe(1);
  });
});

describe("feedback-board migrate", () => {
  const configFor = (dir: string, file: string, text: string) => {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), text);
  };

  it("runs migrate() through the host's board config, then has nothing to do", async () => {
    const dir = project("next-pg");
    (globalThis as Record<string, unknown>).__feedbackBoardMigrateTest = make();
    configFor(dir, "lib/feedback-board.ts", "export const board = (globalThis as any).__feedbackBoardMigrateTest;\n");
    const first = await run(dir, ["migrate"]);
    expect(first).toMatchObject({ code: 0, out: `Migrated the board's schema from version 0 to ${SCHEMA_VERSION}.\n` });
    const rows = await sql(`SELECT max(version)::int AS v FROM ${S}.migrations`, []);
    expect(rows[0]!.v).toBe(SCHEMA_VERSION);
    const second = await run(dir, ["migrate", "--json"]);
    expect(second.json()).toEqual({ from: SCHEMA_VERSION, to: SCHEMA_VERSION });
  });

  it("finds src/lib, takes --config, and reads .env.local and .env without overriding set variables", async () => {
    const dir = project("next-postgres");
    (globalThis as Record<string, unknown>).__feedbackBoardMigrateTest = make();
    configFor(dir, "src/lib/feedback-board.ts", "export const board = (globalThis as any).__feedbackBoardMigrateTest;\n");
    writeFileSync(join(dir, ".env.local"), "FB_A=local\n");
    writeFileSync(join(dir, ".env"), "FB_A=env\nFB_B=env\nFB_C=env\n");
    const env: Record<string, string | undefined> = { FB_C: "set" };
    expect((await run(dir, ["migrate"], env)).code).toBe(0);
    expect(env).toMatchObject({ FB_A: "local", FB_B: "env", FB_C: "set" });

    configFor(dir, "config/board.mjs", "export default globalThis.__feedbackBoardMigrateTest;\n");
    expect((await run(dir, ["migrate", "--config", "config/board.mjs"])).out).toContain("nothing to do");
  });

  it("explains a missing config or a file without a board", async () => {
    const dir = project("next-pg");
    const none = await run(dir, ["migrate"]);
    expect(none.code).toBe(1);
    expect(none.err).toContain("No board config found");
    expect((await run(dir, ["migrate", "--config", "nope.ts"])).err).toContain("No such config file: nope.ts");
    configFor(dir, "lib/feedback-board.ts", "export const other = 1;\n");
    const wrong = await run(dir, ["migrate"]);
    expect(wrong.code).toBe(1);
    expect(wrong.err).toContain("must export the board");
  });

  it("loads a generated config whose getUser follows a recipe with a path alias", async () => {
    const dir = project("next-pg");
    // Without Clerk, so init writes the stub with the recipes.
    writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { next: "15.5.0", pg: "8.0.0" } }));
    await run(dir, ["init"]);
    const generated = read(dir, "lib/feedback-board.ts");
    // The Auth.js recipe from the comment, filled in as its lines say.
    const recipe = /\/\/ +Auth\.js \/ NextAuth v5: +(.*)\n\s*\/\/ +(.*)\n\s*\/\/ +(.*)\n/.exec(generated)!.slice(1).join("\n    ");
    expect(recipe).toContain('await import("@/auth")');
    expect(generated).not.toMatch(/^import .*@\//m);
    // The board from the test database stands in for createBoard; the recipe stays as written.
    (globalThis as Record<string, unknown>).__feedbackBoardMigrateTest = make();
    configFor(dir, "lib/feedback-board.ts", `export const board = { ...(globalThis as any).__feedbackBoardMigrateTest, getUser: async () => {\n    ${recipe}\n  } };\n`);
    const { code, out } = await run(dir, ["migrate"]);
    expect(code).toBe(0);
    expect(out).toContain("version");
  });

  it("a config with a top-level path alias import gets the fix in its error", async () => {
    const dir = project("next-pg");
    configFor(dir, "lib/feedback-board.ts", 'import { auth } from "@/auth";\nexport const board = { auth };\n');
    const { code, err } = await run(dir, ["migrate"]);
    expect(code).toBe(1);
    expect(err).toContain('imports "@/auth", a path alias');
    expect(err).toContain('await import("@/auth")');
  });

  it("drops Node's MODULE_TYPELESS_PACKAGE_JSON warning while loading the config, and only that", async () => {
    const dir = project("next-pg");
    (globalThis as Record<string, unknown>).__feedbackBoardMigrateTest = make();
    configFor(dir, "lib/feedback-board.ts", [
      'process.emitWarning("typeless", { code: "MODULE_TYPELESS_PACKAGE_JSON" });',
      'process.emitWarning("typeless", "Warning", "MODULE_TYPELESS_PACKAGE_JSON");',
      'process.emitWarning("other", { code: "FB_OTHER" });',
      "export const board = (globalThis as any).__feedbackBoardMigrateTest;",
    ].join("\n"));
    const original = process.emitWarning;
    const seen: unknown[] = [];
    const spy = ((warning: unknown) => void seen.push(warning)) as typeof process.emitWarning;
    process.emitWarning = spy;
    try {
      expect((await run(dir, ["migrate"])).code).toBe(0);
      expect(seen).toEqual(["other"]);
      // Restored after the config is loaded.
      expect(process.emitWarning).toBe(spy);
    } finally {
      process.emitWarning = original;
    }
  });

  it("a database error exits 5", async () => {
    const dir = project("next-pg");
    (globalThis as Record<string, unknown>).__feedbackBoardMigrateTest = { api: { migrate: () => Promise.reject(new Error("connect ECONNREFUSED")) } };
    configFor(dir, "lib/feedback-board.ts", "export const board = (globalThis as any).__feedbackBoardMigrateTest;\n");
    const { code, err } = await run(dir, ["migrate"]);
    expect(code).toBe(5);
    expect(err).toContain("ECONNREFUSED");
  });
});

it("the README quickstart shows the component init writes", () => {
  const readme = readFileSync(join(import.meta.dirname, "..", "README.md"), "utf8");
  const block = /## Quickstart[\s\S]*?\n( *)```tsx\n([\s\S]*?)\n\1```/.exec(readme);
  expect(block).not.toBeNull();
  const indent = new RegExp(`^${block![1]}`, "gm");
  expect(`${block![2]!.replace(indent, "")}\n`).toBe(componentFile());
});

const put = (dir: string, path: string, text: string) => {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
};
const deps = (dir: string, dependencies: Record<string, string>) =>
  writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { next: "^16.0.0", react: "^19.0.0", ...dependencies } }));
const GENERATOR = 'generator client {\n  provider = "prisma-client"\n  output   = "../generated/prisma"\n}\n';
const DATASOURCE = 'datasource db {\n  provider = "postgresql"\n  url      = env("MAIN_DB_URL")\n}\n';

describe("init finds the Prisma schema", () => {
  it("at the path prisma.config.ts names; migrations next to it, the client output relative to it", async () => {
    const dir = project("next-prisma7");
    rmSync(join(dir, "prisma"), { recursive: true });
    put(dir, "db/prisma/schema.prisma", GENERATOR + DATASOURCE);
    put(dir, "prisma.config.ts", 'import { defineConfig } from "prisma/config";\n// schema: "nope.prisma"\nexport default defineConfig({ schema: "db/prisma/schema.prisma" });\n');
    const { code, out } = await run(dir, ["init"]);
    expect(code).toBe(0);
    expect(existsSync(join(dir, "db/prisma/migrations/20261202101112_feedback_board/migration.sql"))).toBe(true);
    expect(existsSync(join(dir, "prisma"))).toBe(false);
    expect(read(dir, "lib/feedback-board.ts")).toContain('import { PrismaClient } from "../db/generated/prisma/client";');
    expect(out).toContain("Set MAIN_DB_URL");
  });

  it("at package.json \"prisma.schema\", and migrations.path from prisma.config.ts", async () => {
    const dir = project("next-prisma6");
    rmSync(join(dir, "prisma"), { recursive: true });
    put(dir, "database/main.prisma", 'generator client {\n  provider = "prisma-client-js"\n}\n' + DATASOURCE);
    const pkg = JSON.parse(read(dir, "package.json"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ ...pkg, prisma: { schema: "database/main.prisma" } }));
    expect((await run(dir, ["init"])).code).toBe(0);
    expect(existsSync(join(dir, "database/migrations/20261202101112_feedback_board/migration.sql"))).toBe(true);

    const other = project("next-prisma7");
    put(other, "prisma.config.ts", 'export default { schema: "prisma/schema.prisma", migrations: { path: "sql/migrations" } };\n');
    expect((await run(other, ["init"])).code).toBe(0);
    expect(existsSync(join(other, "sql/migrations/20261202101112_feedback_board/migration.sql"))).toBe(true);
  });

  it("in a schema folder: generator and datasource in different files", async () => {
    const dir = project("next-prisma7");
    rmSync(join(dir, "prisma"), { recursive: true });
    rmSync(join(dir, "prisma.config.ts"));
    put(dir, "prisma/schema/a-generator.prisma", GENERATOR.replace("../generated", "../../generated"));
    put(dir, "prisma/schema/models/user.prisma", "model User {\n  id String @id\n}\n");
    put(dir, "prisma/schema/z-db.prisma", DATASOURCE);
    const { code, out } = await run(dir, ["init"]);
    expect(code).toBe(0);
    expect(read(dir, "lib/feedback-board.ts")).toContain('import { PrismaClient } from "../generated/prisma/client";');
    expect(existsSync(join(dir, "prisma/schema/migrations/20261202101112_feedback_board/migration.sql"))).toBe(true);
    expect(out).toContain("Set MAIN_DB_URL");
  });

  it("Prisma without a schema never falls back to pg: manual steps naming the reason, no files", async () => {
    const dir = project("next-pg");
    deps(dir, { pg: "^8.0.0", "@prisma/client": "^7.0.0" });
    const { code, json } = await run(dir, ["init", "--json"]);
    expect(code).toBe(0);
    expect(json()).toMatchObject({ written: false, manual: expect.arrayContaining([expect.stringContaining("found Prisma in package.json but no schema")]) });
    expect(json().manual[0]).toContain("rather than use another Postgres client");
    expect(existsSync(join(dir, "lib"))).toBe(false);
    expect(existsSync(join(dir, "instrumentation.ts"))).toBe(false);
  });

  it("a schema path from path.join() or resolve() of plain strings", async () => {
    const dir = project("next-prisma7");
    put(dir, "prisma.config.ts", 'import path from "node:path";\nexport default { schema: path.join("prisma", "schema.prisma"), migrations: { path: resolve("db", "migrations") } };\n');
    expect((await run(dir, ["init"])).code).toBe(0);
    expect(read(dir, "lib/feedback-board.ts")).toContain('import { PrismaClient } from "../generated/prisma/client";');
    expect(existsSync(join(dir, "db/migrations/20261202101112_feedback_board/migration.sql"))).toBe(true);
  });

  it("a schema path that is computed otherwise, or that does not exist, gets manual steps", async () => {
    const dir = project("next-prisma7");
    put(dir, "prisma.config.ts", 'import path from "node:path";\nexport default { schema: path.join(__dirname, "prisma", "schema.prisma") };\n');
    const computed = await run(dir, ["init"]);
    expect(computed.out).toContain("prisma.config.ts sets schema to something other than a plain string or path.join() of plain strings");
    expect(computed.out).toContain("No files written.");

    put(dir, "prisma.config.ts", 'export default { schema: "db/missing.prisma" };\n');
    expect((await run(dir, ["init"])).out).toContain("prisma.config.ts names its schema db/missing.prisma, which does not exist");
    expect(existsSync(join(dir, "lib"))).toBe(false);
  });

  it("package.json \"prisma.schema\" counts only without a Prisma config file, as in Prisma", async () => {
    const dir = project("next-prisma6");
    put(dir, "db/x.prisma", 'generator client {\n  provider = "prisma-client-js"\n}\n' + DATASOURCE);
    const pkg = JSON.parse(read(dir, "package.json"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ ...pkg, prisma: { schema: "db/x.prisma" } }));
    put(dir, "prisma.config.ts", 'export default { migrations: { path: "prisma/migrations" } };\n');
    const { out } = await run(dir, ["init"]);
    expect(out).toContain("Set POSTGRES_PRISMA_URL");
    expect(existsSync(join(dir, "prisma/migrations/20261202101112_feedback_board/migration.sql"))).toBe(true);
  });

  it("names the app's one existing PrismaClient in the config comment, and only when there is one", async () => {
    const dir = project("next-prisma7");
    put(dir, "lib/db.ts", 'import { PrismaClient } from "../generated/prisma/client";\nexport const db = new PrismaClient();\n');
    await run(dir, ["init"]);
    expect(read(dir, "lib/feedback-board.ts")).toContain("Your app already has a PrismaClient in lib/db.ts: you can use it here instead of a second connection pool");
    expect(read(dir, "lib/feedback-board.ts")).toContain("const prisma = (cache.feedbackBoardPrisma ??= new PrismaClient(");

    const two = project("next-prisma7");
    put(two, "lib/db.ts", "export const db = new PrismaClient();\n");
    put(two, "src/server/db.ts", "export const db = new PrismaClient();\n");
    await run(two, ["init"]);
    expect(read(two, "lib/feedback-board.ts")).toContain("If your app already has a PrismaClient, use it here instead.");

    // A client the file builds but does not export is no client to use.
    const hidden = project("next-prisma7");
    put(hidden, "lib/db.ts", "function make() { return new PrismaClient(); }\nexport type X = 1;\nexport type { Y } from './y';\n");
    await run(hidden, ["init"]);
    expect(read(hidden, "lib/feedback-board.ts")).toContain("If your app already has a PrismaClient, use it here instead.");
  });
});

describe("init and existing routes under /api/feedback", () => {
  for (const folder of ["[id]", "[...slug]", "[[...path]]"]) {
    it(`${folder} next to [...path] stops init: Next.js refuses different slug names`, async () => {
      const dir = project("next-pg");
      put(dir, `app/api/feedback/${folder}/route.ts`, "export {};\n");
      const before = read(dir, ".env.example");
      const { code, err } = await run(dir, ["init"]);
      expect(code).toBe(3);
      expect(err).toContain("init wrote nothing");
      expect(err).toContain(`app/api/feedback/${folder}`);
      expect(err).toContain("Next.js refuses different slug names at the same level");
      expect(existsSync(join(dir, "lib"))).toBe(false);
      expect(existsSync(join(dir, ROUTE))).toBe(false);
      expect(read(dir, ".env.example")).toBe(before);
      expect((await run(dir, ["init", "--json"])).json()).toMatchObject({ error: { code: "route_conflict" }, conflicts: [`app/api/feedback/${folder}`] });
    });
  }

  it("an existing [...path] folder without a route and an app/api/feedback/route.ts are fine; the route gets a note", async () => {
    const dir = project("next-pg");
    put(dir, "app/api/feedback/route.ts", "export const GET = () => new Response();\n");
    mkdirSync(join(dir, "app/api/feedback/[...path]"));
    const { code, out } = await run(dir, ["init"]);
    expect(code).toBe(0);
    expect(out).toContain("note      app/api/feedback/route.ts stays: it keeps serving /api/feedback itself");
    expect(existsSync(join(dir, ROUTE))).toBe(true);
    expect((await run(project("next-pg"), ["init", "--json"])).json().notes).toEqual([]);
  });

  it("a static folder named like a board route gets a note, other folders none", async () => {
    const dir = project("next-pg");
    put(dir, "app/api/feedback/updates/route.ts", "export const GET = () => new Response();\n");
    put(dir, "app/api/feedback/health/route.ts", "export const GET = () => new Response();\n");
    const { code, json } = await run(dir, ["init", "--json", "--dry-run"]);
    expect(code).toBe(0);
    expect(json().notes).toEqual([
      "app/api/feedback/updates stays, but Next.js serves it before [...path]: it can hide the board's routes under /api/feedback/updates.",
    ]);
  });

  it("knows the first segment of every board route", () => {
    expect([...new Set(routes.map((r) => r.path.split("/")[1]))].sort()).toEqual(BOARD_SEGMENTS);
  });
});

describe("init writes getUser when exactly one auth setup is found", () => {
  const config = (dir: string, path = "lib/feedback-board.ts") => read(dir, path);
  const NEXT_AUTH = 'import NextAuth from "next-auth";\nexport const { handlers, auth, signIn, signOut } = NextAuth({ providers: [] });\n';

  it("Clerk: the recipe, no stub", async () => {
    const dir = project("next-pg");
    const { out } = await run(dir, ["init"]);
    const text = config(dir);
    expect(text).toContain('const { auth } = await import("@clerk/nextjs/server");');
    expect(text).toContain("return userId ? { id: userId, ...(orgId ? { space: orgId } : {}) } : null;");
    expect(text).not.toContain(GET_USER_STUB);
    expect(text).not.toContain("TODO(feedback-board): return the signed-in user");
    // isOperator stays as it was.
    expect(text).toContain("isOperator: () => false,");
    expect(out).toContain("uses Clerk: check that it returns your users' ids");
    expect((await run(project("next-pg"), ["init", "--json"])).json().getUser).toBe("written");
  });

  it("doctor's getUser check fails exactly when init wrote the stub", async () => {
    const getUserCheck = async (dir: string) => {
      const { json } = await run(dir, ["doctor", "--json"]);
      return (json().checks as { name: string; status: string }[]).find((c) => c.name === "getUser")?.status;
    };
    const written = project("next-pg");
    await run(written, ["init"]);
    expect(config(written)).not.toContain(GET_USER_STUB);
    expect(await getUserCheck(written)).toBe("ok");
    const stub = project("next-prisma7");
    await run(stub, ["init"]);
    expect(config(stub)).toContain(GET_USER_STUB);
    expect(await getUserCheck(stub)).toBe("fail");
  });

  it("Auth.js v5 (a beta): the one auth.ts, imported through the tsconfig alias inside getUser", async () => {
    const dir = project("next-postgres");
    deps(dir, { postgres: "^3.4.0", "next-auth": "5.0.0-beta.25" });
    put(dir, "src/auth.ts", NEXT_AUTH);
    put(dir, "tsconfig.json", '{\n  // Next.js defaults\n  "compilerOptions": {\n    "paths": { "@/*": ["./src/*"], },\n  },\n}\n');
    const { out } = await run(dir, ["init"]);
    const text = config(dir, "src/lib/feedback-board.ts");
    expect(text).toContain('    const { auth } = await import("@/auth");\n    const session = await auth();\n    return session?.user?.id ? { id: session.user.id } : null;');
    expect(text).toContain("set session.user.id in");
    expect(text).not.toContain(GET_USER_STUB);
    expect(text).not.toMatch(/^import .*auth/m);
    expect(out).toContain("uses Auth.js / NextAuth through src/auth.ts");
    expect(out).toContain("set session.user.id in your session callback");
  });

  it("Auth.js v5 in src/server/auth/index.ts with export { auth } and a ~ alias", async () => {
    const dir = project("next-pg");
    deps(dir, { pg: "^8.0.0", "next-auth": "^5.0.0" });
    put(dir, "src/server/auth/index.ts", 'import NextAuth from "next-auth";\nconst { auth: uncached, handlers } = NextAuth(config);\nconst auth = cache(uncached);\nexport { auth, handlers };\n');
    put(dir, "tsconfig.json", '{ "compilerOptions": { "paths": { "~/*": ["./src/*"] } } }');
    await run(dir, ["init"]);
    expect(config(dir)).toContain('await import("~/server/auth")');
  });

  it("reads exported names from nested destructuring, renames and export lists", () => {
    const names = (code: string) => [...exportedNames(code)].sort();
    expect(names("export const { handlers: { GET, POST }, auth } = NextAuth({});")).toEqual(["GET", "POST", "auth"]);
    expect(names("export const { auth: authFn, ...rest } = NextAuth({});")).toEqual(["authFn", "rest"]);
    expect(names("const a = 1; export { a as auth, b };")).toEqual(["auth", "b"]);
  });

  it("Auth.js v5 without an alias that maps to the file: a relative import", async () => {
    const dir = project("next-pg");
    deps(dir, { pg: "^8.0.0", "next-auth": "^5.0.0" });
    put(dir, "auth.ts", NEXT_AUTH);
    put(dir, "tsconfig.json", '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }');
    await run(dir, ["init"]);
    expect(config(dir)).toContain('await import("../auth")');
  });

  it("Auth.js v5 with two auth files, or none, or one that only mentions NextAuth in a comment: the stub and why", async () => {
    const two = project("next-pg");
    deps(two, { pg: "^8.0.0", "next-auth": "^5.0.0" });
    put(two, "auth.ts", NEXT_AUTH);
    put(two, "src/auth.ts", NEXT_AUTH);
    const { out } = await run(two, ["init"]);
    expect(config(two)).toContain(GET_USER_STUB);
    expect(out).toContain("several files export auth from NextAuth(): auth.ts, src/auth.ts");

    const commented = project("next-pg");
    deps(commented, { pg: "^8.0.0", "next-auth": "^5.0.0" });
    put(commented, "auth.ts", '// export const { auth } = NextAuth({})\nexport const auth = () => null;\n');
    await run(commented, ["init"]);
    expect(config(commented)).toContain(GET_USER_STUB);
  });

  it("NextAuth v4: the stub, with the getServerSession(authOptions) recipe in the comment", async () => {
    const dir = project("next-pg");
    deps(dir, { pg: "^8.0.0", "next-auth": "^4.24.0" });
    put(dir, "auth.ts", NEXT_AUTH);
    const { out } = await run(dir, ["init"]);
    const text = config(dir);
    expect(text).toContain(GET_USER_STUB);
    expect(text).toContain("getServerSession(authOptions)");
    expect(text).toContain("//   NextAuth v4:");
    expect(out).toContain("you use NextAuth v4");
  });

  it("NextAuth v4 next to another auth library: the stub with the v4 recipe, not the v5 one", async () => {
    const dir = project("next-pg");
    deps(dir, { pg: "^8.0.0", "next-auth": "^4.24.0", "@clerk/nextjs": "^6.0.0" });
    const { out } = await run(dir, ["init"]);
    const text = config(dir);
    expect(text).toContain(GET_USER_STUB);
    expect(text).toContain("getServerSession(authOptions)");
    expect(text).not.toContain("NextAuth v5:");
    expect(out).toContain("you use NextAuth v4 and Clerk");
  });

  it("Better Auth: the one file creating betterAuth() and exporting auth, written in", async () => {
    const dir = project("next-pg");
    deps(dir, { pg: "^8.0.0", "better-auth": "^1.3.0" });
    put(dir, "lib/auth.ts", 'import { betterAuth } from "better-auth";\nexport const auth = betterAuth({});\n');
    put(dir, "tsconfig.json", '{ "compilerOptions": { "paths": { "@/*": ["./*"] } } }');
    await run(dir, ["init"]);
    const text = config(dir);
    expect(text).toContain('const { auth } = await import("@/lib/auth");');
    expect(text).toContain("auth.api.getSession({ headers: request.headers })");
    expect(text).not.toContain(GET_USER_STUB);
  });

  it("a .js auth file, imported through the jsconfig.json alias", async () => {
    const dir = project("next-pg");
    deps(dir, { pg: "^8.0.0", "better-auth": "^1.3.0" });
    put(dir, "lib/auth.js", 'import { betterAuth } from "better-auth";\nexport const auth = betterAuth({});\n');
    put(dir, "jsconfig.json", '{ "compilerOptions": { "paths": { "@/*": ["./*"] } } }');
    await run(dir, ["init"]);
    expect(config(dir)).toContain('const { auth } = await import("@/lib/auth");');
    expect(config(dir)).not.toContain(GET_USER_STUB);
  });

  it("Better Auth without its file, or two auth libraries: the stub", async () => {
    const none = project("next-pg");
    deps(none, { pg: "^8.0.0", "better-auth": "^1.3.0" });
    const { out } = await run(none, ["init"]);
    expect(config(none)).toContain(GET_USER_STUB);
    expect(out).toContain("it found no file that creates betterAuth() and exports auth (auth.ts or auth.js in the root, src/, lib/, src/lib/, utils/, src/utils/, server/, src/server/, or src/server/auth/index.ts)");

    const both = project("next-pg");
    deps(both, { pg: "^8.0.0", "@clerk/nextjs": "^6.0.0", "better-auth": "^1.3.0" });
    put(both, "lib/auth.ts", 'export const auth = betterAuth({});\n');
    const second = await run(both, ["init"]);
    expect(config(both)).toContain(GET_USER_STUB);
    expect(second.out).toContain("init writes getUser only when the app has one auth library");
  });

  it("no auth library: the stub with all recipes", async () => {
    const dir = project("next-postgres");
    await run(dir, ["init"]);
    const text = config(dir, "src/lib/feedback-board.ts");
    expect(text).toContain(GET_USER_STUB);
    for (const name of ["Auth.js / NextAuth v5", "Clerk", "Better Auth"]) expect(text).toContain(name);
  });
});

describe("init writes the FeedbackBoard component and suggests a page", () => {
  it("under the one top-level dynamic segment with a layout", async () => {
    const dir = project("next-pg");
    put(dir, "app/[locale]/layout.tsx", "export default function L({ children }) { return children; }\n");
    put(dir, "app/[id]/page.tsx", "export default function P() { return null; }\n");
    const { json } = await run(dir, ["init", "--json"]);
    expect(json().page).toEqual({
      path: "app/[locale]/feedback/page.tsx",
      content: expect.stringContaining('import { FeedbackBoard } from "../../../components/feedback-board";'),
    });
    expect(json().page.content).toContain("return <FeedbackBoard />;");
    expect(existsSync(join(dir, "app/[locale]/feedback"))).toBe(false);
  });

  it("app/feedback/page.tsx when two dynamic segments have layouts", async () => {
    const dir = project("next-pg");
    put(dir, "app/[locale]/layout.tsx", "export default function L({ children }) { return children; }\n");
    put(dir, "app/[team]/layout.tsx", "export default function L({ children }) { return children; }\n");
    expect((await run(dir, ["init", "--json"])).json().page.path).toBe("app/feedback/page.tsx");
  });

  it("an existing component file stops init", async () => {
    const dir = project("next-pg");
    put(dir, "components/feedback-board.tsx", "// mine\n");
    const { code, err } = await run(dir, ["init"]);
    expect(code).toBe(3);
    expect(err).toContain("components/feedback-board.tsx");
    expect(read(dir, "components/feedback-board.tsx")).toBe("// mine\n");
    expect(existsSync(join(dir, "lib"))).toBe(false);
  });
});
