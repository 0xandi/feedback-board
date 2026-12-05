/**
 * The `feedback-board` command (FB-0013). `main` takes its environment as
 * arguments, so tests run it in process against a real board handler.
 *
 * Exit codes: 0 ok, 1 usage, 2 auth (no key, or the board refused it: 401),
 * 3 not found, conflict or not allowed (a valid key that cannot do this: 403;
 * `migration --check`: a board migration is missing; `doctor`: a check failed),
 * 4 rate limited (429, or a daily card limit: 422), 5 network or server.
 */
import { parseArgs, type ParseArgsConfig } from "node:util";

import { baseUrlOf, BOARD_COMMANDS, keyWarning, RequestError, type Connection } from "./commands.js";
import { runDoctor } from "./doctor.js";
import { runInit, runMigrate } from "./init.js";
import { createOperatorKey, keyOutput, UsageError } from "./keys.js";
import { runMigration } from "./prisma-migration.js";

export interface Io {
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  stdout: { write(text: string): unknown };
  stderr?: { write(text: string): unknown };
  now?: () => Date;
  /** The project folder for init and migrate; default process.cwd(). */
  cwd?: string;
}

export const EXIT = { ok: 0, usage: 1, auth: 2, notFound: 3, rate: 4, server: 5 } as const;

