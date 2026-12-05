/**
 * `feedback-board doctor` on fixture projects (test/fixtures/doctor, and the
 * init fixtures after init), copied to a temporary folder per test. The board
 * config of the board-app fixture exports the board a test puts on globalThis;
 * the routes check asks a local HTTP server.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { GET_USER_STUB } from "../src/cli/init.js";
import { main } from "../src/cli/main.js";
import { SCHEMA_VERSION } from "../src/index.js";
import { migrateTo } from "../src/migrations.js";
import { make, S, sql, transaction } from "./helpers.js";

const NOW = new Date("2026-12-02T10:11:12Z");
const LATER = new Date("2026-12-20T08:09:10Z");
const dirs: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
  delete (globalThis as Record<string, unknown>).__feedbackBoardDoctorTest;
});

function project(fixture: string): string {
  const dir = mkdtempSync(join(tmpdir(), "fb-doctor-"));
  dirs.push(dir);
  cpSync(join(import.meta.dirname, "fixtures", fixture), dir, { recursive: true });
  return dir;
}

/** The board-app fixture with `board` as its exported board. */
function withBoard(board: unknown): string {
  (globalThis as Record<string, unknown>).__feedbackBoardDoctorTest = board;
  return project("doctor/board-app");
}

async function run(cwd: string, argv: string[], env: Record<string, string | undefined> = {}, now = LATER) {
  let out = "";
  let err = "";
  const code = await main(argv, {
    env,
    cwd,
    now: () => now,
    fetch: globalThis.fetch,
    stdout: { write: (t: string) => (out += t) },
    stderr: { write: (t: string) => (err += t) },
  });
  return { code, out, err, json: () => JSON.parse(out) as { ok: boolean; checks: { name: string; status: string; message: string }[] } };
}

const check = (result: Awaited<ReturnType<typeof run>>, name: string) => result.json().checks.find((c) => c.name === name);

/** A local server; returns the base URL of the board's routes on it. */
async function serve(listener: RequestListener): Promise<string> {
  const server = createServer(listener);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/feedback`;
}

/** Serves board.handler under /api/feedback, as a Next.js catch-all route would. */
function boardServer(handler: (request: Request) => Promise<Response>): RequestListener {
  return (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (!url.pathname.startsWith("/api/feedback/")) {
      res.writeHead(404, { "content-type": "text/html" }).end("<html>Not found</html>");
      return;
    }
    const headers = new Headers(Object.entries(req.headers).flatMap(([k, v]) => (typeof v === "string" ? [[k, v] as [string, string]] : [])));
    void handler(new Request(`http://127.0.0.1${url.pathname.slice("/api/feedback".length)}${url.search}`, { headers })).then(async (response) => {
      res.writeHead(response.status, Object.fromEntries(response.headers)).end(Buffer.from(await response.arrayBuffer()));
    });
  };
}

