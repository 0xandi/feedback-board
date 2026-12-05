/**
 * `feedback-board init` and `feedback-board migrate` (FB-0013): offline setup
 * commands that read and write the host project, never a running board.
 *
 * init detects a Next.js App Router app and its Postgres client (Prisma, `pg`
 * or postgres.js) and writes the board config, the catch-all route, the schema
 * (a Prisma migration, or `instrumentation.ts` that runs `migrate()` on server
 * start), a `FeedbackBoard` client component and `.env.example` placeholders.
 * It never overwrites a file: any existing target stops it before it writes
 * anything. It writes code only where the signal is unambiguous (one auth
 * library and one auth file, one Prisma schema); otherwise it leaves a stub
 * with comments.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseEnv } from "node:util";

import { schemaSql, SCHEMA_VERSION } from "../migrations.js";
import { UsageError } from "./keys.js";

export type DbClient = "prisma" | "pg" | "postgres";

/** How init fills in getUser: a recipe written in, or the stub and why. */
export interface AuthSetup {
  /** The auth library (or libraries) found in package.json, for the steps; null when none. */
  label: string | null;
  /** The getUser property written into the config; absent: the stub. */
  getUser?: string;
  /** Comment lines above a written getUser. */
  comment?: string[];
  /** The host's auth file the written getUser imports. */
  file?: string;
  /** Why init kept the stub although it found an auth library. */
  reason?: string;
  /** next-auth 4: the stub's comment shows the getServerSession(authOptions) recipe. */
  nextAuthV4?: boolean;
}

export interface Project {
  /** "src/" when the app lives in src/app, else "". */
  base: string;
  /** "app" or "src/app". */
  appDir: string;
  nextMajor: number | null;
  db: DbClient;
  /** Env variable holding the database URL. */
  dbEnv: string;
  prisma?: {
    major: number;
    importFrom: string;
    adapterInstalled: boolean;
    /** Where Prisma keeps its migrations, relative to the project root. */
    migrationsDir: string;
    /** The one app file that already exports a PrismaClient, named in the config's comment. */
    existingClient?: string;
  };
  auth: AuthSetup;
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
  /** Dynamic folders next to [...path] that Next.js would refuse: init writes nothing while there are any. */
  routeConflicts: string[];
  /** Existing files that already do their job (e.g. an instrumentation.ts that migrates the board). */
  kept: string[];
  /** Things init saw and left alone, printed with the files. */
  notes: string[];
  /** Lines the host adds by hand to an existing instrumentation file. */
  instrumentationLines?: string;
  steps: string[];
  /** The client component init writes. */
  component: { path: string; content: string };
  /** A page that shows the component: a suggestion, never written. */
  page: { path: string; content: string };
}

export const ENV_KEYS = ["FEEDBACK_BOARD_KEYS", "FEEDBACK_BOARD_SYNC_SECRET"] as const;

const AUTH_PACKAGES: [pkg: string, label: string][] = [
  ["next-auth", "Auth.js / NextAuth"],
  ["@clerk/nextjs", "Clerk"],
  ["better-auth", "Better Auth"],
];

/** Folders where apps keep auth.ts (or .js), the file that sets up Auth.js or Better Auth. */
const AUTH_DIRS = ["", "src/", "lib/", "src/lib/", "utils/", "src/utils/", "server/", "src/server/"];
const AUTH_FILES = [...AUTH_DIRS.map((dir) => `${dir}auth`), "src/server/auth/index"].flatMap((p) => [`${p}.ts`, `${p}.js`]);
/** AUTH_FILES in words, for the reasons init prints. */
const AUTH_PLACES = `auth.ts or auth.js in the root, ${AUTH_DIRS.slice(1).join(", ")}, or src/server/auth/index.ts`;

/** Where apps keep their PrismaClient. */
const PRISMA_CLIENT_FILES = ["lib/db.ts", "lib/prisma.ts", "src/lib/db.ts", "src/lib/prisma.ts", "src/server/db.ts", "server/db.ts"];

/** First path segments of the board's routes (contract/routes.txt; a test keeps them in step). */
export const BOARD_SEGMENTS = ["cards", "changelog", "similar", "sync", "triage", "updates"];

