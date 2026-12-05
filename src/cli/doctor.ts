/**
 * `feedback-board doctor`: checks a host app's setup and reports each check as
 * ok, warn or fail. It reads the project, loads the board config in plain
 * Node.js to ask the database for its schema version, and with --url asks the
 * mounted routes once without credentials. It writes nothing.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { findConfig, GET_USER_STUB, loadBoard, loadEnvFiles, PRISMA_CONFIGS, prismaMigrationsDir, type InitResult } from "./init.js";
import { UsageError } from "./keys.js";
import { runMigration } from "./prisma-migration.js";

export type CheckStatus = "ok" | "warn" | "fail";

export interface Check {
  name: "config" | "getUser" | "migration" | "load" | "database" | "routes";
  status: CheckStatus;
  message: string;
}

export interface DoctorOptions {
  config?: string;
  /** The board's base URL (already checked by baseUrlOf), for the routes check. */
  url?: string;
  json: boolean;
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  now: Date;
  /** How long the database and the routes may take, in ms. Default 15 s. */
  timeout?: number;
}

/** Exit code when a check fails (the CLI's "not found, conflict or not allowed"). */
export const DOCTOR_FAILED = 3;

const errorText = (error: unknown): string => {
  if (!(error instanceof Error)) return String(error);
  let message = error.message;
  if (!message) {
    // net.connect to "localhost" tries ::1 and 127.0.0.1 and rejects with an
    // AggregateError whose message is empty: the reasons are in .errors.
    const code = (error as { code?: unknown }).code;
    const inner = error instanceof AggregateError
      ? (error.errors as unknown[]).map((e) => (e instanceof Error ? e.message : String(e))).filter(Boolean)
      : [];
    message = `${typeof code === "string" ? code : error.name}${inner.length > 0 ? ` (${inner.join("; ")})` : ""}`;
  }
  const cause = error.cause instanceof Error ? error.cause.message : "";
  return cause && !message.includes(cause) ? `${message} (${cause})` : message;
};

/**
 * Errors from importing the config that only mean plain Node.js cannot resolve
 * it the way the app's bundler does (a Prisma 7 generated client, an
 * extensionless import, TypeScript syntax Node does not strip).
 */
const PLAIN_NODE_LIMITS = new Set([
  "ERR_MODULE_NOT_FOUND",
  "ERR_UNKNOWN_FILE_EXTENSION",
  "ERR_UNSUPPORTED_DIR_IMPORT",
  "ERR_REQUIRE_ESM",
  "ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING",
  "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX",
]);

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} gave no answer within ${ms / 1000} s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * A Prisma app: a Prisma dependency and either a schema where init finds one
 * (the same lookup, so the migration check looks where init wrote) or a Prisma
 * config file init cannot read. A Prisma dependency alone is not one: init
 * stops there, and an app set up by hand with pg or postgres.js keeps its advice.
 */
function usesPrisma(root: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    if (!deps["@prisma/client"] && !deps.prisma) return false;
  } catch {
    return false;
  }
  return prismaMigrationsDir(root) !== undefined || PRISMA_CONFIGS.some((name) => existsSync(join(root, name)));
}

/** (b) Prisma hosts: what `feedback-board migration --check` says, offline. */
function migrationCheck(root: string, now: Date): Check {
  let result: InitResult;
  try {
    result = runMigration(root, { check: true, dryRun: true, json: true, now });
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    return { name: "migration", status: "warn", message: `${error.message}. Fine if the board migrates itself (migrate() on server start or npx feedback-board migrate).` };
  }
  const out = JSON.parse(result.output) as {
    dir: string;
    current: number;
    schemas: { schema: string; covered: number }[];
    error?: { message: string };
  };
  if (out.error) return { name: "migration", status: "fail", message: out.error.message.replace(/\n/g, " ") };
  const ahead = out.schemas.filter((s) => s.covered > out.current);
  if (ahead.length > 0) {
    return {
      name: "migration",
      status: "warn",
      message: `The board migrations in ${out.dir} cover board schema version ${Math.max(...ahead.map((s) => s.covered))}, newer than this feedback-board (${out.current}). Update feedback-board.`,
    };
  }
  return { name: "migration", status: "ok", message: `The board migrations in ${out.dir} cover board schema version ${out.current}, the version of this feedback-board.` };
}