describe("doctor: config and getUser", () => {
  it("no board config fails, exits 3, and the JSON says which check", async () => {
    const dir = project("init/next-pg");
    const result = await run(dir, ["doctor", "--json"]);
    expect(result.code).toBe(3);
    expect(result.json().ok).toBe(false);
    expect(check(result, "config")).toMatchObject({ status: "fail", message: expect.stringContaining("No board config found") });
    expect(check(result, "database")).toBeUndefined();
  });

  it("init's getUser stub fails; a config that does not load in plain Node is a warning that skips the database", async () => {
    // No auth library: init writes the stub (with Clerk, as in next-pg, it writes getUser in).
    const dir = project("init/next-postgres");
    expect((await run(dir, ["init"], {}, NOW)).code).toBe(0);
    // The fixture has no node_modules: "postgres" and "feedback-board" do not resolve, as a
    // Prisma 7 generated client or a path alias would not.
    const result = await run(dir, ["doctor", "--json"]);
    expect(result.code).toBe(3);
    expect(check(result, "config")).toMatchObject({ status: "ok", message: "Board config: src/lib/feedback-board.ts" });
    expect(check(result, "getUser")).toMatchObject({ status: "fail", message: expect.stringContaining("still the stub") });
    expect(check(result, "load")).toMatchObject({ status: "warn", message: expect.stringContaining("database checks are skipped") });
    expect(check(result, "database")).toBeUndefined();
  });

  it("a config that exports no board fails", async () => {
    const dir = withBoard(undefined);
    writeFileSync(join(dir, "lib", "feedback-board.ts"), "export const other = 1;\n");
    const result = await run(dir, ["doctor", "--json"]);
    expect(result.code).toBe(3);
    expect(check(result, "load")).toMatchObject({ status: "fail", message: expect.stringContaining("must export the board") });
  });

  it("a config that throws when it loads fails: the app throws the same way", async () => {
    const dir = withBoard(undefined);
    writeFileSync(join(dir, "lib", "feedback-board.ts"), [
      `import { createBoard, parseOperatorKeys } from ${JSON.stringify(join(import.meta.dirname, "..", "src", "index.ts"))};`,
      "export const board = createBoard({",
      "  sql: async () => [], transaction: async (fn) => fn(async () => []), getUser: () => null,",
      '  operatorKeys: parseOperatorKeys("garbage"),',
      "});",
      "",
    ].join("\n"));
    const result = await run(dir, ["doctor", "--json"]);
    expect(result.code).toBe(3);
    expect(check(result, "load")).toMatchObject({ status: "fail", message: expect.stringContaining("throws when it loads: feedback-board: operator key entry 1") });
    expect(check(result, "database")).toBeUndefined();
  });

  it("takes --config like migrate", async () => {
    const dir = withBoard(make());
    expect((await run(dir, ["doctor", "--config", "nope.ts"])).err).toContain("No such config file: nope.ts");
    const result = await run(dir, ["doctor", "--json", "--config", "lib/feedback-board.ts"]);
    expect(check(result, "config")).toMatchObject({ status: "ok" });
  });
});