export const PRISMA_CONFIGS = ["prisma.config.ts", "prisma.config.mts", "prisma.config.cts", "prisma.config.js", "prisma.config.mjs", "prisma.config.cjs"];

const posix = (path: string) => path.split(sep).join("/");
const isDir = (path: string) => existsSync(path) && statSync(path).isDirectory();
const isFile = (path: string) => existsSync(path) && statSync(path).isFile();

function readJson(path: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Source text without comments; strings stay as they are (so "@/*" survives). */
export function stripComments(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < text.length && text[j] !== c && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
      out += " ";
    } else {
      out += c;
    }
  }
  return out;
}

/** Major version of an installed package, else of its range in package.json. */
function majorOf(root: string, pkg: string, range: string | undefined): number | null {
  const installed = readJson(join(root, "node_modules", pkg, "package.json"))?.version;
  const text = typeof installed === "string" ? installed : range;
  const m = text ? /(\d+)\./.exec(text) ?? /(\d+)/.exec(text) : null;
  return m ? Number(m[1]) : null;
}

/** `text` split at the commas outside braces, brackets and parentheses. */
function topLevelParts(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if ("{[(".includes(c)) depth++;
    else if ("}])".includes(c)) depth--;
    else if (c === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** The names an object destructuring pattern binds, e.g. "handlers: { GET, POST }, auth" -> GET, POST, auth. */
function patternNames(pattern: string, names: Set<string>): void {
  for (const part of topLevelParts(pattern)) {
    const colon = part.indexOf(":");
    const value = (colon >= 0 ? part.slice(colon + 1) : part).trim();
    if (value.startsWith("{")) {
      patternNames(value.slice(1, value.lastIndexOf("}")), names);
    } else {
      const name = value.split("=")[0]!.replace("...", "").trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) names.add(name);
    }
  }
}

/** Names a module exports: export const x, export const { a, b: c, d: { e } }, export { x, y as z }. */
export function exportedNames(code: string): Set<string> {
  const names = new Set<string>();
  for (const m of code.matchAll(/\bexport\s+(?:const|let|var|function|async\s+function)\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]!);
  for (const m of code.matchAll(/\bexport\s+(?:const|let|var)\s*\{/g)) {
    let depth = 1;
    let end = m.index + m[0].length;
    while (end < code.length && depth > 0) {
      if (code[end] === "{") depth++;
      else if (code[end] === "}") depth--;
      end++;
    }
    patternNames(code.slice(m.index + m[0].length, end - 1), names);
  }
  for (const m of code.matchAll(/\bexport\s*\{([^}]*)\}/g)) {
    for (const part of m[1]!.split(",")) {
      const name = part.split(/\s+as\s+/).pop()!.trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) names.add(name);
    }
  }
  return names;
}

/** The auth files (AUTH_FILES) whose code calls `factory(` and exports `auth`. */
function authFiles(root: string, factory: RegExp): string[] {
  return AUTH_FILES.filter((file) => {
    if (!isFile(join(root, file))) return false;
    const code = stripComments(readFileSync(join(root, file), "utf8"));
    return factory.test(code) && exportedNames(code).has("auth");
  });
}

const withoutExtension = (file: string) => file.replace(/\.[cm]?[jt]sx?$/, "");

/** tsconfig.json or jsconfig.json, read as JSON with comments and trailing commas. */
function readTsconfig(root: string): Record<string, unknown> | null {
  for (const name of ["tsconfig.json", "jsconfig.json"]) {
    const path = join(root, name);
    if (!isFile(path)) continue;
    try {
      return JSON.parse(stripComments(readFileSync(path, "utf8")).replace(/,(\s*[}\]])/g, "$1")) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  return null;
}

