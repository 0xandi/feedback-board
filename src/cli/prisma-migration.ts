/**
 * `feedback-board migration`: the upgrade path for Prisma hosts, who keep the
 * board's schema in Prisma migrations instead of running `migrate()`. It finds
 * the board migrations in the Prisma migrations folder (the ones that record
 * versions in `<schema>.migrations`, as `schemaSql()` output does, or carry the
 * header init writes), and when this release has newer schema versions it
 * writes the next migration with `schemaSql(schema, covered)`. Offline: it reads
 * and writes files only, never the database.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { schemaSql, SCHEMA_VERSION } from "../migrations.js";
import { prismaMigrationsDir, type InitResult } from "./init.js";
import { UsageError } from "./keys.js";

export interface BoardMigration {
  /** Folder name inside the migrations folder. */
  folder: string;
  schema: string;
  /** Highest board schema version the folder records. */
  version: number;
}

/** The insert `schemaSql()` emits for every version (also in releases before the guarded form). */
const RECORD = /INSERT INTO ([a-z_][a-z0-9_]*)\.migrations \(version, name\) VALUES \((\d+),/g;
/** The header of a migration init or this command wrote. */
const HEADER = /^-- Written by `feedback-board (?:init|migration)`/m;
/** init's header names the version: "at board schema version 9". */
const HEADER_VERSION = /at board schema version (\d+)/;
const CONFIG_FILES = ["prisma.config.ts", "prisma.config.mts", "prisma.config.cts", "prisma.config.js", "prisma.config.mjs", "prisma.config.cjs"];

const isDir = (path: string) => existsSync(path) && statSync(path).isDirectory();
const stamp = (now: Date) => now.toISOString().replace(/\D/g, "").slice(0, 14);
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/**
 * The migrations folder, relative to `root`: where init puts its migration
 * (`migrations.path` of prisma.config, else next to the schema), else
 * `migrations.path` as a plain string, else prisma/migrations.
 */
export function migrationsDir(root: string): string {
  const fromInit = prismaMigrationsDir(root);
  if (fromInit) return fromInit;
  const config = CONFIG_FILES.find((name) => existsSync(join(root, name)));
  const text = config ? readFileSync(join(root, config), "utf8") : "";
  const path = /\bmigrations\s*:\s*\{[^}]*?\bpath\s*:\s*["'`]([^"'`]+)["'`]/.exec(text)?.[1];
  return (path ?? "prisma/migrations").replace(/^\.\//, "").replace(/\/+$/, "");
}

/** The board migrations among `migration.sql` files in `dir`, in folder order. */
export function findBoardMigrations(dir: string): BoardMigration[] {
  const found: BoardMigration[] = [];
  for (const folder of readdirSync(dir).sort()) {
    const file = join(dir, folder, "migration.sql");
    if (!isDir(join(dir, folder)) || !existsSync(file)) continue;
    const text = readFileSync(file, "utf8");
    const records = [...text.matchAll(RECORD)];
    if (records.length > 0) {
      for (const schema of new Set(records.map((r) => r[1]!))) {
        const version = Math.max(...records.filter((r) => r[1] === schema).map((r) => Number(r[2])));
        found.push({ folder, schema, version });
      }
      continue;
    }
    const header = HEADER.test(text) ? HEADER_VERSION.exec(text) : null;
    if (header) found.push({ folder, schema: "feedback_board", version: Number(header[1]) });
  }
  return found;
}

/** Where one schema's board migrations stand. */
interface SchemaState {
  schema: string;
  /** Highest board schema version its migrations cover. */
  covered: number;
  upToDate: boolean;
  migrations: { folder: string; version: number }[];
}

function migrationFile(behind: SchemaState[]): string {
  const from = behind.map((s) => `${s.schema} from board schema version ${s.covered} to ${SCHEMA_VERSION}`);
  return `-- Written by \`feedback-board migration\`: the feedback board's schema ${from.join(", schema ")}.
-- Each version runs only when the schema's migrations table does not record it yet.
-- After updating feedback-board, run npx feedback-board migration again.
${behind.flatMap((s) => schemaSql(s.schema, s.covered)).join(";\n\n")};
`;
}

/**
 * Runs `feedback-board migration`. Each board schema found (a host may run
 * several boards with the `schema` option) is compared on its own; one new
 * migration covers every schema that is behind. Exit codes: 0 written, up to
 * date or dry run; 1 no migrations folder or no board migration in it; 3 with
 * --check when a board migration is missing, or when the target folder exists.
 */
export function runMigration(root: string, options: { dryRun: boolean; check: boolean; json: boolean; now: Date }): InitResult {
  const dir = migrationsDir(root);
  if (!isDir(join(root, dir))) {
    throw new UsageError(
      `No Prisma migrations folder (${dir}). Run this in your app's folder. Without Prisma migrations, ` +
        `the board migrates itself: board.api.migrate() or npx feedback-board migrate`,
    );
  }
  const migrations = findBoardMigrations(join(root, dir));
  if (migrations.length === 0) {
    throw new UsageError(
      `No board migration in ${dir}: no migration.sql records board schema versions. ` +
        `npx feedback-board init writes the first one (or paste schemaSql() into a new migration)`,
    );
  }
  const states: SchemaState[] = [...new Set(migrations.map((m) => m.schema))].map((schema) => {
    const own = migrations.filter((m) => m.schema === schema);
    const covered = Math.max(...own.map((m) => m.version));
    return { schema, covered, upToDate: covered >= SCHEMA_VERSION, migrations: own.map(({ folder, version }) => ({ folder, version })) };
  });
  const several = states.length > 1;
  const cover = (s: SchemaState) => `The board migrations in ${dir}${several ? ` for schema ${s.schema}` : ""} cover board schema version ${s.covered}`;
  const behind = states.filter((s) => !s.upToDate);
  const path = behind.length > 0 ? `${dir}/${stamp(options.now)}_feedback_board_v${SCHEMA_VERSION}/migration.sql` : null;
  const summary = { dir, schemas: states, current: SCHEMA_VERSION, upToDate: behind.length === 0 };
  const current = states
    .filter((s) => s.upToDate)
    .map((s) =>
      s.covered === SCHEMA_VERSION
        ? `${cover(s)}, the version of this feedback-board: nothing to write.`
        : `${cover(s)}, newer than this feedback-board (${SCHEMA_VERSION}): nothing to write. Update feedback-board.`,
    );

  if (behind.length === 0) {
    return { code: 0, output: options.json ? json({ ...summary, written: false }) : `${current.join("\n")}\n` };
  }

  const missing = behind.map((s) => `${cover(s)}; this feedback-board needs ${SCHEMA_VERSION}.`);
  if (options.check) {
    const message = `${missing.join("\n")}\nRun npx feedback-board migration and commit the new migration.`;
    return { code: 3, output: options.json ? json({ error: { code: "migration_missing", message }, ...summary, written: false }) : `${message}\n` };
  }
  if (existsSync(join(root, dirname(path!)))) {
    const message = `${dirname(path!)} exists already, so nothing was written. Run the command again in a second.`;
    return { code: 3, output: options.json ? json({ error: { code: "conflict", message }, ...summary, written: false }) : `${message}\n` };
  }
  if (!options.dryRun) {
    mkdirSync(join(root, dirname(path!)), { recursive: true });
    writeFileSync(join(root, path!), migrationFile(behind), { flag: "wx" });
  }
  if (options.json) return { code: 0, output: json({ ...summary, written: !options.dryRun, dryRun: options.dryRun, path }) };
  const lines = options.dryRun
    ? [...missing, `Dry run: nothing written. Would write ${path}.`]
    : [...missing, `wrote  ${path}`, "", "Commit it; npx prisma migrate deploy applies it (development: npx prisma migrate dev)."];
  return { code: 0, output: `${lines.join("\n")}\n` };
}
