/**
 * `feedback-board init` and `feedback-board migrate` (FB-0013): offline setup
 * commands that read and write the host project, never a running board.
 *
 * init detects a Next.js App Router app and its Postgres client (Prisma, `pg`
 * or postgres.js) and writes the board config, the catch-all route, the schema
 * (a Prisma migration, or `instrumentation.ts` that runs `migrate()` on server
 * start) and `.env.example` placeholders. It never overwrites a file: any
 * existing target stops it before it writes anything.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseEnv } from "node:util";

import { schemaSql, SCHEMA_VERSION } from "../migrations.js";
import { UsageError } from "./keys.js";

export type DbClient = "prisma" | "pg" | "postgres";

export interface Project {
  /** "src/" when the app lives in src/app, else "". */
  base: string;
  nextMajor: number | null;
  db: DbClient;
  /** Env variable holding the database URL. */
  dbEnv: string;
  prisma?: { major: number; importFrom: string; adapterInstalled: boolean };
  /** Auth package found in package.json, to point at its recipe. */
  auth: string | null;
}

export interface PlannedFile {
  path: string;
  action: "create" | "append";
  content: string;
}

export interface InitPlan {
  files: PlannedFile[];
  /** Files that exist already: init writes nothing while there are any. */
  conflicts: string[];
  /** Existing files that already do their job (e.g. an instrumentation.ts that migrates the board). */
  kept: string[];
  /** Lines the host adds by hand to an existing instrumentation file. */
  instrumentationLines?: string;
  steps: string[];
  page: { path: string; content: string };
}

export const ENV_KEYS = ["FEEDBACK_BOARD_KEYS", "FEEDBACK_BOARD_SYNC_SECRET"] as const;

const AUTH_PACKAGES: [pkg: string, label: string][] = [
  ["next-auth", "Auth.js / NextAuth"],
  ["@clerk/nextjs", "Clerk"],
  ["better-auth", "Better Auth"],
];

const posix = (path: string) => path.split(sep).join("/");
const isDir = (path: string) => existsSync(path) && statSync(path).isDirectory();

function readJson(path: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Major version of an installed package, else of its range in package.json. */
function majorOf(root: string, pkg: string, range: string | undefined): number | null {
  const installed = readJson(join(root, "node_modules", pkg, "package.json"))?.version;
  const text = typeof installed === "string" ? installed : range;
  const m = text ? /(\d+)\./.exec(text) ?? /(\d+)/.exec(text) : null;
  return m ? Number(m[1]) : null;
}

/** Where the Prisma client is imported from, seen from the board config file. */
function prismaImport(root: string, schema: string, configDir: string): string {
  const generator = /generator\s+\w+\s*\{([^}]*)\}/.exec(schema)?.[1] ?? "";
  const provider = /provider\s*=\s*"([^"]+)"/.exec(generator)?.[1] ?? "prisma-client-js";
  const output = /output\s*=\s*"([^"]+)"/.exec(generator)?.[1];
  if (!output) return "@prisma/client";
  // `output` is relative to the schema file; the new generator emits a client.ts entry.
  const target = resolve(root, "prisma", output, provider === "prisma-client" ? "client" : "");
  const rel = posix(relative(resolve(root, configDir), target));
  return rel.startsWith(".") ? rel : `./${rel}`;
}