describe("doctor: database", () => {
  it("a database at this release's version passes every check; human output lists them and hints at --url", async () => {
    const board = make();
    await board.api.migrate();
    const dir = withBoard(board);
    const result = await run(dir, ["doctor"]);
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/^ok {4}config {4}Board config: lib\/feedback-board\.ts$/m);
    expect(result.out).toMatch(/^ok {4}database {2}The database is reachable and at schema version \d+/m);
    expect(result.out).toContain("All checks passed.");
    expect(result.out).toContain("Add --url <base>");
  });

  it("reads .env.local and .env like migrate, before it imports the config; .env.local wins", async () => {
    const dir = withBoard(undefined);
    // The config reads the variable when it is imported, as createBoard({ sql: pool(process.env.DATABASE_URL) }) does.
    writeFileSync(join(dir, "lib", "feedback-board.ts"), [
      "const seen = process.env.FB_DOCTOR_ENV;",
      "export const board = { api: { schemaStatus: () => Promise.reject(new Error(`FB_DOCTOR_ENV=${seen}`)) } };",
      "",
    ].join("\n"));
    writeFileSync(join(dir, ".env"), "FB_DOCTOR_ENV=env\nFB_DOCTOR_ONLY_ENV=env\n");
    writeFileSync(join(dir, ".env.local"), "FB_DOCTOR_ENV=local\n");
    try {
      const result = await run(dir, ["doctor", "--json"], process.env);
      expect(check(result, "database")!.message).toContain("FB_DOCTOR_ENV=local");
      expect(process.env.FB_DOCTOR_ONLY_ENV).toBe("env");
    } finally {
      delete process.env.FB_DOCTOR_ENV;
      delete process.env.FB_DOCTOR_ONLY_ENV;
    }
  });

  it("no board tables, or an older schema, fails and names the fix", async () => {
    const empty = await run(withBoard(make()), ["doctor", "--json"]);
    expect(empty.code).toBe(3);
    expect(check(empty, "load")).toMatchObject({ status: "ok" });
    expect(check(empty, "database")).toMatchObject({ status: "fail", message: expect.stringContaining("no board tables yet") });
    expect(check(empty, "database")!.message).toContain("npx feedback-board migrate");

    await migrateTo(transaction, S, 1);
    const behind = await run(withBoard(make()), ["doctor", "--json"]);
    expect(check(behind, "database")).toMatchObject({
      status: "fail",
      message: expect.stringContaining(`at version 1, this release needs ${SCHEMA_VERSION}`),
    });
  });

  it("a newer schema is a warning, and warnings alone exit 0", async () => {
    const board = make();
    await board.api.migrate();
    await sql(`INSERT INTO ${S}.migrations (version, name) VALUES ($1, 'from a newer release')`, [SCHEMA_VERSION + 1]);
    const result = await run(withBoard(board), ["doctor", "--json"]);
    expect(result.code).toBe(0);
    expect(result.json().ok).toBe(true);
    expect(check(result, "database")).toMatchObject({ status: "warn", message: expect.stringContaining("newer than this release") });
  });

  it("an unreachable database fails with the driver's error", async () => {
    const board = { api: { schemaStatus: () => Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:5432")) } };
    const result = await run(withBoard(board), ["doctor", "--json"]);
    expect(result.code).toBe(3);
    expect(check(result, "database")).toMatchObject({ status: "fail", message: expect.stringContaining("ECONNREFUSED") });
  });

  it("an unreachable localhost names the reasons inside the driver's AggregateError", async () => {
    // net.connect to localhost tries ::1 and 127.0.0.1; its AggregateError has an empty message.
    const refused = Object.assign(
      new AggregateError([new Error("connect ECONNREFUSED ::1:5432"), new Error("connect ECONNREFUSED 127.0.0.1:5432")], ""),
      { code: "ECONNREFUSED" },
    );
    const result = await run(withBoard({ api: { schemaStatus: () => Promise.reject(refused) } }), ["doctor", "--json"]);
    expect(check(result, "database")).toMatchObject({
      status: "fail",
      message: expect.stringMatching(/: ECONNREFUSED \(connect ECONNREFUSED ::1:5432; connect ECONNREFUSED 127\.0\.0\.1:5432\)$/),
    });
  });

  it("a board without schemaStatus() is a warning that skips the database", async () => {
    const result = await run(withBoard({ api: { migrate: () => Promise.resolve({ from: 0, to: 0 }) } }), ["doctor", "--json"]);
    expect(result.code).toBe(0);
    expect(check(result, "load")).toMatchObject({ status: "warn", message: expect.stringContaining("no api.schemaStatus()") });
    expect(check(result, "database")).toBeUndefined();
  });
});

describe("doctor: Prisma migrations", () => {
  async function prismaApp(): Promise<string> {
    const dir = project("init/next-prisma7");
    expect((await run(dir, ["init"], {}, NOW)).code).toBe(0);
    return dir;
  }

  it("board migrations at this release's version are ok", async () => {
    const result = await run(await prismaApp(), ["doctor", "--json"]);
    expect(check(result, "migration")).toMatchObject({ status: "ok", message: expect.stringContaining(`version ${SCHEMA_VERSION}`) });
  });

  it("a missing board migration fails with the migration --check message", async () => {
    const dir = await prismaApp();
    const file = join(dir, "prisma/migrations/20261202101112_feedback_board/migration.sql");
    writeFileSync(file, `-- Written by \`feedback-board init\`: the feedback board's tables in their own schema,\n-- at board schema version 1.\nSELECT 1;\n`);
    const result = await run(dir, ["doctor", "--json"]);
    expect(result.code).toBe(3);
    expect(check(result, "migration")).toMatchObject({ status: "fail", message: expect.stringContaining("Run npx feedback-board migration") });
  });

  it("board migrations newer than this feedback-board are a warning", async () => {
    const dir = await prismaApp();
    const file = join(dir, "prisma/migrations/20261202101112_feedback_board/migration.sql");
    writeFileSync(file, `-- Written by \`feedback-board init\`: the feedback board's tables in their own schema,\n-- at board schema version ${SCHEMA_VERSION + 1}.\nSELECT 1;\n`);
    const config = join(dir, "lib/feedback-board.ts");
    writeFileSync(config, readFileSync(config, "utf8").replace(GET_USER_STUB, "return null;"));
    const result = await run(dir, ["doctor", "--json"]);
    expect(check(result, "migration")).toMatchObject({ status: "warn", message: expect.stringContaining("newer than this feedback-board") });
    expect(result.code).toBe(0);
  });

  // Layouts init sets up with Prisma besides prisma/schema.prisma: doctor finds the same schema and migrations folder.
  it.each([
    {
      layout: "a schema.prisma at the root, no Prisma config",
      fixture: "init/next-prisma7",
      dir: "migrations",
      reshape: (dir: string) => {
        rmSync(join(dir, "prisma.config.ts"));
        writeFileSync(join(dir, "schema.prisma"), readFileSync(join(dir, "prisma/schema.prisma"), "utf8").replace("../generated/prisma", "./generated/prisma"));
        rmSync(join(dir, "prisma"), { recursive: true });
      },
    },
    {
      layout: "prisma.config.mts naming db/schema.prisma",
      fixture: "init/next-prisma7",
      dir: "db/migrations",
      reshape: (dir: string) => {
        mkdirSync(join(dir, "db"));
        renameSync(join(dir, "prisma/schema.prisma"), join(dir, "db/schema.prisma"));
        writeFileSync(join(dir, "prisma.config.mts"), readFileSync(join(dir, "prisma.config.ts"), "utf8").replace("prisma/schema.prisma", "db/schema.prisma"));
        rmSync(join(dir, "prisma.config.ts"));
      },
    },
    {
      layout: "Prisma 6 with package.json \"prisma.schema\"",
      fixture: "init/next-prisma6",
      dir: "db/migrations",
      reshape: (dir: string) => {
        mkdirSync(join(dir, "db"));
        renameSync(join(dir, "prisma/schema.prisma"), join(dir, "db/schema.prisma"));
        const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<string, unknown>;
        writeFileSync(join(dir, "package.json"), JSON.stringify({ ...pkg, prisma: { schema: "db/schema.prisma" } }));
      },
    },
  ])("$layout: the migration check looks where init wrote ($dir)", async ({ fixture, dir: migrations, reshape }) => {
    const dir = project(fixture);
    reshape(dir);
    const init = await run(dir, ["init", "--json"], {}, NOW);
    expect(init.code).toBe(0);
    expect(JSON.parse(init.out)).toMatchObject({ db: "prisma" });
    const result = await run(dir, ["doctor", "--json"]);
    expect(check(result, "migration")).toMatchObject({ status: "ok", message: expect.stringContaining(`The board migrations in ${migrations} cover`) });
  });

  it("a Prisma config init cannot read still makes a Prisma app", async () => {
    const dir = project("init/next-prisma7");
    writeFileSync(join(dir, "prisma.config.ts"), `import { defineConfig } from "prisma/config";\nexport default defineConfig({ schema: process.env.SCHEMA });\n`);
    const result = await run(dir, ["doctor", "--json"]);
    expect(check(result, "migration")).toMatchObject({ status: "warn" });
  });

  it("a Prisma dependency without a Prisma schema is not a Prisma app (init set the board up with pg)", async () => {
    const dir = withBoard(make());
    writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { next: "15.5.0", pg: "^8.0.0", prisma: "^7.0.0" } }));
    const result = await run(dir, ["doctor", "--json"]);
    expect(check(result, "migration")).toBeUndefined();
    expect(check(result, "database")!.message).toContain("npx feedback-board migrate");
  });

  it("no board migration in Prisma's folder is a warning (the board may migrate itself)", async () => {
    const dir = project("init/next-prisma7");
    const result = await run(dir, ["doctor", "--json"]);
    expect(check(result, "migration")).toMatchObject({ status: "warn", message: expect.stringContaining("migrates itself") });
  });

  it("apps without Prisma get no migration check", async () => {
    const result = await run(withBoard(make()), ["doctor", "--json"]);
    expect(check(result, "migration")).toBeUndefined();
  });
});