interface SchemaStatusBoard {
  api: { schemaStatus?: () => Promise<{ current: number; required: number }> };
}

/** (c) The config in plain Node.js, then the database through it. */
async function databaseChecks(root: string, file: string, prisma: boolean, options: DoctorOptions, timeout: number): Promise<Check[]> {
  loadEnvFiles(root, options.env);
  let board: SchemaStatusBoard;
  try {
    board = (await loadBoard(root, file)) as unknown as SchemaStatusBoard;
  } catch (error) {
    if (error instanceof UsageError && /must export the board/.test(error.message)) {
      return [{ name: "load", status: "fail", message: error.message }];
    }
    // loadBoard's other UsageErrors are an old Node.js or a top-level path alias.
    const code = (error as { code?: unknown }).code;
    if (error instanceof UsageError || (typeof code === "string" && PLAIN_NODE_LIMITS.has(code))) {
      return [{
        name: "load",
        status: "warn",
        message: `${file} does not load in plain Node.js, so the database checks are skipped: ${errorText(error)}. ` +
          "Your app may still work (a Prisma 7 generated client or path aliases need its bundler); check the routes with --url.",
      }];
    }
    // Anything else is thrown by the config itself (createBoard, parseOperatorKeys,
    // the host's own code): the app's import throws the same way.
    return [{
      name: "load",
      status: "fail",
      message: `${file} throws when it loads: ${errorText(error)}. The app fails the same way when it imports the board config.`,
    }];
  }
  if (typeof board.api.schemaStatus !== "function") {
    return [{ name: "load", status: "warn", message: `${file} loads, but its board has no api.schemaStatus() (an older feedback-board?), so the database checks are skipped.` }];
  }
  const loaded: Check = { name: "load", status: "ok", message: `${file} loads in plain Node.js (npx feedback-board migrate can use it).` };
  let status: { current: number; required: number };
  try {
    status = await withTimeout(board.api.schemaStatus(), timeout, "The database");
  } catch (error) {
    return [loaded, { name: "database", status: "fail", message: `The database is not reachable through ${file}: ${errorText(error)}` }];
  }
  const { current, required } = status;
  const fix = prisma
    ? "Run npx feedback-board migration, then npx prisma migrate deploy (development: npx prisma migrate dev)."
    : "Run npx feedback-board migrate, or restart the app if instrumentation.ts runs migrate().";
  if (current === 0) return [loaded, { name: "database", status: "fail", message: `The database is reachable but has no board tables yet; this release needs schema version ${required}. ${fix}` }];
  if (current < required) return [loaded, { name: "database", status: "fail", message: `The database schema is at version ${current}, this release needs ${required}: every board request fails until it is migrated. ${fix}` }];
  if (current > required) {
    return [loaded, { name: "database", status: "warn", message: `The database schema is at version ${current}, newer than this release (${required}). The board keeps working; update feedback-board to match.` }];
  }
  return [loaded, { name: "database", status: "ok", message: `The database is reachable and at schema version ${current}, the one this release needs.` }];
}

interface ErrorBody {
  error?: { code?: unknown; message?: unknown };
}