/** The project as init sees it, or the reason it cannot set it up (printed as manual steps). */
export function detect(root: string): { project: Project } | { manual: string } {
  const pkg = readJson(join(root, "package.json"));
  if (!pkg) throw new UsageError("Run init in your app's folder: there is no package.json here");
  const deps: Record<string, string> = {
    ...(pkg.dependencies as Record<string, string> | undefined),
    ...(pkg.devDependencies as Record<string, string> | undefined),
  };
  const appDir = isDir(join(root, "app")) ? "app" : isDir(join(root, "src", "app")) ? "src/app" : null;
  if (!deps.next || !appDir) {
    return { manual: "init sets up Next.js App Router apps (a `next` dependency and an app/ or src/app/ folder)." };
  }
  const base = appDir === "src/app" ? "src/" : "";
  const nextMajor = majorOf(root, "next", deps.next);
  const auth = AUTH_PACKAGES.find(([name]) => deps[name])?.[1] ?? null;

  const schemaPath = join(root, "prisma", "schema.prisma");
  if ((deps["@prisma/client"] || deps.prisma) && existsSync(schemaPath)) {
    const schema = readFileSync(schemaPath, "utf8");
    const config = existsSync(join(root, "prisma.config.ts")) ? readFileSync(join(root, "prisma.config.ts"), "utf8") : "";
    const datasource = /datasource\s+\w+\s*\{([^}]*)\}/.exec(schema)?.[1] ?? "";
    const dbEnv = /env\(\s*["']([A-Za-z0-9_]+)["']\s*\)/.exec(datasource)?.[1]
      ?? /env\(\s*["']([A-Za-z0-9_]+)["']\s*\)/.exec(config)?.[1]
      ?? "DATABASE_URL";
    const major = majorOf(root, "@prisma/client", deps["@prisma/client"] ?? deps.prisma) ?? 7;
    const importFrom = prismaImport(root, schema, `${base}lib`);
    return {
      project: {
        base, nextMajor, db: "prisma", dbEnv, auth,
        prisma: { major, importFrom, adapterInstalled: Boolean(deps["@prisma/adapter-pg"]) },
      },
    };
  }
  if (deps.pg) return { project: { base, nextMajor, db: "pg", dbEnv: "DATABASE_URL", auth } };
  if (deps.postgres) return { project: { base, nextMajor, db: "postgres", dbEnv: "DATABASE_URL", auth } };
  return {
    manual: "init found no Postgres client: Prisma (with prisma/schema.prisma), `pg` or `postgres`. Install one, e.g. `npm install pg`, and run init again.",
  };
}

const HEADER = "// Written by `feedback-board init`. Docs: https://github.com/0xandi/feedback-board#readme";

function driverCode(project: Project): string {
  const url = `process.env.${project.dbEnv}`;
  switch (project.db) {
    case "pg":
      return `import pg from "pg";
import { createBoard, parseOperatorKeys, type Sql, type Transaction } from "feedback-board";

// One pool per server, also across hot reloads in development.
// If your app already has a pg Pool, use it here instead.
const cache = globalThis as typeof globalThis & { feedbackBoardPool?: pg.Pool };
const pool = (cache.feedbackBoardPool ??= new pg.Pool({ connectionString: ${url} }));

const sql: Sql = (text, params) => pool.query(text, params).then((r) => r.rows);

const transaction: Transaction = async (fn) => {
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
`;
    case "postgres":
      return `import postgres from "postgres";
import { createBoard, parseOperatorKeys, type Sql, type Transaction } from "feedback-board";

// One connection pool per server, also across hot reloads in development.
// If your app already has a postgres.js instance, use it here instead.
// onnotice: postgres.js would otherwise log every server NOTICE of migrate().
const cache = globalThis as typeof globalThis & { feedbackBoardDb?: postgres.Sql };
const db = (cache.feedbackBoardDb ??= postgres(${url} ?? "", { onnotice: () => {} }));

type Params = postgres.ParameterOrJSON<never>[];

const sql: Sql = (text, params) => db.unsafe(text, params as Params);

// begin() unwraps returned arrays, so the result travels in an object.
const transaction: Transaction = (fn) =>
  db.begin(async (tx) => ({ result: await fn((t, p) => tx.unsafe(t, p as Params)) })).then((r) => r.result);
`;
    case "prisma": {
      const prisma = project.prisma!;
      const create = prisma.major >= 7
        ? `new PrismaClient({ adapter: new PrismaPg({ connectionString: ${url} }) })`
        : "new PrismaClient()";
      return `${prisma.major >= 7 ? 'import { PrismaPg } from "@prisma/adapter-pg";\n' : ""}import { PrismaClient } from "${prisma.importFrom}";
import { createBoard, parseOperatorKeys, type Sql, type Transaction } from "feedback-board";

// One client per server, also across hot reloads in development.
// If your app already has a PrismaClient, use it here instead. The board needs no Prisma models.
const cache = globalThis as typeof globalThis & { feedbackBoardPrisma?: PrismaClient };
const prisma = (cache.feedbackBoardPrisma ??= ${create});

type Rows = Record<string, unknown>[];

const sql: Sql = (text, params) => prisma.$queryRawUnsafe<Rows>(text, ...params);

// An interactive transaction: its timeout (default 5 seconds) applies to each board transaction.
const transaction: Transaction = (fn) =>
  prisma.$transaction((tx) => fn((t, p) => tx.$queryRawUnsafe<Rows>(t, ...p)));
`;
    }
  }
}

/** The marker the stub's `return null` carries; the README and CI find the stub by it. */
export const GET_USER_STUB = "return null; // TODO(feedback-board): return the signed-in user";

export function configFile(project: Project): string {
  return `${HEADER}
${driverCode(project)}
export const board = createBoard({
  sql,
  transaction,
  // Who is asking: { id, space?, operator? } of the signed-in user, or null (the board then answers 401).
  // Recipes, inside this function. Import your auth module here with await import(),
  // not at the top of this file: \`npx feedback-board migrate\` loads this file in plain
  // Node.js, which resolves no path aliases such as "@/" and no Next.js-only modules.
  //   Auth.js / NextAuth v5:  const { auth } = await import("@/auth");
  //                           const session = await auth();
  //                           return session?.user?.id ? { id: session.user.id } : null;
  //   Clerk:                  const { auth } = await import("@clerk/nextjs/server");
  //                           const { userId, orgId } = await auth();
  //                           return userId ? { id: userId, ...(orgId ? { space: orgId } : {}) } : null;
  //   Better Auth:            const { auth } = await import("@/lib/auth");
  //                           const session = await auth.api.getSession({ headers: request.headers });
  //                           return session ? { id: session.user.id } : null;
  // \`space\` is optional: users only see cards of their own space (e.g. their organisation).
  // \`operator\` is optional: true makes the user an operator of their own space (see isOperator), e.g.
  //   Auth.js with a role of your own: return { id: session.user.id, operator: session.user.role === "admin" };
  getUser: async (request) => {
    void request;
    ${GET_USER_STUB}
  },
  // TODO(feedback-board): who may hide, publish and stage cards in the board UI, e.g. your admins.
  // Two ways, either one is enough: getUser returns operator: true when the session knows the role
  // (operator of the user's own space), or isOperator decides here, e.g. (user) => admins.has(user.id);
  // it gets the user with the space being read or changed. Keep false to triage only with the CLI.
  isOperator: () => false,
  // Hashed operator keys for the feedback-board CLI: npx feedback-board key create --name agent
  operatorKeys: parseOperatorKeys(process.env.FEEDBACK_BOARD_KEYS),
  // Enables POST /sync for a cron job; at least 16 characters when set.
  syncSecret: process.env.FEEDBACK_BOARD_SYNC_SECRET || undefined,
});
`;
}

function routeFile(configImport: string): string {
  return `${HEADER}
// The board's routes, under /api/feedback.
import { board } from "${configImport}";

export const GET = board.handler;
export const POST = board.handler;
export const PATCH = board.handler;
export const DELETE = board.handler;
`;
}

function instrumentationBody(configImport: string): string {
  return `  // Brings the board's tables up to date once per server start, never during \`next build\`.
  // Parallel starts are safe: migrate() takes an advisory lock.
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.NEXT_PHASE !== "phase-production-build") {
    const { board } = await import("${configImport}");
    // A failed migration is logged, not thrown, so the rest of your app still starts.
    await board.api.migrate().catch((error: unknown) => console.error("feedback-board: migrate() failed", error));
  }`;
}

function instrumentationFile(configImport: string): string {
  return `${HEADER}
export async function register() {
${instrumentationBody(configImport)}
}
`;
}

/** Whether an instrumentation file's code (comments aside) imports the board config and calls migrate(). */
export function migratesBoard(text: string): boolean {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'])\/\/.*$/gm, "$1");
  return /feedback-board["']/.test(code) && /\.migrate\(/.test(code);
}

function migrationFile(): string {
  return `-- Written by \`feedback-board init\`: the feedback board's tables in their own schema,
-- at board schema version ${SCHEMA_VERSION}. After updating feedback-board, add a new migration
-- with the output of schemaSql("feedback_board", ${SCHEMA_VERSION}) (the versions after this one).
${schemaSql().join(";\n\n")};
`;
}

const ENV_LINES: Record<(typeof ENV_KEYS)[number], string> = {
  FEEDBACK_BOARD_KEYS: `# feedback-board: hashed operator keys for the CLI (npx feedback-board key create --name agent),
# entries name:sha256:YYYY-MM-DD[:ro] separated by commas. Never the keys themselves.
FEEDBACK_BOARD_KEYS=
`,
  FEEDBACK_BOARD_SYNC_SECRET: `# feedback-board: optional, enables POST /sync for a cron job (at least 16 random characters).
FEEDBACK_BOARD_SYNC_SECRET=
`,
};

/** The placeholder lines for the keys .env.example lacks. */
function envLines(keys: readonly (typeof ENV_KEYS)[number][]): string {
  return `\n${keys.map((key) => ENV_LINES[key]).join("")}`;
}

export function pageFile(): string {
  return `"use client";
// The board's UI. Any page works; the element calls the routes under /api/feedback.
import "feedback-board/element";
import type { FeedbackBoardProps } from "feedback-board/element";

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "feedback-board": FeedbackBoardProps & React.HTMLAttributes<HTMLElement>;
    }
  }
}

export default function FeedbackPage() {
  return <feedback-board base-url="/api/feedback"></feedback-board>;
}
`;
}

const stamp = (now: Date) => now.toISOString().replace(/\D/g, "").slice(0, 14);

/** What init would write in `root` for `project`; touches nothing. */
export function plan(root: string, project: Project, now: Date): InitPlan {
  const { base } = project;
  const configPath = `${base}lib/feedback-board.ts`;
  const routePath = `${base}app/api/feedback/[...path]/route.ts`;
  const files: PlannedFile[] = [
    { path: configPath, action: "create", content: configFile(project) },
    { path: routePath, action: "create", content: routeFile("../../../../lib/feedback-board") },
  ];
  const conflicts: string[] = [];
  const kept: string[] = [];
  let instrumentationLines: string | undefined;

  if (project.db === "prisma") {
    const dir = join(root, "prisma", "migrations");
    const existing = isDir(dir) ? readdirSync(dir).find((name) => /_feedback_board$/.test(name)) : undefined;
    if (existing) conflicts.push(`prisma/migrations/${existing}`);
    else files.push({ path: `prisma/migrations/${stamp(now)}_feedback_board/migration.sql`, action: "create", content: migrationFile() });
  } else {
    const path = `${base}instrumentation.ts`;
    const found = [path, `${base}instrumentation.js`].find((p) => existsSync(join(root, p)));
    if (!found) {
      files.push({ path, action: "create", content: instrumentationFile("./lib/feedback-board") });
    } else if (migratesBoard(readFileSync(join(root, found), "utf8"))) {
      kept.push(found);
    } else {
      conflicts.push(found);
      instrumentationLines = `Add to register() in ${found}:\n\n${instrumentationBody("./lib/feedback-board")}\n`;
    }
  }

  for (const file of files) if (existsSync(join(root, file.path))) conflicts.push(file.path);

  const envPath = join(root, ".env.example");
  const envText = existsSync(envPath) ? readFileSync(envPath, "utf8") : null;
  const missing = ENV_KEYS.filter((key) => !new RegExp(`^${key}=`, "m").test(envText ?? ""));
  if (missing.length > 0) {
    files.push({ path: ".env.example", action: envText === null ? "create" : "append", content: envText === null ? envLines(missing).trimStart() : envLines(missing) });
  }

  const page = { path: `${base}app/feedback/page.tsx`, content: pageFile() };
  return { files, conflicts, kept, ...(instrumentationLines ? { instrumentationLines } : {}), steps: steps(project, configPath, page.path), page };
}

function steps(project: Project, configPath: string, pagePath: string): string[] {
  const out: string[] = [];
  const db = `Set ${project.dbEnv} to your Postgres URL (the config reads it).`;
  if (project.db === "prisma") {
    if (project.prisma!.major >= 7 && !project.prisma!.adapterInstalled) out.push("Install the Prisma Postgres adapter: npm install @prisma/adapter-pg");
    out.push(`${db} Create the board's tables: npx prisma migrate dev (production: npx prisma migrate deploy).`);
  } else {
    out.push(`${db} instrumentation.ts creates and updates the board's tables on every server start; to migrate in a deploy step instead, run npx feedback-board migrate.`);
    if (project.nextMajor !== null && project.nextMajor < 15) {
      out.push("Next.js 14 and older: enable instrumentation in next.config: experimental: { instrumentationHook: true }.");
    }
  }
  out.push(
    `Fill in getUser (and isOperator) in ${configPath}${project.auth ? `: you use ${project.auth}, its recipe is in the comment` : ""}.`,
    `Add the board to a page, e.g. ${pagePath}:\n\n${pageFile().replace(/^/gm, "    ").replace(/^ +$/gm, "")}`,
    "Run npm run dev and open that page.",
    "Run npx feedback-board doctor to check the setup (with --url http://localhost:3000/api/feedback while the app runs, the routes too).",
  );
  return out;
}

export interface InitResult {
  code: number;
  output: string;
}

/** Runs `feedback-board init`. Exit codes: 0 done or manual steps printed, 3 a target file exists. */
export function runInit(root: string, options: { dryRun: boolean; json: boolean; now: Date }): InitResult {
  const found = detect(root);
  if ("manual" in found) {
    const manual = manualSteps(found.manual);
    return { code: 0, output: options.json ? json({ written: false, manual }) : `${manual.join("\n")}\n\nNo files written.\n` };
  }
  const p = plan(root, found.project, options.now);
  const summary = { db: found.project.db, files: p.files.map(({ path, action }) => ({ path, action })), kept: p.kept };

  if (p.conflicts.length > 0) {
    const message = `These files exist already, so init wrote nothing:\n${p.conflicts.map((c) => `  ${c}`).join("\n")}\n`;
    const hint = p.instrumentationLines ? `\n${p.instrumentationLines}\nThen run init again.\n` : "\nMove or rename them and run init again, or set the board up by hand (README).\n";
    return {
      code: 3,
      output: options.json
        ? json({ error: { code: "conflict", message: message.trim() }, conflicts: p.conflicts, ...(p.instrumentationLines ? { instrumentationLines: p.instrumentationLines } : {}) })
        : message + hint,
    };
  }

  if (!options.dryRun) {
    for (const file of p.files) {
      const path = join(root, file.path);
      mkdirSync(dirname(path), { recursive: true });
      // flag wx: fails instead of overwriting a file created since the plan.
      if (file.action === "create") writeFileSync(path, file.content, { flag: "wx" });
      else appendFileSync(path, (readFileSync(path, "utf8").endsWith("\n") ? "" : "\n") + file.content);
    }
  }

  if (options.json) return { code: 0, output: json({ written: !options.dryRun, dryRun: options.dryRun, ...summary, steps: p.steps, page: p.page }) };
  const verb = options.dryRun ? { create: "would write ", append: "would append" } : { create: "wrote   ", append: "appended" };
  const lines = [
    options.dryRun ? "Dry run: nothing written. init would:" : `feedback-board is set up for Next.js with ${found.project.db === "postgres" ? "postgres.js" : found.project.db === "pg" ? "node-postgres" : "Prisma"}:`,
    ...p.files.map((f) => `  ${verb[f.action]}  ${f.path}`),
    ...p.kept.map((k) => `  kept      ${k} (already runs the board's migrate())`),
    "",
    "Next steps:",
    ...p.steps.map((s, i) => `${i + 1}. ${s}`),
  ];
  return { code: 0, output: `${lines.join("\n")}\n` };
}

function manualSteps(reason: string): string[] {
  return [
    reason,
    "",
    "To set the board up by hand (README, \"Server\"):",
    "1. npm install feedback-board and a Postgres client (pg, postgres or Prisma).",
    "2. Create the board with createBoard({ sql, transaction, getUser, isOperator }); the README has a tested sql/transaction recipe per client.",
    "3. Mount board.handler for GET, POST, PATCH and DELETE under /api/feedback/* in your framework.",
    "4. Create the tables: await board.api.migrate() on server start, or paste schemaSql() into your migration tool.",
    "5. Add <feedback-board base-url=\"/api/feedback\"> to a page (import \"feedback-board/element\").",
  ];
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

const CONFIG_CANDIDATES = ["lib/feedback-board.ts", "src/lib/feedback-board.ts", "lib/feedback-board.js", "src/lib/feedback-board.js", "lib/feedback-board.mjs", "src/lib/feedback-board.mjs"];

/** Loads .env.local and .env into `env`; variables that are already set win. */
export function loadEnvFiles(root: string, env: Record<string, string | undefined>): void {
  for (const name of [".env.local", ".env"]) {
    const path = join(root, name);
    if (!existsSync(path)) continue;
    for (const [key, value] of Object.entries(parseEnv(readFileSync(path, "utf8")))) {
      if (env[key] === undefined) env[key] = value;
    }
  }
}

interface MigratableBoard {
  api: { migrate(): Promise<{ from: number; to: number }> };
}

/** The board config: `config` when given (it must exist), else the first of CONFIG_CANDIDATES; undefined when none. */
export function findConfig(root: string, config?: string): string | undefined {
  if (config !== undefined) {
    if (!existsSync(resolve(root, config))) throw new UsageError(`No such config file: ${config}`);
    return config;
  }
  return CONFIG_CANDIDATES.find((c) => existsSync(join(root, c)));
}

/**
 * Imports the board config `file` in plain Node.js and returns its board (the
 * `board` or default export). Throws a UsageError with the fix for the usual
 * failures: an old Node.js, a top-level path alias, no board exported.
 */
export async function loadBoard(root: string, file: string): Promise<Record<string, unknown>> {
  let mod: Record<string, unknown>;
  // A create-next-app package.json has no "type": Node then warns on every load of
  // an ESM .ts config (MODULE_TYPELESS_PACKAGE_JSON), noise in deploy logs.
  const emitWarning = process.emitWarning;
  process.emitWarning = function (this: unknown, warning: string | Error, ...rest: unknown[]) {
    const code = typeof rest[0] === "object" && rest[0] !== null ? (rest[0] as { code?: unknown }).code : rest[1];
    if (code === "MODULE_TYPELESS_PACKAGE_JSON") return;
    return (emitWarning as (...args: unknown[]) => void).call(this, warning, ...rest);
  } as typeof process.emitWarning;
  try {
    mod = (await import(pathToFileURL(resolve(root, file)).href)) as Record<string, unknown>;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === "ERR_UNKNOWN_FILE_EXTENSION") {
      throw new UsageError(`This Node.js cannot load ${file}: use Node.js 22.18 or later (TypeScript support), or run node --experimental-strip-types node_modules/feedback-board/dist/cli.js migrate`);
    }
    const alias = /["']([@~]\/[^"']*)["']/.exec(String((error as { message?: unknown }).message))?.[1];
    if (alias) {
      throw new UsageError(`${file} imports "${alias}", a path alias plain Node.js cannot resolve. Import it inside getUser instead, as the recipes in the file do: const { auth } = await import("${alias}"); or pass --config <file> with a board config that uses no path aliases.`);
    }
    throw error;
  } finally {
    process.emitWarning = emitWarning;
  }
  const board = (mod.board ?? mod.default) as { api?: unknown } | undefined;
  if (typeof board?.api !== "object" || board.api === null) {
    throw new UsageError(`${file} must export the board: export const board = createBoard({ ... })`);
  }
  return board as Record<string, unknown>;
}

/**
 * Runs `feedback-board migrate`: imports the host's board config (the file init
 * wrote, or --config) and calls its `board.api.migrate()`, under the same
 * advisory lock as instrumentation.ts, so both may run at once.
 */
export async function runMigrate(
  root: string,
  options: { config?: string; json: boolean; env: Record<string, string | undefined> },
): Promise<InitResult> {
  const file = findConfig(root, options.config);
  if (!file) throw new UsageError("No board config found (lib/feedback-board.ts or src/lib/feedback-board.ts); pass --config <file>");
  loadEnvFiles(root, options.env);
  const board = (await loadBoard(root, file)) as Partial<MigratableBoard>;
  if (typeof board.api?.migrate !== "function") {
    throw new UsageError(`${file} must export the board: export const board = createBoard({ ... })`);
  }
  const { from, to } = await board.api.migrate();
  const text = from === to ? `The board's schema is at version ${to}; nothing to do.` : `Migrated the board's schema from version ${from} to ${to}.`;
  return { code: 0, output: options.json ? json({ from, to }) : `${text}\n` };
}