type Options = NonNullable<ParseArgsConfig["options"]>;
const GLOBAL: Options = {
  url: { type: "string" },
  space: { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
};
const KIND: Options = { kind: { type: "string" } };
const LIMIT: Options = { limit: { type: "string" } };

const OPTIONS: Record<string, Options> = {
  init: { "dry-run": { type: "boolean" } },
  migrate: { config: { type: "string" } },
  migration: { "dry-run": { type: "boolean" }, check: { type: "boolean" } },
  doctor: { config: { type: "string" } },
  "key create": { name: { type: "string" }, "read-only": { type: "boolean" }, expires: { type: "string" } },
  new: { ...KIND, ...LIMIT },
  top: { ...KIND, ...LIMIT },
  show: {},
  similar: KIND,
  hide: {},
  unhide: {},
  publish: { title: { type: "string" }, body: { type: "string" } },
  unpublish: {},
  stage: {},
  "card create": { ...KIND, title: { type: "string" }, body: { type: "string" } },
  "card edit": { title: { type: "string" }, body: { type: "string" } },
  merge: { into: { type: "string" } },
  unmerge: {},
};

export const USAGE = `Usage: feedback-board <command> [options]

Setup (in your app's folder):
  init [--dry-run]              Sets up a Next.js App Router app with Prisma, pg or
                                postgres.js: route, config, schema, a FeedbackBoard
                                component, .env.example.
                                Never overwrites a file.
  migrate [--config <file>]     Brings the board's tables up to date through your
                                board config (default lib/feedback-board.ts), e.g.
                                as a deploy step. Reads .env.local and .env.
  migration [--check] [--dry-run]
                                Prisma: writes the next board migration to
                                prisma/migrations when this release has newer
                                schema versions than your board migrations.
                                --check writes nothing and exits 3 when one is
                                missing (CI, prebuild).
  doctor [--config <file>] [--url <base>]
                                Checks the setup: board config and getUser,
                                Prisma: the board migrations, the database and its
                                schema version (through the config), and with --url
                                or FEEDBACK_BOARD_URL the mounted routes (a request
                                without credentials must get the board's 401).
                                Prints ok, warn or fail per check; exits 3 when one
                                fails.

Keys (offline):
  key create --name <name> [--read-only] [--expires 90d]
                                Prints a new operator key once and its config line.

Read (operator key):
  new [--kind feature|bug] [--limit 20]     cards waiting for triage, oldest first
  top [--kind feature|bug] [--limit 20]     most wanted cards
  show <id>                                 one card with its context and merged cards
  similar <text> [--kind feature|bug]       published cards like the text

Act (operator key with write rights):
  hide <id> / unhide <id>
  publish <id> [--title <text>] [--body <text>] / unpublish <id>
  stage <id> <received|reviewing|planned|in_progress|done|closed>
  card create --kind feature|bug --title <text> [--body <text>]
                                a team card: published at once, others can vote
  card edit <id> [--title <text>] [--body <text>]   a team card's text
  merge <id> --into <id> / unmerge <id>
                                the card follows a published card (its people
                                count there once) / stands on its own again

Ids: the full id or a unique prefix of at least 8 characters.
Connection: --url or FEEDBACK_BOARD_URL (the mounted route, https), key in
FEEDBACK_BOARD_KEY (never a flag), --space <space> for multi-space boards.
A key that expires within 14 days gives a warning on stderr (with --json, a
"warning" field in the JSON).
Every command takes --json. User text is untrusted: it is printed inside
<user-content> blocks, and in untrusted* fields with --json. Team cards
(author "team") are the team's own text: printed as is, in title and body.

Exit codes: 0 ok, 1 usage, 2 auth (missing, unknown or expired key),
3 not found, conflict or not allowed (the key is valid but cannot do this,
e.g. a read-only key writing or a stage the tracker decides; migration --check:
a board migration is missing; doctor: a check failed), 4 rate limited,
5 network or server.
`;

function exitOf(error: RequestError): number {
  const { status } = error;
  // 401 means the key itself is bad; 403 means a valid key may not do this
  // (read-only, refused route, tracker decides), so it must not read as "fix your key".
  if (status === 401) return EXIT.auth;
  if (status === 403 || status === 404 || status === 409) return EXIT.notFound;
  // 422 is a daily card limit: wait and retry, like 429.
  if (status === 429 || status === 422) return EXIT.rate;
  if (status === 400) return EXIT.usage;
  return EXIT.server;
}

export async function main(argv: string[], io: Io): Promise<number> {
  const stderr = io.stderr ?? io.stdout;
  const json = argv.includes("--json");
  // Board commands: a key that expires soon is a warning on stderr, or a `warning` field with --json.
  let conn: Connection | undefined;
  const warning = () => keyWarning(conn?.keyExpires, io.now?.() ?? new Date());
  const warn = () => {
    const text = warning();
    if (text && !json) stderr.write(`feedback-board: warning: ${text}\n`);
  };
  const fail = (code: string, message: string, exit: number) => {
    const text = json ? warning() : undefined;
    if (json) io.stdout.write(`${JSON.stringify({ error: { code, message }, ...(text ? { warning: text } : {}) }, null, 2)}\n`);
    else stderr.write(`feedback-board: ${message}${code === "usage" ? "\nRun feedback-board --help for the commands." : ""}\n`);
    warn();
    return exit;
  };

  // Global options may come before the command: `feedback-board --json top`.
  let at = 0;
  while (at < argv.length && argv[at]!.startsWith("-")) at += ["--url", "--space", "--config"].includes(argv[at]!) ? 2 : 1;
  const leading = argv.slice(0, at);
  const words = argv.slice(at);
  const name = words[0] === "key" || words[0] === "card" ? `${words[0]} ${words[1] ?? ""}`.trim() : words[0];
  if (name === undefined || name === "help") {
    const help = name === "help" || leading.includes("--help") || leading.includes("-h");
    io.stdout.write(USAGE);
    return help ? EXIT.ok : EXIT.usage;
  }
  if (!Object.hasOwn(OPTIONS, name)) return fail("usage", `Unknown command: ${name}`, EXIT.usage);
  const options = OPTIONS[name]!;

  try {
    const rest = [...leading, ...words.slice(name.split(" ").length)];
    const { values, positionals } = parseArgs({ args: rest, options: { ...GLOBAL, ...options }, allowPositionals: true, strict: true });
    const v = values as Record<string, string | boolean | undefined>;
    if (v.help) {
      io.stdout.write(USAGE);
      return EXIT.ok;
    }

    if (name === "init" || name === "migrate" || name === "migration") {
      if (positionals.length > 0) throw new UsageError(`Unexpected argument: ${positionals[0]}`);
      const root = io.cwd ?? process.cwd();
      const now = io.now?.() ?? new Date();
      const result = name === "init"
        ? runInit(root, { dryRun: v["dry-run"] === true, json, now })
        : name === "migration"
          ? runMigration(root, { dryRun: v["dry-run"] === true, check: v.check === true, json, now })
          : await runMigrate(root, { json, env: io.env, ...(typeof v.config === "string" ? { config: v.config } : {}) });
      (result.code === EXIT.ok || json ? io.stdout : stderr).write(result.output);
      return result.code;
    }

    if (name === "doctor") {
      if (positionals.length > 0) throw new UsageError(`Unexpected argument: ${positionals[0]}`);
      const url = (v.url as string | undefined) ?? io.env.FEEDBACK_BOARD_URL;
      const result = await runDoctor(io.cwd ?? process.cwd(), {
        json,
        env: io.env,
        fetch: io.fetch,
        now: io.now?.() ?? new Date(),
        ...(typeof v.config === "string" ? { config: v.config } : {}),
        ...(url ? { url: baseUrlOf(url) } : {}),
      });
      // The report is the output, also when a check fails.
      io.stdout.write(result.output);
      return result.code;
    }

    if (name === "key create") {
      if (positionals.length > 0) throw new UsageError(`Unexpected argument: ${positionals[0]}`);
      const created = await createOperatorKey({
        name: v.name as string | undefined,
        readOnly: v["read-only"] === true,
        expires: v.expires as string | undefined,
        now: io.now?.() ?? new Date(),
      });
      io.stdout.write(keyOutput(created, json));
      return EXIT.ok;
    }

    const base = baseUrlOf((v.url as string | undefined) ?? io.env.FEEDBACK_BOARD_URL);
    const key = io.env.FEEDBACK_BOARD_KEY;
    if (!key) return fail("unauthorized", "Set FEEDBACK_BOARD_KEY to an operator key (feedback-board key create)", EXIT.auth);
    conn = { base, key, fetch: io.fetch, ...(typeof v.space === "string" ? { space: v.space } : {}) };
    const command = Object.hasOwn(BOARD_COMMANDS, name) ? BOARD_COMMANDS[name] : undefined;
    if (!command) return fail("usage", `Unknown command: ${name}`, EXIT.usage);
    const output = await command(conn, positionals, {
      json,
      ...(typeof v.kind === "string" ? { kind: v.kind } : {}),
      ...(typeof v.limit === "string" ? { limit: v.limit } : {}),
      ...(typeof v.title === "string" ? { title: v.title } : {}),
      ...(typeof v.body === "string" ? { body: v.body } : {}),
      ...(typeof v.into === "string" ? { into: v.into } : {}),
    });
    const text = json ? warning() : undefined;
    // JSON output is one object: the warning goes in as a field, never as text around it.
    io.stdout.write(text ? `${JSON.stringify({ ...JSON.parse(output), warning: text }, null, 2)}\n` : output);
    warn();
    return EXIT.ok;
  } catch (error) {
    if (error instanceof UsageError) return fail("usage", error.message, EXIT.usage);
    if (error instanceof RequestError) return fail(error.code, `${error.message} (${error.code})`, exitOf(error));
    // parseArgs rejects unknown options and missing values with a TypeError carrying a code.
    if (error instanceof TypeError && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS")) {
      return fail("usage", error.message, EXIT.usage);
    }
    return fail("error", error instanceof Error ? error.message : String(error), EXIT.server);
  }
}
