#!/usr/bin/env node
// `feedback-board init` in a fresh Next.js App Router app (test/init-app), once
// per Postgres client: pg, postgres.js and Prisma 7. For each it runs init from
// the packed tarball, follows the printed steps (getUser filled in like the
// recipes, importing through the "@/" alias inside getUser; the suggested page
// that shows init's FeedbackBoard component added;
// Prisma: prisma migrate deploy), type-checks the project with tsc, and
// runs `next build` with no database reachable and checks its log for a
// migrate() attempt, which proves nothing migrates at build time. With
// TEST_DATABASE_URL it then serves the app against a fresh database per client
// and uses the board over HTTP: instrumentation.ts (pg, postgres.js) or the
// Prisma migration created the tables, `feedback-board migrate` runs
// through the generated config, and `feedback-board doctor --url` finds no
// failing check.
//
// The same app reshaped like real ones (run only when named):
// - prisma-nuro-like: src/, a [locale] segment, Auth.js v5 in src/auth.ts with a
//   proxy login gate, Prisma 7 and pg both installed, an existing PrismaClient
//   and an existing app/api/feedback/route.ts. init writes getUser in; the app
//   is built, served with a real Auth.js session cookie, and checked by doctor.
// - prisma-schema-folder: the Prisma schema split in prisma/schema/ (path in
//   prisma.config.ts, with a shadowDatabaseUrl), a "~/" alias, Auth.js in
//   src/server/auth/index.ts, route groups.
// - route-conflict: an existing app/api/feedback/[id] route: init exits 3 and
//   writes nothing.
// With TEST_DATABASE_URL both Prisma variants also replay their migrations the
// way Prisma does in development: migrate dev after a model change, migrate dev
// again, migrate reset --force. The board's migration must survive each.
//
// Usage: node scripts/init-apps.mjs <tarball.tgz> [variant ...]
//   variants: pg postgres prisma (the default) prisma-nuro-like prisma-schema-folder route-conflict
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const CLASSIC = ["pg", "postgres", "prisma"];
const REALISTIC = ["prisma-nuro-like", "prisma-schema-folder", "route-conflict"];
const tarball = process.argv[2] && resolve(process.argv[2]);
const variants = process.argv.length > 3 ? process.argv.slice(3) : CLASSIC;
const unknown = variants.filter((v) => !CLASSIC.includes(v) && !REALISTIC.includes(v));
if (!tarball || unknown.length > 0) {
  console.error(`usage: node scripts/init-apps.mjs <tarball.tgz> [${[...CLASSIC, ...REALISTIC].join("|")} ...]`);
  process.exit(2);
}
const dbUrl = process.env.TEST_DATABASE_URL;
// Nothing listens on port 1: a build that touched the database would fail.
const NO_DB = "postgres://127.0.0.1:1/unreachable";
const PORT = 3417;
const CLIENTS = { pg: ["pg", "@types/pg"], postgres: ["postgres"], prisma: ["@prisma/client", "@prisma/adapter-pg", "prisma"] };
/** Packages of test/init-app that only the realistic variants keep in package.json. */
const AUTH = ["next-auth"];
/** The marker of init's getUser stub (GET_USER_STUB in src/cli/init.ts). */
const STUB_MARKER = "TODO(feedback-board): return the signed-in user";