describe("doctor --url: the mounted routes", () => {
  async function routes(listener: RequestListener, viaEnv = false) {
    const board = make();
    await board.api.migrate();
    const dir = withBoard(board);
    const base = await serve(listener);
    const result = viaEnv
      ? await run(dir, ["doctor", "--json"], { FEEDBACK_BOARD_URL: base })
      : await run(dir, ["doctor", "--json", "--url", base]);
    return { result, routes: check(result, "routes")!, base };
  }

  it("the board's own 401 is ok (also with FEEDBACK_BOARD_URL)", async () => {
    const board = make();
    const { result, routes: r } = await routes(boardServer(board.handler), true);
    expect(r).toMatchObject({ status: "ok", message: expect.stringContaining("answers 401 unauthorized") });
    expect(result.code).toBe(0);
  });

  it("404: the routes are not mounted there", async () => {
    const { result, routes: r } = await routes((_req, res) => void res.writeHead(404, { "content-type": "text/html" }).end("<html>404</html>"));
    expect(r).toMatchObject({ status: "fail", message: expect.stringContaining("not mounted at") });
    expect(result.code).toBe(3);
  });

  it("a login redirect: names where it goes", async () => {
    const { routes: r } = await routes((_req, res) => void res.writeHead(307, { location: "/login?next=/api/feedback/cards" }).end());
    expect(r).toMatchObject({ status: "fail", message: expect.stringMatching(/307 redirecting to \/login.*login redirect or middleware/) });
  });

  it("HTML instead of JSON: a login page or middleware covers the route", async () => {
    const { routes: r } = await routes((_req, res) => void res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end("<html>Sign in</html>"));
    expect(r).toMatchObject({ status: "fail", message: expect.stringContaining("with HTML, not JSON") });
  });

  it("a 401 that is not the board's: middleware answers first", async () => {
    const { routes: r } = await routes((_req, res) => void res.writeHead(401, { "content-type": "application/json" }).end('{"message":"Unauthorized"}'));
    expect(r).toMatchObject({ status: "fail", message: expect.stringContaining("not with the board's error") });
  });

  it("200 without credentials: getUser returns a user for nobody", async () => {
    const board = make({ getUser: () => ({ id: "always" }) });
    const { routes: r } = await routes(boardServer(board.handler));
    expect(r).toMatchObject({ status: "fail", message: expect.stringContaining("getUser returns a user for a request without a session") });
  });

  it("another board error is shown with its code", async () => {
    const body = JSON.stringify({ error: { code: "internal", message: "database schema is at version 9" } });
    const { routes: r } = await routes((_req, res) => void res.writeHead(500, { "content-type": "application/json" }).end(body));
    expect(r).toMatchObject({ status: "fail", message: expect.stringMatching(/answered 500 internal: database schema is at version 9$/) });
  });

  it("nothing listening fails; a bad URL is a usage error", async () => {
    const dir = withBoard(make());
    const base = await serve(() => {});
    servers.pop()!.close();
    const result = await run(dir, ["doctor", "--json", "--url", base]);
    expect(check(result, "routes")).toMatchObject({ status: "fail", message: expect.stringContaining("Is the app running") });
    const bad = await run(dir, ["doctor", "--url", "http://example.com/api/feedback"]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("https");
  });
});

it("the README documents doctor's exit code with the others", async () => {
  const readme = readFileSync(join(import.meta.dirname, "..", "README.md"), "utf8");
  expect(readme).toMatch(/Exit codes:[^\n]*doctor/);
});