/** The compilerOptions.paths alias that maps to `file` (e.g. "@/auth"), or null. */
function pathAlias(root: string, file: string): string | null {
  const options = (readTsconfig(root)?.compilerOptions ?? {}) as { baseUrl?: unknown; paths?: unknown };
  if (!options.paths || typeof options.paths !== "object") return null;
  const baseDir = resolve(root, typeof options.baseUrl === "string" ? options.baseUrl : ".");
  const target = resolve(root, withoutExtension(file));
  const candidates = [target, ...(target.endsWith(`${sep}index`) ? [dirname(target)] : [])];
  for (const [key, targets] of Object.entries(options.paths as Record<string, unknown>)) {
    const first = Array.isArray(targets) ? targets[0] : undefined;
    if (typeof first !== "string") continue;
    if (key.endsWith("/*") && first.endsWith("/*")) {
      const rel = relative(resolve(baseDir, first.slice(0, -1)), target);
      if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return `${key.slice(0, -1)}${posix(rel).replace(/\/index$/, "")}`;
    } else if (!key.includes("*") && !first.includes("*") && candidates.includes(resolve(baseDir, withoutExtension(first)))) {
      return key;
    }
  }
  return null;
}

/** How the board config (in `fromDir`) imports the host file `file`: its alias, else a relative path. */
function importPath(root: string, file: string, fromDir: string): string {
  const alias = pathAlias(root, file);
  if (alias) return alias;
  const rel = posix(relative(join(root, fromDir), join(root, withoutExtension(file)))).replace(/\/index$/, "");
  return rel.startsWith(".") ? rel : `./${rel}`;
}

const CLERK_GET_USER = `getUser: async () => {
    const { auth } = await import("@clerk/nextjs/server");
    const { userId, orgId } = await auth();
    return userId ? { id: userId, ...(orgId ? { space: orgId } : {}) } : null;
  },`;

const authJsGetUser = (from: string) => `getUser: async () => {
    const { auth } = await import("${from}");
    const session = await auth();
    return session?.user?.id ? { id: session.user.id } : null;
  },`;

const betterAuthGetUser = (from: string) => `getUser: async (request) => {
    const { auth } = await import("${from}");
    const session = await auth.api.getSession({ headers: request.headers });
    return session ? { id: session.user.id } : null;
  },`;

const listed = (files: string[]) => files.join(", ");

/** getUser for the one auth library in package.json, or the stub and why. */
function detectAuth(root: string, deps: Record<string, string>, configDir: string): AuthSetup {
  const found = AUTH_PACKAGES.filter(([name]) => deps[name]);
  if (found.length === 0) return { label: null };
  // next-auth 4 gets its own recipe in the stub's comment, also next to another library.
  const nextAuthV4 = deps["next-auth"] !== undefined && majorOf(root, "next-auth", deps["next-auth"]) === 4;
  const labels = found.map(([name, l]) => (name === "next-auth" && nextAuthV4 ? "NextAuth v4" : l));
  if (found.length > 1) {
    const label = labels.join(" and ");
    return { label, reason: `init writes getUser only when the app has one auth library, this one has ${label}`, ...(nextAuthV4 ? { nextAuthV4 } : {}) };
  }
  const [name, label] = found[0]!;
  if (name === "@clerk/nextjs") return { label, getUser: CLERK_GET_USER };

  if (name === "next-auth") {
    const major = majorOf(root, "next-auth", deps["next-auth"]);
    if (nextAuthV4) {
      return { label: labels[0]!, nextAuthV4, reason: "NextAuth v4 reads the session with getServerSession(authOptions), and init does not know where your authOptions are" };
    }
    if (major !== 5) return { label, reason: `init could not tell the next-auth version from "${deps["next-auth"]}"` };
    const files = authFiles(root, /\bNextAuth\s*\(/);
    if (files.length !== 1) {
      return {
        label,
        reason: files.length === 0
          ? `it found no file that exports auth from NextAuth() (${AUTH_PLACES})`
          : `several files export auth from NextAuth(): ${listed(files)}`,
      };
    }
    return {
      label, file: files[0]!, getUser: authJsGetUser(importPath(root, files[0]!, configDir)),
      comment: [
        "// Auth.js does not put the user's id in the session by default: set session.user.id in",
        "// your session callback (callbacks.session in NextAuth()), or getUser always returns null.",
      ],
    };
  }

  const files = authFiles(root, /\bbetterAuth\s*\(/);
  if (files.length !== 1) {
    return {
      label,
      reason: files.length === 0
        ? `it found no file that creates betterAuth() and exports auth (${AUTH_PLACES})`
        : `several files create betterAuth() and export auth: ${listed(files)}`,
    };
  }
  return { label, file: files[0]!, getUser: betterAuthGetUser(importPath(root, files[0]!, configDir)) };
}

/** All .prisma files below `dir`, relative to root. */
function prismaFilesIn(root: string, dir: string): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === "migrations" ? [] : prismaFilesIn(root, path);
    return entry.name.endsWith(".prisma") ? [path] : [];
  }).sort();
}