const app = join(import.meta.dirname, "..", "test", "init-app");
// RUNNER_TEMP: a self-hosted runner's /tmp may be a small tmpfs, too small for
// node_modules and .next; the runner's temp folder is on its work disk.
const dir = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), "fb-init-app-"));
const env = { ...process.env, NEXT_TELEMETRY_DISABLED: "1", CHECKPOINT_DISABLE: "1" };
const run = (cmd, args, extra = {}) => {
  console.log(`$ ${cmd} ${args.join(" ")}`);
  return execFileSync(cmd, args, { cwd: dir, env: { ...env, ...extra }, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });
};
/** Like run, but also returns stderr, so the caller can check what the command logged. */
const runLogged = (cmd, args, extra = {}) => {
  console.log(`$ ${cmd} ${args.join(" ")}`);
  const r = spawnSync(cmd, args, { cwd: dir, env: { ...env, ...extra }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  process.stdout.write(r.stdout ?? "");
  process.stderr.write(r.stderr ?? "");
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} exited ${r.status ?? r.signal}`);
  return `${r.stdout}\n${r.stderr}`;
};
const bin = (name) => join(dir, "node_modules", ".bin", name);
const cli = join(dir, "node_modules", "feedback-board", "dist", "cli.js");
const check = (ok, message) => {
  if (!ok) throw new Error(message);
  console.log(`ok    ${message}`);
};
/** Writes a file of the app, creating its folders. */
const write = (path, content) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), content);
};
const read = (path) => readFileSync(join(dir, path), "utf8");

const pgModule = () => import(pathToFileURL(join(dir, "node_modules", "pg", "lib", "index.js")).href).then((m) => m.default);
/** Databases this run created, dropped at the end. */
const databases = [];

/** A fresh database on the TEST_DATABASE_URL server; returns its URL. */
async function freshDatabase(name) {
  const pg = await pgModule();
  const admin = new pg.Client({ connectionString: dbUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  databases.push(name);
  const url = new URL(dbUrl);
  url.pathname = `/${name}`;
  return url.href;
}

async function query(url, text) {
  const pg = await pgModule();
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query(text)).rows;
  } finally {
    await client.end();
  }
}

async function serve(url, fn, extra = {}) {
  const server = spawn(bin("next"), ["start", "-H", "127.0.0.1", "-p", String(PORT)], { cwd: dir, env: { ...env, DATABASE_URL: url, ...extra }, stdio: ["ignore", "inherit", "inherit"] });
  const exited = new Promise((r) => server.once("exit", r));
  try {
    const base = `http://127.0.0.1:${PORT}`;
    for (let i = 0; ; i++) {
      try {
        await fetch(base, { redirect: "manual" });
        break;
      } catch (error) {
        if (i > 120) throw error;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    await fn(base);
  } finally {
    server.kill();
    await exited;
  }
}

/** Uses the board over HTTP as `user` (request headers that sign a user in); `page` shows <feedback-board>. */
async function useBoard(base, { user = { "x-test-user": "alice" }, page = "/feedback" } = {}) {
  const anonymous = await fetch(`${base}/api/feedback/cards?kind=feature`);
  check(anonymous.status === 401, `GET /api/feedback/cards without a user: 401 (got ${anonymous.status})`);
  const created = await fetch(`${base}/api/feedback/cards`, {
    method: "POST",
    headers: { ...user, "content-type": "application/json" },
    body: JSON.stringify({ kind: "feature", title: "Dark mode", fillMs: 5000 }),
  });
  check(created.status === 201, `POST /api/feedback/cards: 201 (got ${created.status} ${created.status === 201 ? "" : await created.text()})`);
  const list = await fetch(`${base}/api/feedback/cards?kind=feature`, { headers: user });
  const cards = (await list.json()).cards ?? [];
  check(list.status === 200 && cards.some((c) => c.title === "Dark mode"), "GET /api/feedback/cards lists the new card");
  const shown = await fetch(`${base}${page}`, { headers: user });
  check(shown.status === 200 && (await shown.text()).includes("<feedback-board"), `GET ${page} renders <feedback-board>`);
}

/** `feedback-board doctor --json --url` against the running app; returns each check's status. */
function doctor(base, url) {
  console.log(`$ ${cli} doctor --json --url ${base}/api/feedback`);
  const r = spawnSync(process.execPath, [cli, "doctor", "--json", "--url", `${base}/api/feedback`], { cwd: dir, env: { ...env, DATABASE_URL: url }, encoding: "utf8" });
  process.stdout.write(r.stdout ?? "");
  process.stderr.write(r.stderr ?? "");
  const report = JSON.parse(r.stdout);
  const status = Object.fromEntries(report.checks.map((c) => [c.name, c.status]));
  check(r.status === 0 && report.ok, `feedback-board doctor: no check failed (${report.checks.map((c) => `${c.name} ${c.status}`).join(", ")})`);
  check(status.routes === "ok", "feedback-board doctor: the routes answer the board's 401");
  return status;
}

/** test/init-app again, as a host with only the `keep` clients and auth libraries in package.json (init reads it). */
function resetApp(keep) {
  for (const name of readdirSync(dir)) {
    if (name !== "node_modules" && name !== "package-lock.json") rmSync(join(dir, name), { recursive: true, force: true });
  }
  cpSync(app, dir, { recursive: true, filter: (src) => !/node_modules|\.next/.test(src) });
  const pkg = JSON.parse(read("package.json"));
  const optional = [...Object.values(CLIENTS).flat(), ...AUTH];
  const only = (deps) => Object.fromEntries(Object.entries(deps).filter(([name]) => !optional.includes(name) || keep.includes(name)));
  write("package.json", JSON.stringify({ ...pkg, dependencies: only(pkg.dependencies), devDependencies: only(pkg.devDependencies) }, null, 2));
}

/** Every file of the app outside node_modules, with its content: what init must leave alone. */
function snapshot() {
  const files = {};
  const walk = (rel) => {
    for (const name of readdirSync(join(dir, rel))) {
      const path = rel ? `${rel}/${name}` : name;
      if (path === "node_modules") continue;
      if (statSync(join(dir, path)).isDirectory()) walk(path);
      else files[path] = read(path);
    }
  };
  walk("");
  return JSON.stringify(files);
}

/** The init steps every variant shares: init --json from the tarball, its files exist. */
function init() {
  const result = JSON.parse(run(process.execPath, [cli, "init", "--json"]));
  check(result.written === true, result.files ? `init wrote ${result.files.map((f) => f.path).join(", ")}` : `init wrote no files, only manual steps: ${result.manual?.[0]}`);
  for (const f of result.files) check(existsSync(join(dir, f.path)), `${f.path} exists`);
  return result;
}

async function classic(variant) {
  resetApp(CLIENTS[variant]);
  if (variant === "prisma") {
    write("prisma/schema.prisma", 'generator client {\n  provider = "prisma-client"\n  output   = "../generated/prisma"\n}\n\ndatasource db {\n  provider = "postgresql"\n}\n');
    write("prisma.config.ts", 'import { defineConfig, env } from "prisma/config";\n\nexport default defineConfig({ schema: "prisma/schema.prisma", datasource: { url: env("DATABASE_URL") } });\n');
    run(bin("prisma"), ["generate"], { DATABASE_URL: NO_DB });
  }

  const result = init();
  check(result.db === variant, `init chose ${variant}`);
  check(existsSync(join(dir, "instrumentation.ts")) === (variant !== "prisma"), "instrumentation.ts only for pg and postgres.js");

  // The printed steps: fill in getUser as the recipes do (the auth module
  // imported inside getUser through the "@/" alias), add the suggested page.
  const configPath = join(dir, "lib", "feedback-board.ts");
  const config = readFileSync(configPath, "utf8");
  const stub = /return null; \/\/ TODO\(feedback-board\)[^\n]*/;
  check(stub.test(config), "the config has the getUser stub");
  check(result.getUser === "stub" && result.component.path === "components/feedback-board.tsx", "the app has no auth library: getUser is the stub; the component is written");
  check(/await import\("@\/auth"\)/.test(config), "the Auth.js recipe imports inside getUser");
  write("lib/test-auth.ts", 'export const testUser = (request: Request) => request.headers.get("x-test-user");\n');
  writeFileSync(configPath, config.replace(stub, 'const { testUser } = await import("@/lib/test-auth");\n    const id = testUser(request);\n    return id ? { id } : null;'));
  write(result.page.path, result.page.content);

  run(bin("tsc"), ["--noEmit", "-p", "tsconfig.json"]);
  check(true, "tsc --noEmit");
  // instrumentation.ts logs a failed migrate() instead of throwing, so the build log is checked too.
  const build = runLogged(bin("next"), ["build"], { DATABASE_URL: NO_DB });
  check(!build.includes("feedback-board: migrate() failed"), "next build with no database reachable, no migrate() attempt in its log");

  if (!dbUrl) {
    console.log("skip  serving the app: TEST_DATABASE_URL is not set");
    return;
  }
  const url = await freshDatabase(`fb_init_${variant}`);
  if (variant === "prisma") {
    run(bin("prisma"), ["migrate", "deploy"], { DATABASE_URL: url });
    check(true, "prisma migrate deploy applied the board's migration");
  }
  if (variant === "postgres") {
    // Deploy-step migration first: the server start then finds the schema current.
    const out = run(process.execPath, [cli, "migrate"], { DATABASE_URL: url });
    check(/Migrated the board's schema from version 0 to \d+/.test(out), `feedback-board migrate on an empty database: ${out.trim()}`);
  }
  await serve(url, async (base) => {
    await useBoard(base);
    // doctor against the running app: no check fails, the routes answer the board's 401,
    // and pg and postgres.js load the config in plain Node.js and reach the database.
    const status = doctor(base, url);
    if (variant !== "prisma") check(status.database === "ok", "feedback-board doctor: the database is at this release's schema version");
  });
  if (variant !== "prisma") {
    const out = runLogged(process.execPath, [cli, "migrate"], { DATABASE_URL: url });
    check(out.includes("nothing to do"), `feedback-board migrate after the server start: ${out.trim()}`);
    check(!out.includes("MODULE_TYPELESS_PACKAGE_JSON"), "feedback-board migrate logs no module type warning");
  }
}

// ---- Realistic apps ----

const ROOT_LAYOUT = `export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
`;

const MIGRATION_LOCK = '# Please do not edit this file manually\n# It should be added in your version-control system (e.g., Git)\nprovider = "postgresql"\n';

/** tsconfig.json of test/init-app with other path aliases. */
function tsconfigWith(paths) {
  const tsconfig = JSON.parse(read("tsconfig.json"));
  tsconfig.compilerOptions.paths = paths;
  write("tsconfig.json", `${JSON.stringify(tsconfig, null, 2)}\n`);
}

/** The app's own first migration, as `prisma migrate dev` would have written it before the board came. */
function appMigration(schema, migrationsDir) {
  const sql = run(bin("prisma"), ["migrate", "diff", "--from-empty", "--to-schema", schema, "--script"], { DATABASE_URL: NO_DB });
  write(`${migrationsDir}/20260101000000_init/migration.sql`, sql);
  write(`${migrationsDir}/migration_lock.toml`, MIGRATION_LOCK);
}

/** init's Prisma checks: Prisma chosen, the migration in `migrationsDir`, no instrumentation file. */
function checkPrismaInit(result, migrationsDir) {
  check(result.db === "prisma", "init chose Prisma");
  const migration = result.files.find((f) => f.path.endsWith("_feedback_board/migration.sql"));
  check(migration?.path.startsWith(`${migrationsDir}/`), `init wrote the board's Prisma migration in ${migrationsDir} (${migration?.path})`);
  check(!existsSync(join(dir, "instrumentation.ts")) && !existsSync(join(dir, "src", "instrumentation.ts")), "init wrote no instrumentation.ts");
}

/** The board's schema version in `url` against the one this release needs (from `feedback-board migration --check`). */
async function checkBoardVersion(url, when) {
  const out = JSON.parse(run(process.execPath, [cli, "migration", "--check", "--json"]));
  const [{ v }] = await query(url, "SELECT coalesce(max(version), 0) AS v FROM feedback_board.migrations");
  check(Number(v) === out.current, `${when}: the board's schema is at version ${v}, the one this release needs (${out.current})`);
}

/** Every migration folder recorded as applied and finished in _prisma_migrations. */
async function checkPrismaMigrations(url, migrationsDir, when) {
  const folders = readdirSync(join(dir, migrationsDir)).filter((name) => existsSync(join(dir, migrationsDir, name, "migration.sql")));
  const rows = await query(url, "SELECT migration_name, finished_at, rolled_back_at FROM _prisma_migrations");
  const done = rows.filter((r) => r.finished_at !== null && r.rolled_back_at === null).map((r) => r.migration_name);
  check(folders.every((f) => done.includes(f)) && rows.length === folders.length, `${when}: _prisma_migrations has all ${folders.length} migrations applied (${folders.join(", ")})`);
}

/**
 * Prisma's development loop on a database that has the board: migrate dev
 * after a model change, migrate dev again (nothing to do), migrate reset
 * --force. Prisma resets only the "public" schema and replays every migration,
 * the board's included, onto a feedback_board schema that survived: `cards`
 * is the number of board cards the database has before, and after, the reset.
 */
async function prismaReplay(url, { modelFile, migrationsDir, cards, extra = {} }) {
  write(modelFile, read(modelFile).replace(/(model User \{[^}]*)\}/, "$1  bio   String?\n}"));
  const dev = runLogged(bin("prisma"), ["migrate", "dev", "--name", "add_bio"], { DATABASE_URL: url, ...extra });
  const added = readdirSync(join(dir, migrationsDir)).find((name) => name.endsWith("_add_bio"));
  check(added !== undefined, `prisma migrate dev after a model change wrote ${migrationsDir}/${added}`);
  const sql = read(`${migrationsDir}/${added}/migration.sql`);
  check(/ADD COLUMN\s+"bio"/.test(sql) && !sql.includes("feedback_board"), "the new migration adds the column and leaves the board alone");
  check(!/drift/i.test(dev), "prisma migrate dev reported no drift");
  const again = runLogged(bin("prisma"), ["migrate", "dev"], { DATABASE_URL: url, ...extra });
  check(/already in sync/i.test(again), "prisma migrate dev again: already in sync");
  await checkPrismaMigrations(url, migrationsDir, "after migrate dev");

  // Prisma resets only "public": the board's schema and its rows survive (README, Prisma).
  // Its migrations rows keep their applied_at, so the replay ran onto the surviving schema.
  const board = "SELECT (SELECT count(*)::int FROM feedback_board.cards) AS cards, (SELECT json_agg(m ORDER BY version) FROM feedback_board.migrations m) AS migrations";
  const [before] = await query(url, board);
  check(before.cards === cards, `before migrate reset: the board has ${cards} card(s) (got ${before.cards})`);
  console.log("$ prisma migrate reset --force");
  const reset = spawnSync(bin("prisma"), ["migrate", "reset", "--force"], { cwd: dir, env: { ...env, DATABASE_URL: url, ...extra }, encoding: "utf8" });
  process.stdout.write(reset.stdout ?? "");
  process.stderr.write(reset.stderr ?? "");
  if (reset.status !== 0 && !process.env.CI && `${reset.stdout}${reset.stderr}`.includes("Prisma Migrate detected that it was invoked by")) {
    // Prisma refuses a reset when an AI agent runs it. CI (CI set) never skips.
    console.log("skip  prisma migrate reset: Prisma refuses it under an AI agent; CI runs it");
    return;
  }
  if (reset.status !== 0) throw new Error(`prisma migrate reset --force exited ${reset.status ?? reset.signal}`);
  check(true, "prisma migrate reset --force replayed every migration, the board's included");
  await checkPrismaMigrations(url, migrationsDir, "after migrate reset");
  await checkBoardVersion(url, "after migrate reset");
  const [after] = await query(url, board);
  check(after.cards === cards, `after migrate reset: the board's ${cards} card(s) survive (got ${after.cards})`);
  check(JSON.stringify(after.migrations) === JSON.stringify(before.migrations), "after migrate reset: feedback_board.migrations is unchanged, the replay ran onto the surviving schema");
  run(process.execPath, [cli, "migration", "--check"]);
  check(true, "feedback-board migration --check after the replay");
}

/** A Next.js app like nuro: src/, [locale], Auth.js v5 with a proxy login gate, Prisma 7 next to pg. */
async function nuroLike() {
  const variant = "prisma-nuro-like";
  resetApp([...CLIENTS.prisma, ...CLIENTS.pg, ...AUTH]);
  rmSync(join(dir, "app"), { recursive: true, force: true });
  tsconfigWith({ "@/*": ["./src/*"] });
  write("src/app/layout.tsx", ROOT_LAYOUT);
  write("src/app/[locale]/layout.tsx", `import { notFound } from "next/navigation";

const locales = ["en", "pt"];

export function generateStaticParams() {
  return locales.map((locale) => ({ locale }));
}

export default async function LocaleLayout({ children, params }: { children: React.ReactNode; params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  if (!locales.includes(locale)) notFound();
  return <div lang={locale}>{children}</div>;
}
`);
  write("src/app/[locale]/page.tsx", "export default function Home() {\n  return <main>Home</main>;\n}\n");
  write("src/app/[locale]/auth/page.tsx", "export default function SignIn() {\n  return <main>Sign in</main>;\n}\n");
  write("src/app/api/auth/[...nextauth]/route.ts", 'import { handlers } from "@/auth";\n\nexport const { GET, POST } = handlers;\n');
  const ownRoute = `// The app's own feedback endpoint, older than the board.
export async function GET() {
  return Response.json({ own: true });
}

export async function POST(request: Request) {
  const { message } = (await request.json()) as { message?: string };
  return Response.json({ received: Boolean(message) });
}
`;
  write("src/app/api/feedback/route.ts", ownRoute);
  write("src/auth.ts", `import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";

export const { handlers, auth, signIn, signOut } = NextAuth({
  providers: [
    Credentials({
      credentials: { email: {}, password: {} },
      // The test signs in with a session cookie it encodes itself, not through this form.
      authorize: async () => null,
    }),
  ],
  session: { strategy: "jwt" },
  pages: { signIn: "/en/auth" },
  callbacks: {
    session({ session, token }) {
      if (token.sub) session.user.id = token.sub;
      return session;
    },
  },
});
`);
  write("src/proxy.ts", `import { NextResponse } from "next/server";
import { auth } from "@/auth";

const locales = ["en", "pt"];

// The locale prefix and the login gate, as next-intl apps with Auth.js do. /api/ is not matched.
export default auth((request) => {
  const { pathname } = request.nextUrl;
  const locale = locales.find((l) => pathname === \`/\${l}\` || pathname.startsWith(\`/\${l}/\`));
  if (!locale) return NextResponse.redirect(new URL(\`/en\${pathname === "/" ? "" : pathname}\`, request.url));
  if (!request.auth && pathname !== \`/\${locale}/auth\`) return NextResponse.redirect(new URL(\`/\${locale}/auth\`, request.url));
  return NextResponse.next();
});

export const config = { matcher: ["/((?!api/|_next/static|_next/image|favicon.ico).*)"] };
`);
  write("src/lib/db.ts", `import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const prisma = globalForPrisma.prisma ?? new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;
`);
  write("prisma/schema.prisma", `generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = "postgresql"
}

model User {
  id    String  @id @default(cuid())
  email String  @unique
  name  String?
}
`);
  write("prisma.config.ts", `import { defineConfig } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  datasource: {
    url: process.env["DATABASE_URL"]!,
  },
});
`);
  appMigration("prisma/schema.prisma", "prisma/migrations");
  run(bin("prisma"), ["generate"], { DATABASE_URL: NO_DB });

  const result = init();
  checkPrismaInit(result, "prisma/migrations");
  const config = read("src/lib/feedback-board.ts");
  check(result.getUser === "written" && !config.includes(STUB_MARKER), "init wrote getUser in (no stub)");
  check(config.includes('await import("@/auth")'), "getUser imports src/auth.ts through the @/ alias, inside getUser");
  check(config.includes("src/lib/db.ts"), "the config names the app's PrismaClient in src/lib/db.ts");
  check(result.component.path === "src/components/feedback-board.tsx", `init wrote the component (${result.component.path})`);
  check(result.page.path === "src/app/[locale]/feedback/page.tsx", `init suggests the page under [locale] (${result.page.path})`);
  check(read("src/app/api/feedback/route.ts") === ownRoute, "the app's own app/api/feedback/route.ts is untouched");
  write(result.page.path, result.page.content);

  run(bin("tsc"), ["--noEmit", "-p", "tsconfig.json"]);
  check(true, "tsc --noEmit");
  runLogged(bin("next"), ["build"], { DATABASE_URL: NO_DB });
  check(true, "next build with no database reachable");
  run(process.execPath, [cli, "migration", "--check"]);
  check(true, "feedback-board migration --check");

  if (!dbUrl) {
    console.log("skip  serving the app: TEST_DATABASE_URL is not set");
    return;
  }
  const url = await freshDatabase(`fb_init_${variant.replaceAll("-", "_")}`);
  run(bin("prisma"), ["migrate", "deploy"], { DATABASE_URL: url });
  await checkPrismaMigrations(url, "prisma/migrations", "prisma migrate deploy");
  await checkBoardVersion(url, "prisma migrate deploy");

  // A real Auth.js session: the JWT cookie Auth.js itself would set after sign-in.
  const secret = randomBytes(32).toString("base64url");
  const { encode } = await import(pathToFileURL(join(dir, "node_modules", "@auth", "core", "jwt.js")).href);
  const cookieName = "authjs.session-token";
  const token = await encode({ token: { sub: "alice", name: "Alice", email: "alice@example.com" }, secret, salt: cookieName });
  await serve(url, async (base) => {
    await useBoard(base, { user: { cookie: `${cookieName}=${token}` }, page: "/en/feedback" });
    const own = await fetch(`${base}/api/feedback`);
    check(own.status === 200 && (await own.json()).own === true, "GET /api/feedback is still the app's own route");
    const status = doctor(base, url);
    // prisma-client-js loads in plain Node.js, so doctor reaches the database through the config.
    check(status.getUser === "ok" && status.migration === "ok" && status.database === "ok", `feedback-board doctor: getUser ${status.getUser}, migration ${status.migration}, database ${status.database}`);
  }, { AUTH_SECRET: secret, AUTH_TRUST_HOST: "true" });

  await prismaReplay(url, { modelFile: "prisma/schema.prisma", migrationsDir: "prisma/migrations", cards: 1 });
}

/** The Prisma schema split in prisma/schema/ (path in prisma.config.ts), a "~/" alias, Auth.js in src/server/auth/index.ts. */
async function schemaFolder() {
  const variant = "prisma-schema-folder";
  resetApp([...CLIENTS.prisma, ...AUTH]);
  rmSync(join(dir, "app"), { recursive: true, force: true });
  tsconfigWith({ "~/*": ["./src/*"] });
  write("src/app/layout.tsx", ROOT_LAYOUT);
  write("src/app/(dashboard)/layout.tsx", "export default function DashboardLayout({ children }: { children: React.ReactNode }) {\n  return <section>{children}</section>;\n}\n");
  write("src/app/(dashboard)/page.tsx", "export default function Home() {\n  return <main>Home</main>;\n}\n");
  write("src/app/(marketing)/about/page.tsx", "export default function About() {\n  return <main>About</main>;\n}\n");
  write("src/app/api/auth/[...nextauth]/route.ts", 'import { handlers } from "~/server/auth";\n\nexport const { GET, POST } = handlers;\n');
  write("src/server/auth/config.ts", `import type { NextAuthConfig } from "next-auth";

export const authConfig = {
  providers: [],
  callbacks: {
    session: ({ session, token }) => ({ ...session, user: { ...session.user, id: token.sub ?? "" } }),
  },
} satisfies NextAuthConfig;
`);
  write("src/server/auth/index.ts", `import NextAuth from "next-auth";
import { cache } from "react";

import { authConfig } from "./config";

const { auth: uncachedAuth, handlers, signIn, signOut } = NextAuth(authConfig);

const auth = cache(uncachedAuth);

export { auth, handlers, signIn, signOut };
`);
  write("prisma/schema/schema.prisma", `generator client {
  provider = "prisma-client"
  output   = "../../generated/prisma"
}

datasource db {
  provider = "postgresql"
}
`);
  write("prisma/schema/user.prisma", `model User {
  id    String  @id @default(cuid())
  email String  @unique
  name  String?
}
`);
  write("prisma.config.ts", `import path from "node:path";
import { defineConfig } from "prisma/config";

export default defineConfig({
  schema: path.join("prisma", "schema"),
  datasource: {
    url: process.env.DATABASE_URL!,
    shadowDatabaseUrl: process.env.SHADOW_DATABASE_URL,
  },
});
`);
  appMigration("prisma/schema", "prisma/schema/migrations");
  run(bin("prisma"), ["generate"], { DATABASE_URL: NO_DB });

  const result = init();
  checkPrismaInit(result, "prisma/schema/migrations");
  const config = read("src/lib/feedback-board.ts");
  check(result.getUser === "written" && !config.includes(STUB_MARKER), "init wrote getUser in (no stub)");
  check(config.includes('await import("~/server/auth")'), "getUser imports src/server/auth/index.ts through the ~/ alias");
  check(config.includes('from "../../generated/prisma/client"'), "the config imports the client from the generator's output");
  check(result.page.path === "src/app/feedback/page.tsx", `init suggests src/app/feedback/page.tsx, route groups are no segment (${result.page.path})`);
  write(result.page.path, result.page.content);
  run(bin("tsc"), ["--noEmit", "-p", "tsconfig.json"]);
  check(true, "tsc --noEmit");
  run(process.execPath, [cli, "migration", "--check"]);
  check(true, "feedback-board migration --check");

  if (!dbUrl) {
    console.log("skip  the database steps: TEST_DATABASE_URL is not set");
    return;
  }
  const name = `fb_init_${variant.replaceAll("-", "_")}`;
  const url = await freshDatabase(name);
  // A shadow database of its own (shadowDatabaseUrl), which Prisma reuses across runs.
  const shadow = { SHADOW_DATABASE_URL: await freshDatabase(`${name}_shadow`) };
  run(bin("prisma"), ["migrate", "deploy"], { DATABASE_URL: url, ...shadow });
  await checkPrismaMigrations(url, "prisma/schema/migrations", "prisma migrate deploy");
  await checkBoardVersion(url, "prisma migrate deploy");
  await prismaReplay(url, { modelFile: "prisma/schema/user.prisma", migrationsDir: "prisma/schema/migrations", cards: 0, extra: shadow });
}

/** An existing app/api/feedback/[id] route: Next.js refuses [...path] next to it, so init stops. */
function routeConflict() {
  resetApp(CLIENTS.pg);
  write("app/api/feedback/[id]/route.ts", `export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return Response.json({ id });
}
`);
  const before = snapshot();
  console.log(`$ ${cli} init --json`);
  const r = spawnSync(process.execPath, [cli, "init", "--json"], { cwd: dir, env, encoding: "utf8" });
  process.stdout.write(r.stdout ?? "");
  process.stderr.write(r.stderr ?? "");
  const out = JSON.parse(r.stdout);
  check(r.status === 3 && out.error?.code === "route_conflict", `init exits 3 with route_conflict (got ${r.status} ${out.error?.code})`);
  check(out.conflicts?.includes("app/api/feedback/[id]"), "init names app/api/feedback/[id]");
  check(snapshot() === before, "init wrote nothing");
}

try {
  cpSync(app, dir, { recursive: true, filter: (src) => !/node_modules|\.next/.test(src) });
  run("npm", ["ci", "--no-audit", "--no-fund"]);
  run("npm", ["install", "--no-save", "--no-audit", "--no-fund", tarball]);

  const timings = [];
  for (const variant of variants) {
    console.log(`\n== ${variant} ==`);
    const start = Date.now();
    if (variant === "prisma-nuro-like") await nuroLike();
    else if (variant === "prisma-schema-folder") await schemaFolder();
    else if (variant === "route-conflict") routeConflict();
    else await classic(variant);
    timings.push(`${variant} ${Math.round((Date.now() - start) / 1000)} s`);
  }
  console.log(`\nok    init apps: ${timings.join(", ")}`);
} finally {
  if (databases.length > 0) {
    const pg = await pgModule();
    const admin = new pg.Client({ connectionString: dbUrl });
    await admin.connect();
    for (const name of databases) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch((error) => console.error(`could not drop ${name}: ${error.message}`));
    await admin.end();
  }
  rmSync(dir, { recursive: true, force: true });
}
