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
// Usage: node scripts/init-apps.mjs <tarball.tgz> [pg|postgres|prisma ...]
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const tarball = process.argv[2] && resolve(process.argv[2]);
if (!tarball) {
  console.error("usage: node scripts/init-apps.mjs <tarball.tgz> [pg|postgres|prisma ...]");
  process.exit(2);
}
const variants = process.argv.length > 3 ? process.argv.slice(3) : ["pg", "postgres", "prisma"];
const dbUrl = process.env.TEST_DATABASE_URL;
// Nothing listens on port 1: a build that touched the database would fail.
const NO_DB = "postgres://127.0.0.1:1/unreachable";
const PORT = 3417;
const CLIENTS = { pg: ["pg", "@types/pg"], postgres: ["postgres"], prisma: ["@prisma/client", "@prisma/adapter-pg", "prisma"] };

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

/** A fresh database per client on the TEST_DATABASE_URL server; returns its URL. */
async function freshDatabase(name) {
  const { default: pg } = await import(join(dir, "node_modules", "pg", "lib", "index.js"));
  const admin = new pg.Client({ connectionString: dbUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(dbUrl);
  url.pathname = `/${name}`;
  return url.href;
}

async function serve(url, fn) {
  const server = spawn(bin("next"), ["start", "-H", "127.0.0.1", "-p", String(PORT)], { cwd: dir, env: { ...env, DATABASE_URL: url }, stdio: ["ignore", "inherit", "inherit"] });
  try {
    const base = `http://127.0.0.1:${PORT}`;
    for (let i = 0; ; i++) {
      try {
        await fetch(base);
        break;
      } catch (error) {
        if (i > 120) throw error;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    await fn(base);
  } finally {
    server.kill();
  }
}

async function useBoard(base) {
  const user = { "x-test-user": "alice" };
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
  const page = await fetch(`${base}/feedback`);
  check(page.status === 200 && (await page.text()).includes("<feedback-board"), "GET /feedback renders <feedback-board>");
}

try {
  cpSync(app, dir, { recursive: true, filter: (src) => !/node_modules|\.next/.test(src) });
  run("npm", ["ci", "--no-audit", "--no-fund"]);
  run("npm", ["install", "--no-save", "--no-audit", "--no-fund", tarball]);
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const all = Object.values(CLIENTS).flat();

  for (const variant of variants) {
    console.log(`\n== ${variant} ==`);
    for (const p of ["lib", "components", "app/api", "app/feedback", "instrumentation.ts", "prisma", "prisma.config.ts", "generated", ".next", ".env.example", "next-env.d.ts", "tsconfig.tsbuildinfo"]) {
      rmSync(join(dir, p), { recursive: true, force: true });
    }
    // The app as a host with only this client: init reads package.json.
    const only = (deps) => Object.fromEntries(Object.entries(deps).filter(([name]) => !all.includes(name) || CLIENTS[variant].includes(name)));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ ...pkg, dependencies: only(pkg.dependencies), devDependencies: only(pkg.devDependencies) }, null, 2));
    if (variant === "prisma") {
      mkdirSync(join(dir, "prisma"));
      writeFileSync(join(dir, "prisma", "schema.prisma"), 'generator client {\n  provider = "prisma-client"\n  output   = "../generated/prisma"\n}\n\ndatasource db {\n  provider = "postgresql"\n}\n');
      writeFileSync(join(dir, "prisma.config.ts"), 'import { defineConfig, env } from "prisma/config";\n\nexport default defineConfig({ schema: "prisma/schema.prisma", datasource: { url: env("DATABASE_URL") } });\n');
      run(bin("prisma"), ["generate"], { DATABASE_URL: NO_DB });
    }

    const result = JSON.parse(run(process.execPath, [cli, "init", "--json"]));
    check(result.written === true && result.db === variant, `init wrote ${result.files.map((f) => f.path).join(", ")}`);
    for (const f of result.files) check(existsSync(join(dir, f.path)), `${f.path} exists`);
    check(existsSync(join(dir, "instrumentation.ts")) === (variant !== "prisma"), "instrumentation.ts only for pg and postgres.js");

    // The printed steps: fill in getUser as the recipes do (the auth module
    // imported inside getUser through the "@/" alias), add the suggested page.
    const configPath = join(dir, "lib", "feedback-board.ts");
    const config = readFileSync(configPath, "utf8");
    const stub = /return null; \/\/ TODO\(feedback-board\)[^\n]*/;
    check(stub.test(config), "the config has the getUser stub");
    check(result.getUser === "stub" && result.component.path === "components/feedback-board.tsx", "the app has no auth library: getUser is the stub; the component is written");
    check(/await import\("@\/auth"\)/.test(config), "the Auth.js recipe imports inside getUser");
    writeFileSync(join(dir, "lib", "test-auth.ts"), 'export const testUser = (request: Request) => request.headers.get("x-test-user");\n');
    writeFileSync(configPath, config.replace(stub, 'const { testUser } = await import("@/lib/test-auth");\n    const id = testUser(request);\n    return id ? { id } : null;'));
    mkdirSync(join(dir, result.page.path, ".."), { recursive: true });
    writeFileSync(join(dir, result.page.path), result.page.content);

    run(bin("tsc"), ["--noEmit", "-p", "tsconfig.json"]);
    check(true, "tsc --noEmit");
    // instrumentation.ts logs a failed migrate() instead of throwing, so the build log is checked too.
    const build = runLogged(bin("next"), ["build"], { DATABASE_URL: NO_DB });
    check(!build.includes("feedback-board: migrate() failed"), "next build with no database reachable, no migrate() attempt in its log");

    if (!dbUrl) {
      console.log("skip  serving the app: TEST_DATABASE_URL is not set");
      continue;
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
      console.log(`$ ${cli} doctor --json --url ${base}/api/feedback`);
      const r = spawnSync(process.execPath, [cli, "doctor", "--json", "--url", `${base}/api/feedback`], { cwd: dir, env: { ...env, DATABASE_URL: url }, encoding: "utf8" });
      process.stdout.write(r.stdout ?? "");
      process.stderr.write(r.stderr ?? "");
      const report = JSON.parse(r.stdout);
      const status = Object.fromEntries(report.checks.map((c) => [c.name, c.status]));
      check(r.status === 0 && report.ok, `feedback-board doctor: no check failed (${report.checks.map((c) => `${c.name} ${c.status}`).join(", ")})`);
      check(status.routes === "ok", "feedback-board doctor: the routes answer the board's 401");
      if (variant !== "prisma") check(status.database === "ok", "feedback-board doctor: the database is at this release's schema version");
    });
    if (variant !== "prisma") {
      const out = runLogged(process.execPath, [cli, "migrate"], { DATABASE_URL: url });
      check(out.includes("nothing to do"), `feedback-board migrate after the server start: ${out.trim()}`);
      check(!out.includes("MODULE_TYPELESS_PACKAGE_JSON"), "feedback-board migrate logs no module type warning");
    }
  }
  console.log(`\nok    init apps: ${variants.join(", ")}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