interface PrismaSchema {
  /** The schema's files, relative to root, with their text (comments stripped). */
  files: { path: string; text: string }[];
  /** The Prisma config's text (comments stripped), "" without one. */
  config: string;
  /** migrations.path from the Prisma config, if set. */
  migrationsPath?: string;
}

const STRING = `(["'\`])([^"'\`$]+)\\1`;

/**
 * The path a Prisma config sets for `key`: a plain string, or path.join(...) /
 * path.resolve(...) (also without "path.") of plain strings only. Anything else
 * is no answer: init does not evaluate the config.
 */
function prismaConfigPath(key: string, text: string): string | undefined {
  const plain = new RegExp(`\\b${key}\\s*:\\s*${STRING}`).exec(text);
  if (plain) return plain[2];
  const call = new RegExp(`\\b${key}\\s*:\\s*(?:path\\s*\\.\\s*)?(?:join|resolve)\\s*\\(([^()]*)\\)`).exec(text);
  const args = call ? topLevelParts(call[1]!) : [];
  const parts = args.map((arg) => new RegExp(`^${STRING}$`).exec(arg)?.[2]);
  return args.length > 0 && parts.every((part) => part !== undefined) ? join(...parts as string[]) : undefined;
}

/**
 * The Prisma schema as Prisma finds it: the path in prisma.config.ts or
 * package.json "prisma.schema", else prisma/schema.prisma, schema.prisma or a
 * prisma/schema folder. A string naming why it found none.
 */
function prismaSchema(root: string, pkg: Record<string, unknown>, prismaMajor: number): PrismaSchema | string {
  const configName = PRISMA_CONFIGS.find((name) => isFile(join(root, name)));
  const config = configName ? stripComments(readFileSync(join(root, configName), "utf8")) : "";
  let path: string | undefined;
  let source = "";
  if (/\bschema\s*:/.test(config)) {
    path = prismaConfigPath("schema", config);
    if (!path) return `${configName} sets schema to something other than a plain string or path.join() of plain strings`;
    source = `${configName} names its schema ${path}`;
  } else if (!configName && prismaMajor < 7) {
    // Prisma reads package.json "prisma.schema" only without a config file, and Prisma 7 never.
    const fromPkg = (pkg.prisma as { schema?: unknown } | undefined)?.schema;
    if (typeof fromPkg === "string") [path, source] = [fromPkg, `package.json "prisma.schema" is ${fromPkg}`];
  }
  if (path === undefined) {
    // Prisma 7 tries schema.prisma before prisma/schema.prisma; init keeps the order
    // of 0.1 (and of older Prisma). An app with both files is rare.
    path = ["prisma/schema.prisma", "schema.prisma", "prisma/schema"].find((p) => existsSync(join(root, p)));
    if (!path) return "init found Prisma in package.json but no schema (prisma/schema.prisma, schema.prisma, a prisma/schema/ folder, or the path in prisma.config.ts or package.json \"prisma.schema\")";
  }
  path = posix(relative(root, resolve(root, path)));
  if (!existsSync(join(root, path))) return `${source}, which does not exist`;

  let migrationsPath: string | undefined;
  const migrations = /\bmigrations\s*:\s*\{([^}]*)\}/.exec(config)?.[1];
  if (migrations && /\bpath\s*:/.test(migrations)) {
    migrationsPath = prismaConfigPath("path", migrations);
    if (!migrationsPath) return `${configName} sets migrations.path to something other than a plain string or path.join() of plain strings`;
  }

  const paths = isDir(join(root, path)) ? prismaFilesIn(root, path) : [path];
  if (paths.length === 0) return `the Prisma schema folder ${path} has no .prisma files`;
  return {
    files: paths.map((p) => ({ path: p, text: stripComments(readFileSync(join(root, p), "utf8")) })),
    config,
    ...(migrationsPath ? { migrationsPath: posix(relative(root, resolve(root, migrationsPath))) } : {}),
  };
}

