#!/usr/bin/env node
// Shipped migrations never change (FB-0002, D21). migrations.lock.json holds a
// hash of every migration's name and SQL; CI fails when a locked migration no
// longer hashes the same.
//
//   node scripts/check-migrations-lock.mjs [--base <ref>]
//     every locked migration still exists and hashes the same; versions run
//     1, 2, 3, ... with no gap; every migration in src/migrations.ts is locked;
//     with --base, no entry of the base branch's lock was changed or removed
//     (so editing a migration and its lock line together still fails);
//     from version FORWARD_ONLY_FROM on, no statement drops a schema, table or
//     column, truncates, renames anything or changes a column's type, unless it carries
//     "-- allow-destructive: <why>" (docs/agents/migrations.md).
//
//   node scripts/check-migrations-lock.mjs --update [--release]
//     adds the hash of every migration not locked yet (never rewrites one);
//     --release also records package.json's version -> highest migration in
//     `releases` (run by `npm run version-packages` in the Version packages PR).
//
// The migrations are read from src/ (bundled in memory with esbuild), never
// from a possibly stale dist/.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

export const LOCK_FILE = "migrations.lock.json";
/** Stands in for the host's schema name, so the hash covers the SQL text only. */
const SCHEMA = "<schema>";

export const key = (version) => String(version).padStart(4, "0");