/** (d) GET <base>/cards?kind=feature without credentials must be the board's own 401. */
async function routesCheck(base: string, options: DoctorOptions, timeout: number): Promise<Check> {
  const url = `${base}/cards?kind=feature`;
  const fail = (message: string): Check => ({ name: "routes", status: "fail", message });
  let response: Response;
  try {
    response = await options.fetch(url, { headers: { accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(timeout) });
  } catch (error) {
    return fail(`GET ${url} failed: ${errorText(error)}. Is the app running at that address?`);
  }
  const { status } = response;
  const type = response.headers.get("content-type") ?? "";
  if (status === 404) {
    return fail(`GET ${url} answered 404: the board's routes are not mounted at ${base}. Next.js: app/api/feedback/[...path]/route.ts serves /api/feedback; --url is that path.`);
  }
  const cover = "a login redirect or middleware covers the board's routes. Let them through: the board checks the session itself (getUser).";
  if (status >= 300 && status < 400) {
    const location = response.headers.get("location");
    return fail(`GET ${url} answered ${status}${location ? ` redirecting to ${location}` : " (a redirect)"}: ${cover}`);
  }
  if (/html/i.test(type)) return fail(`GET ${url} answered ${status} with HTML, not JSON: ${cover}`);
  let body: ErrorBody | null;
  try {
    body = (await response.json()) as ErrorBody | null;
  } catch {
    return fail(`GET ${url} answered ${status} with ${type || "no content type"}, not the board's JSON. Something other than the board answers at ${base}.`);
  }
  const code = typeof body?.error?.code === "string" ? body.error.code : undefined;
  if (status === 401 && code === "unauthorized") {
    return { name: "routes", status: "ok", message: `GET ${url} without credentials answers 401 unauthorized: the routes are mounted and getUser runs.` };
  }
  if (status === 401) return fail(`GET ${url} answered 401, but not with the board's error (code unauthorized): middleware answers before the board. Let the board's routes through.`);
  if (status >= 200 && status < 300) {
    return fail(`GET ${url} answered ${status} without credentials: getUser returns a user for a request without a session. Return null when nobody is signed in.`);
  }
  const message = typeof body?.error?.message === "string" ? `: ${body.error.message}` : "";
  return fail(`GET ${url} answered ${status}${code ? ` ${code}` : ""}${message}`);
}

/** Runs every check that applies; never throws for a failed check. */
export async function runChecks(root: string, options: DoctorOptions): Promise<Check[]> {
  const timeout = options.timeout ?? 15_000;
  const checks: Check[] = [];
  const prisma = usesPrisma(root);

  // (a) The board config, by the same lookup as migrate, and its getUser.
  const file = findConfig(root, options.config);
  if (!file) {
    checks.push({ name: "config", status: "fail", message: "No board config found (lib/feedback-board.ts or src/lib/feedback-board.ts). Run npx feedback-board init, or pass --config <file>." });
  } else {
    checks.push({ name: "config", status: "ok", message: `Board config: ${file}` });
    const text = existsSync(resolve(root, file)) ? readFileSync(resolve(root, file), "utf8") : "";
    checks.push(text.includes(GET_USER_STUB)
      ? { name: "getUser", status: "fail", message: `getUser in ${file} is still the stub init wrote: every user gets 401. Fill it in (the recipes are in its comment).` }
      : { name: "getUser", status: "ok", message: `getUser in ${file} is filled in.` });
  }

  // (b) Prisma hosts keep the schema in Prisma migrations.
  if (prisma) checks.push(migrationCheck(root, options.now));

  // (c) The database, through the config.
  if (file) checks.push(...(await databaseChecks(root, file, prisma, options, timeout)));

  // (d) The mounted routes.
  if (options.url) checks.push(await routesCheck(options.url, options, timeout));
  return checks;
}

/** Runs `feedback-board doctor`. Exit codes: 0 no check failed (warnings allowed), 3 a check failed. */
export async function runDoctor(root: string, options: DoctorOptions): Promise<InitResult> {
  const checks = await runChecks(root, options);
  const failed = checks.filter((c) => c.status === "fail").length;
  const warned = checks.filter((c) => c.status === "warn").length;
  const code = failed > 0 ? DOCTOR_FAILED : 0;
  if (options.json) return { code, output: `${JSON.stringify({ ok: failed === 0, checks }, null, 2)}\n` };
  const width = Math.max(...checks.map((c) => c.name.length));
  const lines = checks.map((c) => `${c.status.padEnd(4)}  ${c.name.padEnd(width)}  ${c.message}`);
  const summary = failed > 0
    ? `${failed} ${failed === 1 ? "check" : "checks"} failed${warned > 0 ? `, ${warned} ${warned === 1 ? "warning" : "warnings"}` : ""}.`
    : warned > 0 ? `No check failed, ${warned} ${warned === 1 ? "warning" : "warnings"}.` : "All checks passed.";
  const hint = options.url ? [] : ["Add --url <base> (or set FEEDBACK_BOARD_URL) to check the mounted routes too."];
  return { code, output: `${[...lines, "", summary, ...hint].join("\n")}\n` };
}