/** Where the Prisma client is imported from, seen from the board config file. */
function prismaImport(root: string, schema: PrismaSchema, configDir: string): string {
  const file = schema.files.find((f) => /generator\s+\w+\s*\{/.test(f.text));
  const generator = file ? /generator\s+\w+\s*\{([^}]*)\}/.exec(file.text)?.[1] ?? "" : "";
  const provider = /provider\s*=\s*"([^"]+)"/.exec(generator)?.[1] ?? "prisma-client-js";
  const output = /output\s*=\s*"([^"]+)"/.exec(generator)?.[1];
  if (!file || !output) return "@prisma/client";
  // `output` is relative to the file with the generator; the new generator emits a client.ts entry.
  const target = resolve(root, dirname(file.path), output, provider === "prisma-client" ? "client" : "");
  const rel = posix(relative(resolve(root, configDir), target));
  return rel.startsWith(".") ? rel : `./${rel}`;
}

/** The one app file among PRISMA_CLIENT_FILES that creates and exports a PrismaClient, if exactly one does. */
function existingPrismaClient(root: string): string | undefined {
  const found = PRISMA_CLIENT_FILES.filter((file) => {
    if (!isFile(join(root, file))) return false;
    const code = stripComments(readFileSync(join(root, file), "utf8"));
    // A value export: export const db = ..., export { db }, export default; export type does not count.
    return /\bnew\s+PrismaClient\b/.test(code) && (exportedNames(code).size > 0 || /\bexport\s+default\b/.test(code));
  });
  return found.length === 1 ? found[0] : undefined;
}