/** sha256 of the migration's name and its statements, as `migrate()` would run them. */
export function hashMigration(m) {
  const text = [m.name, ...m.up(SCHEMA)].join("\n;\n");
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

/** The MIGRATIONS array of src/migrations.ts. */
export async function loadMigrations(entry = "src/migrations.ts") {
  const result = await build({ entryPoints: [entry], bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent" });
  const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].contents).toString("base64")}`;
  return (await import(url)).MIGRATIONS;
}

/**
 * From this version on a migration only adds, so an app rolled back to an
 * older board release keeps working on the newer schema. Versions 1 to 9
 * shipped before the rule (8 renames a column).
 */
export const FORWARD_ONLY_FROM = 10;

/** What older board code cannot survive. Matched on the statement without its -- comments. */
const DESTRUCTIVE = [
  ["DROP TABLE", /\bDROP\s+TABLE\b/i],
  ["DROP COLUMN", /\bDROP\s+COLUMN\b/i],
  // ALTER TABLE t DROP c: COLUMN is optional in Postgres.
  ["DROP COLUMN", /\bALTER\s+TABLE\b[\s\S]*\bDROP\s+(?!COLUMN\b|CONSTRAINT\b|DEFAULT\b|NOT\s+NULL\b|EXPRESSION\b|IDENTITY\b)[\w"]/i],
  ["RENAME", /\bRENAME\b/i],
  ["ALTER COLUMN ... TYPE", /\bALTER\s+(?:COLUMN\s+)?(?!TABLE\b|COLUMN\b)[\w"]+\s+(?:SET\s+DATA\s+)?TYPE\b/i],
  ["DROP SCHEMA", /\bDROP\s+SCHEMA\b/i],
  ["TRUNCATE", /\bTRUNCATE\b/i],
];

/** The marker that allows one destructive statement; the reason needs at least 10 characters. */
export const ALLOW_DESTRUCTIVE = /--\s*allow-destructive:\s*\S.{9,}/;

/** Destructive statements in migrations from FORWARD_ONLY_FROM on that lack the marker. */
export function checkForwardOnly(migrations, from = FORWARD_ONLY_FROM) {
  const problems = [];
  for (const m of migrations) {
    if (m.version < from) continue;
    m.up(SCHEMA).forEach((statement, i) => {
      if (ALLOW_DESTRUCTIVE.test(statement)) return;
      const code = statement.replace(/--.*$/gm, "");
      const hit = DESTRUCTIVE.find(([, pattern]) => pattern.test(code));
      if (hit) {
        problems.push(
          `migration ${key(m.version)} statement ${i + 1} uses ${hit[0]}; board migrations only add, so an app rolled back to an older ` +
            `board release keeps working (docs/agents/migrations.md). If it cannot be avoided, add "-- allow-destructive: <why>" to the statement`,
        );
      }
    });
  }
  return problems;
}

/** Problems with `lock` against the migrations in code and, if given, the base branch's lock. */
export function checkLock({ lock, migrations, baseLock }) {
  const problems = checkForwardOnly(migrations);
  const hashes = new Map(migrations.map((m) => [key(m.version), hashMigration(m)]));
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) problems.push(`migration versions must run 1, 2, 3, ... without gaps; position ${i + 1} has version ${m.version}`);
  });
  for (const [k, locked] of Object.entries(lock.migrations ?? {})) {
    const now = hashes.get(k);
    if (!now) problems.push(`migration ${k} is locked but no longer in src/migrations.ts; shipped migrations are never removed`);
    else if (now !== locked) problems.push(`migration ${k} was edited after it shipped (locked ${locked}, now ${now}); add a new migration instead`);
  }
  for (const k of hashes.keys()) {
    if (!(k in (lock.migrations ?? {}))) problems.push(`migration ${k} is not in ${LOCK_FILE}: run npm run migrations:lock and commit it`);
  }
  for (const [version, k] of Object.entries(lock.releases ?? {})) {
    if (!(k in (lock.migrations ?? {}))) problems.push(`release ${version} names migration ${k}, which is not locked`);
  }
  if (baseLock) {
    for (const [k, hash] of Object.entries(baseLock.migrations ?? {})) {
      if (lock.migrations?.[k] !== hash) problems.push(`the lock entry of shipped migration ${k} was changed or removed; it must stay as on the base branch`);
    }
    for (const [version, k] of Object.entries(baseLock.releases ?? {})) {
      if (lock.releases?.[version] !== k) problems.push(`the lock entry of release ${version} was changed or removed; it must stay as on the base branch`);
    }
  }
  return problems;
}

/** `lock` plus every unlocked migration and, with `release`, that version -> highest migration. */
export function updateLock(lock, migrations, release) {
  const next = { migrations: { ...(lock.migrations ?? {}) }, releases: { ...(lock.releases ?? {}) } };
  for (const m of migrations) next.migrations[key(m.version)] ??= hashMigration(m);
  if (release) {
    const highest = key(Math.max(0, ...migrations.map((m) => m.version)));
    if (next.releases[release] && next.releases[release] !== highest) {
      throw new Error(`release ${release} is already locked at migration ${next.releases[release]}`);
    }
    next.releases[release] = highest;
  }
  return next;
}

const readLock = () => (existsSync(LOCK_FILE) ? JSON.parse(readFileSync(LOCK_FILE, "utf8")) : { migrations: {}, releases: {} });

function baseLockAt(ref) {
  try {
    return JSON.parse(execFileSync("git", ["show", `${ref}:${LOCK_FILE}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
  } catch {
    return null; // no lock on the base branch yet
  }
}

async function main(args) {
  const migrations = await loadMigrations();
  if (args.includes("--update")) {
    const release = args.includes("--release") ? JSON.parse(readFileSync("package.json", "utf8")).version : undefined;
    const lock = updateLock(readLock(), migrations, release);
    writeFileSync(LOCK_FILE, `${JSON.stringify(lock, null, 2)}\n`);
  }
  const baseIdx = args.indexOf("--base");
  const baseLock = baseIdx >= 0 ? baseLockAt(args[baseIdx + 1]) : null;
  const problems = checkLock({ lock: readLock(), migrations, baseLock });
  if (problems.length) {
    for (const p of problems) console.error(`check-migrations-lock: ${p}`);
    process.exit(1);
  }
  console.log(`check-migrations-lock: ok (${migrations.length} migration(s) locked${baseLock ? ", base lock unchanged" : ""})`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main(process.argv.slice(2));