/** migrations.path from the Prisma config, else next to the file with the datasource block, where Prisma keeps them. */
function prismaMigrationsDirOf(schema: PrismaSchema): string {
  const datasourceFile = schema.files.find((f) => /datasource\s+\w+\s*\{/.test(f.text));
  return schema.migrationsPath ?? posix(join(dirname((datasourceFile ?? schema.files[0]!).path), "migrations"));
}

/**
 * The Prisma migrations folder init writes to, relative to `root`, so that
 * `feedback-board migration` finds init's migration there. undefined when init
 * finds no Prisma schema.
 */
export function prismaMigrationsDir(root: string): string | undefined {
  const pkg = readJson(join(root, "package.json")) ?? {};
  const deps: Record<string, string> = {
    ...(pkg.dependencies as Record<string, string> | undefined),
    ...(pkg.devDependencies as Record<string, string> | undefined),
  };
  const schema = prismaSchema(root, pkg, majorOf(root, "@prisma/client", deps["@prisma/client"] ?? deps.prisma) ?? 7);
  return typeof schema === "string" ? undefined : prismaMigrationsDirOf(schema);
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
  const auth = detectAuth(root, deps, `${base}lib`);
  const common = { base, appDir, nextMajor, auth };

  if (deps["@prisma/client"] || deps.prisma) {
    const major = majorOf(root, "@prisma/client", deps["@prisma/client"] ?? deps.prisma) ?? 7;
    const schema = prismaSchema(root, pkg, major);
    if (typeof schema === "string") {
      // No fallback to pg or postgres.js: their instrumentation.ts would create the
      // board's tables outside Prisma's migrations.
      return { manual: `${schema}. init sets up Prisma apps through a Prisma migration, so it stops here rather than use another Postgres client.` };
    }
    const datasourceFile = schema.files.find((f) => /datasource\s+\w+\s*\{/.test(f.text));
    const datasource = datasourceFile ? /datasource\s+\w+\s*\{([^}]*)\}/.exec(datasourceFile.text)?.[1] ?? "" : "";
    const dbEnv = /env\(\s*["']([A-Za-z0-9_]+)["']\s*\)/.exec(datasource)?.[1]
      ?? /env\(\s*["']([A-Za-z0-9_]+)["']\s*\)/.exec(schema.config)?.[1]
      ?? "DATABASE_URL";
    const migrationsDir = prismaMigrationsDirOf(schema);
    const existingClient = existingPrismaClient(root);
    return {
      project: {
        ...common, db: "prisma", dbEnv,
        prisma: {
          major, importFrom: prismaImport(root, schema, `${base}lib`), adapterInstalled: Boolean(deps["@prisma/adapter-pg"]), migrationsDir,
          ...(existingClient ? { existingClient } : {}),
        },
      },
    };
  }
  if (deps.pg) return { project: { ...common, db: "pg", dbEnv: "DATABASE_URL" } };
  if (deps.postgres) return { project: { ...common, db: "postgres", dbEnv: "DATABASE_URL" } };
  return {
    manual: "init found no Postgres client: Prisma, `pg` or `postgres`. Install one, e.g. `npm install pg`, and run init again.",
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
      const reuse = prisma.existingClient
        ? `// Your app already has a PrismaClient in ${prisma.existingClient}: you can use it here instead of a second connection pool.\n// The board needs no Prisma models.`
        : "// If your app already has a PrismaClient, use it here instead. The board needs no Prisma models.";
      return `${prisma.major >= 7 ? 'import { PrismaPg } from "@prisma/adapter-pg";\n' : ""}import { PrismaClient } from "${prisma.importFrom}";
import { createBoard, parseOperatorKeys, type Sql, type Transaction } from "feedback-board";

// One client per server, also across hot reloads in development.
${reuse}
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

const AUTH_JS_V5_RECIPE = `  //   Auth.js / NextAuth v5:  const { auth } = await import("@/auth");
  //                           const session = await auth();
  //                           return session?.user?.id ? { id: session.user.id } : null;`;

const NEXT_AUTH_V4_RECIPE = `  //   NextAuth v4:            const { getServerSession } = await import("next-auth");
  //                           const { authOptions } = await import("@/lib/auth"); // where your authOptions are
  //                           const session = await getServerSession(authOptions);
  //                           return session?.user?.id ? { id: session.user.id } : null;
  //                           (session.user.id is there only if your session callback sets it)`;

function getUserCode(auth: AuthSetup): string {
  if (auth.getUser) {
    return `  // Who is asking: { id, space?, operator? } of the signed-in user, or null (the board then answers 401).
  // Written by init for ${auth.label}${auth.file ? ` (${auth.file})` : ""}. The import stays inside getUser:
  // \`npx feedback-board migrate\` loads this file in plain Node.js, which resolves no path aliases
  // such as "@/" and no Next.js-only modules.
${(auth.comment ?? []).map((line) => `  ${line}\n`).join("")}  // \`space\` is optional: users only see cards of their own space (e.g. their organisation).
  // \`operator\` is optional: true makes the user an operator of their own space (see isOperator).
  ${auth.getUser}`;
  }
  return `  // Who is asking: { id, space?, operator? } of the signed-in user, or null (the board then answers 401).
  // Recipes, inside this function. Import your auth module here with await import(),
  // not at the top of this file: \`npx feedback-board migrate\` loads this file in plain
  // Node.js, which resolves no path aliases such as "@/" and no Next.js-only modules.
${auth.nextAuthV4 ? NEXT_AUTH_V4_RECIPE : AUTH_JS_V5_RECIPE}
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
  },`;
}

export function configFile(project: Project): string {
  return `${HEADER}
${driverCode(project)}
export const board = createBoard({
  sql,
  transaction,
${getUserCode(project.auth)}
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
-- at board schema version ${SCHEMA_VERSION}. After updating feedback-board, run npx feedback-board migration:
-- it writes the next migration with the versions after this one, then run npx prisma migrate dev.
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

/** The client component init writes to <base>components/feedback-board.tsx. */
export function componentFile(): string {
  return `"use client";
// The board's UI: put <FeedbackBoard /> on any page. The element calls the routes under /api/feedback.
import "feedback-board/element";
import type { FeedbackBoardProps } from "feedback-board/element";

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "feedback-board": FeedbackBoardProps & React.HTMLAttributes<HTMLElement>;
    }
  }
}

export function FeedbackBoard() {
  return <feedback-board base-url="/api/feedback"></feedback-board>;
}
`;
}

/** A page that shows the component, importing it by its relative path. */
export function pageFile(componentImport: string): string {
  return `import { FeedbackBoard } from "${componentImport}";

export default function FeedbackPage() {
  return <FeedbackBoard />;
}
`;
}

const LAYOUTS = ["layout.tsx", "layout.jsx", "layout.js", "layout.ts"];

/**
 * Where a feedback page could go: under the app's one top-level dynamic segment
 * with a layout (e.g. app/[locale]/feedback/page.tsx), else app/feedback/page.tsx.
 */
function suggestedPage(root: string, appDir: string, componentPath: string): { path: string; content: string } {
  const segments = readdirSync(join(root, appDir), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\[[^.[\]][^[\]]*\]$/.test(entry.name))
    .filter((entry) => LAYOUTS.some((layout) => isFile(join(root, appDir, entry.name, layout))));
  const dir = segments.length === 1 ? `${appDir}/${segments[0]!.name}/feedback` : `${appDir}/feedback`;
  const componentImport = posix(relative(join(root, dir), join(root, withoutExtension(componentPath))));
  return { path: `${dir}/page.tsx`, content: pageFile(componentImport) };
}

const stamp = (now: Date) => now.toISOString().replace(/\D/g, "").slice(0, 14);

/** What init would write in `root` for `project`; touches nothing. */
export function plan(root: string, project: Project, now: Date): InitPlan {
  const { base, appDir } = project;
  const configPath = `${base}lib/feedback-board.ts`;
  const feedbackDir = `${appDir}/api/feedback`;
  const routePath = `${feedbackDir}/[...path]/route.ts`;
  const component = { path: `${base}components/feedback-board.tsx`, content: componentFile() };
  const files: PlannedFile[] = [
    { path: configPath, action: "create", content: configFile(project) },
    { path: routePath, action: "create", content: routeFile("../../../../lib/feedback-board") },
    { path: component.path, action: "create", content: component.content },
  ];
  const conflicts: string[] = [];
  const kept: string[] = [];
  const notes: string[] = [];
  let instrumentationLines: string | undefined;

  // Next.js refuses two different slug names at one level, e.g. [id] next to [...path].
  const folders = isDir(join(root, feedbackDir))
    ? readdirSync(join(root, feedbackDir), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
    : [];
  const routeConflicts = folders.filter((name) => /^\[.*\]$/.test(name) && name !== "[...path]").map((name) => `${feedbackDir}/${name}`);
  // A static folder wins over [...path] in Next.js: one named like a board route can shadow it.
  for (const name of folders.filter((f) => BOARD_SEGMENTS.includes(f))) {
    notes.push(`${feedbackDir}/${name} stays, but Next.js serves it before [...path]: it can hide the board's routes under /api/feedback/${name}.`);
  }
  const ownRoute = ["route.ts", "route.js"].find((name) => isFile(join(root, feedbackDir, name)));
  if (ownRoute) {
    notes.push(`${feedbackDir}/${ownRoute} stays: it keeps serving /api/feedback itself, the board's routes go below it (/api/feedback/cards and so on).`);
  }

  if (project.db === "prisma") {
    const migrationsDir = project.prisma!.migrationsDir;
    const dir = join(root, migrationsDir);
    const existing = isDir(dir) ? readdirSync(dir).find((name) => /_feedback_board$/.test(name)) : undefined;
    if (existing) conflicts.push(`${migrationsDir}/${existing}`);
    else files.push({ path: `${migrationsDir}/${stamp(now)}_feedback_board/migration.sql`, action: "create", content: migrationFile() });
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

  const page = suggestedPage(root, appDir, component.path);
  return {
    files, conflicts, routeConflicts, kept, notes, ...(instrumentationLines ? { instrumentationLines } : {}),
    steps: steps(project, configPath, component.path, page), component, page,
  };
}

function getUserStep(auth: AuthSetup, configPath: string): string {
  if (auth.getUser) {
    const idNote = auth.label === "Auth.js / NextAuth" ? " Auth.js puts no user id in the session by default: set session.user.id in your session callback." : "";
    return `getUser in ${configPath} uses ${auth.label}${auth.file ? ` through ${auth.file}` : ""}: check that it returns your users' ids.${idNote} For operators in the board UI, return operator: true from getUser or fill in isOperator.`;
  }
  if (!auth.label) return `Fill in getUser (and isOperator) in ${configPath}.`;
  return `Fill in getUser (and isOperator) in ${configPath}: you use ${auth.label}, its recipe is in the comment. init did not write it in: ${auth.reason}.`;
}

function steps(project: Project, configPath: string, componentPath: string, page: { path: string; content: string }): string[] {
  const out: string[] = [];
  const db = `Set ${project.dbEnv} to your Postgres URL (the config reads it).`;
  if (project.db === "prisma") {
    if (project.prisma!.major >= 7 && !project.prisma!.adapterInstalled) out.push("Install the Prisma Postgres adapter: npm install @prisma/adapter-pg");
    out.push(`${db} Create the board's tables: npx prisma migrate dev (production: npx prisma migrate deploy). After each feedback-board update, run npx feedback-board migration: it writes the board's next Prisma migration (npx feedback-board migration --check in CI fails while one is missing).`);
  } else {
    out.push(`${db} instrumentation.ts creates and updates the board's tables on every server start; to migrate in a deploy step instead, run npx feedback-board migrate.`);
    if (project.nextMajor !== null && project.nextMajor < 15) {
      out.push("Next.js 14 and older: enable instrumentation in next.config: experimental: { instrumentationHook: true }.");
    }
  }
  out.push(
    getUserStep(project.auth, configPath),
    `Put <FeedbackBoard /> from ${componentPath} on any page, e.g. ${page.path}:\n\n${page.content.replace(/^/gm, "    ").replace(/^ +$/gm, "")}\n   Route groups and your app's own login gate decide where it really belongs.`,
    "Run npm run dev and open that page.",
    "Run npx feedback-board doctor to check the setup (with --url http://localhost:3000/api/feedback while the app runs, the routes too).",
  );
  return out;
}

export interface InitResult {
  code: number;
  output: string;
}

/** Runs `feedback-board init`. Exit codes: 0 done or manual steps printed, 3 a target file or a clashing route exists. */
export function runInit(root: string, options: { dryRun: boolean; json: boolean; now: Date }): InitResult {
  const found = detect(root);
  if ("manual" in found) {
    const manual = manualSteps(found.manual);
    return { code: 0, output: options.json ? json({ written: false, manual }) : `${manual.join("\n")}\n\nNo files written.\n` };
  }
  const p = plan(root, found.project, options.now);
  const summary = { db: found.project.db, files: p.files.map(({ path, action }) => ({ path, action })), kept: p.kept, notes: p.notes };

  if (p.routeConflicts.length > 0) {
    const route = `${found.project.appDir}/api/feedback/[...path]`;
    const message = `init wrote nothing: the board's routes go in ${route}, but next to it there is\n${p.routeConflicts.map((c) => `  ${c}`).join("\n")}\nNext.js refuses different slug names at the same level of a route.\n`;
    const hint = "\nMove that folder and run init again, or mount board.handler under another path by hand (README, \"Server\") and set base-url on <feedback-board>.\n";
    return {
      code: 3,
      output: options.json
        ? json({ error: { code: "route_conflict", message: message.trim() }, conflicts: p.routeConflicts })
        : message + hint,
    };
  }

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

  if (options.json) {
    return {
      code: 0,
      output: json({
        written: !options.dryRun, dryRun: options.dryRun, ...summary,
        getUser: found.project.auth.getUser ? "written" : "stub",
        steps: p.steps, component: p.component, page: p.page,
      }),
    };
  }
  const verb = options.dryRun ? { create: "would write ", append: "would append" } : { create: "wrote   ", append: "appended" };
  const lines = [
    options.dryRun ? "Dry run: nothing written. init would:" : `feedback-board is set up for Next.js with ${found.project.db === "postgres" ? "postgres.js" : found.project.db === "pg" ? "node-postgres" : "Prisma"}:`,
    ...p.files.map((f) => `  ${verb[f.action]}  ${f.path}`),
    ...p.kept.map((k) => `  kept      ${k} (already runs the board's migrate())`),
    ...p.notes.map((n) => `  note      ${n}`),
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
