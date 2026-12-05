/**
 * Versioned, forward-only migrations in the board's own Postgres schema
 * (FB-0002). Run them with `board.api.migrate()`, or paste the output of
 * `schemaSql()` into your own migration tool. A released migration is never
 * edited; a change is a new version. Every statement must be valid inside a
 * transaction.
 *
 * From version 10 on, a migration only adds: no DROP TABLE, DROP COLUMN, RENAME
 * or ALTER COLUMN ... TYPE, so an app rolled back to an older board release
 * keeps working on the newer schema. scripts/check-migrations-lock.mjs fails
 * on them unless the statement carries `-- allow-destructive: <why>`
 * (docs/agents/migrations.md).
 */
import type { Sql, Transaction } from "./types.js";

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

export function assertSchemaName(name: string): string {
  if (!IDENTIFIER.test(name)) {
    throw new Error(`feedback-board: schema name must match ${IDENTIFIER} (got "${name}")`);
  }
  return name;
}

export interface Migration {
  version: number;
  name: string;
  up(schema: string): string[];
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "v1 schema",
    up: (s) => [
      `CREATE TABLE ${s}.cards (
        id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        space             text NOT NULL DEFAULT 'default',
        author_id         text,
        kind              text NOT NULL CHECK (kind IN ('feature','bug')),
        title             text NOT NULL,
        body              text NOT NULL DEFAULT '',
        search_text       text NOT NULL DEFAULT '',
        locale            text,
        context           jsonb,
        attachments       jsonb NOT NULL DEFAULT '[]',
        fill_ms           integer,
        stage             text NOT NULL DEFAULT 'received'
                          CHECK (stage IN ('received','reviewing','planned','in_progress','done','closed')),
        stage_changed_at  timestamptz NOT NULL DEFAULT now(),
        published_at      timestamptz,
        hidden_at         timestamptz,
        duplicate_of      uuid REFERENCES ${s}.cards (id) ON DELETE SET NULL,
        vote_count        integer NOT NULL DEFAULT 0,
        weight            numeric NOT NULL DEFAULT 0,
        weight_changed_at timestamptz,
        tracker_ref       text,
        sync_attempts     integer NOT NULL DEFAULT 0,
        sync_error        text,
        status_read_at    timestamptz,
        weight_pushed_at  timestamptz,
        created_at        timestamptz NOT NULL DEFAULT now(),
        updated_at        timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX cards_list_idx ON ${s}.cards (space, kind, vote_count DESC, created_at DESC)`,
      `CREATE INDEX cards_author_idx ON ${s}.cards (author_id, created_at)`,
      `CREATE INDEX cards_space_day_idx ON ${s}.cards (space, created_at)`,
      `CREATE INDEX cards_unfiled_idx ON ${s}.cards (created_at) WHERE tracker_ref IS NULL`,
      `CREATE INDEX cards_ref_idx ON ${s}.cards (tracker_ref) WHERE tracker_ref IS NOT NULL`,
      `CREATE INDEX cards_duplicate_idx ON ${s}.cards (duplicate_of) WHERE duplicate_of IS NOT NULL`,
      `CREATE TABLE ${s}.votes (
        card_id    uuid NOT NULL REFERENCES ${s}.cards (id) ON DELETE CASCADE,
        user_id    text NOT NULL,
        segment    text,
        factor     numeric NOT NULL DEFAULT 1 CHECK (factor >= 0),
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (card_id, user_id)
      )`,
      `CREATE INDEX votes_user_idx ON ${s}.votes (user_id)`,
      `CREATE TABLE ${s}.follows (
        user_id    text NOT NULL,
        card_id    uuid NOT NULL REFERENCES ${s}.cards (id) ON DELETE CASCADE,
        seen_at    timestamptz NOT NULL DEFAULT now(),
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, card_id)
      )`,
      `CREATE INDEX follows_card_idx ON ${s}.follows (card_id)`,
      `CREATE TABLE ${s}.card_events (
        id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        card_id    uuid NOT NULL REFERENCES ${s}.cards (id) ON DELETE CASCADE,
        from_stage text NOT NULL,
        to_stage   text NOT NULL,
        at         timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX card_events_card_idx ON ${s}.card_events (card_id, at DESC)`,
      `CREATE INDEX card_events_at_idx ON ${s}.card_events (at)`,
      `CREATE TABLE ${s}.sync_state (
        id                  smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        last_synced_at      timestamptz,
        running_until       timestamptz,
        last_error          text,
        last_weight_push_at timestamptz
      )`,
      `INSERT INTO ${s}.sync_state (id) VALUES (1)`,
      `CREATE TABLE ${s}.rate_limits (
        user_id      text NOT NULL,
        action       text NOT NULL CHECK (action IN ('create','vote')),
        window_start timestamptz NOT NULL,
        count        integer NOT NULL,
        PRIMARY KEY (user_id, action)
      )`,
    ],
  },
  {
    version: 2,
    name: "filing marker and pending withdrawals",
    // filing_since: set just before a card is submitted to the tracker and
    // cleared once the answer is stored, so a run that dies in between is
    // detected and a concurrent run never files the same card.
    // withdrawals: refs of deleted filed cards whose withdraw from the tracker
    // has not succeeded yet (FB-0011). The card row is gone, so the ref waits here.
    up: (s) => [
      `ALTER TABLE ${s}.cards ADD COLUMN filing_since timestamptz`,
      `CREATE TABLE ${s}.withdrawals (
        ref          text PRIMARY KEY,
        attempts     integer NOT NULL DEFAULT 0,
        last_error   text,
        attempted_at timestamptz,
        created_at   timestamptz NOT NULL DEFAULT now()
      )`,
    ],
  },
  {
    version: 3,
    name: "shareable cards",
    // shareable: the author allowed the card to be shown to other users once
    // published (FB-0009 amendment). Off by default; existing rows stay private.
    up: (s) => [`ALTER TABLE ${s}.cards ADD COLUMN shareable boolean NOT NULL DEFAULT false`],
  },
  {
    version: 4,
    name: "operator key rate limits",
    // rate_limits.action 'operator': requests per operator key per minute,
    // in rows keyed user_id 'key:<name>' (FB-0013).
    up: (s) => [
      `ALTER TABLE ${s}.rate_limits DROP CONSTRAINT rate_limits_action_check`,
      `ALTER TABLE ${s}.rate_limits ADD CONSTRAINT rate_limits_action_check CHECK (action IN ('create','vote','operator'))`,
    ],
  },
  {
    version: 5,
    name: "filing backoff",
    // next_file_at: after the tracker rejected a card, sync files it again
    // no earlier than this (backoff). NULL means due now.
    // Cards that gave up under the old rules (5 attempts, any error counted)
    // may have been filed by a timeout or 5xx: they stop as 'outcome unknown'
    // instead of being sent once more under the new limit of 6.
    up: (s) => [
      `ALTER TABLE ${s}.cards ADD COLUMN next_file_at timestamptz`,
      `UPDATE ${s}.cards SET sync_error = 'outcome unknown' WHERE tracker_ref IS NULL AND sync_attempts >= 5`,
    ],
  },
  {
    version: 6,
    name: "similar search rate limit",
    // rate_limits.action 'similar': similar-card searches per user per minute
    // (limits.similarPerMinute).
    up: (s) => [
      `ALTER TABLE ${s}.rate_limits DROP CONSTRAINT rate_limits_action_check`,
      `ALTER TABLE ${s}.rate_limits ADD CONSTRAINT rate_limits_action_check CHECK (action IN ('create','vote','operator','similar'))`,
    ],
  },
  {
    version: 7,
    name: "imported cards",
    // imported: the card came from api.importCards; it never counts toward
    // openCardsPerUser, also after it is filed. Cards sync must not file
    // (next_file_at 'infinity') leave the unfiled index, so a large import
    // does not slow down every file-phase scan.
    up: (s) => [
      `ALTER TABLE ${s}.cards ADD COLUMN imported boolean NOT NULL DEFAULT false`,
      `UPDATE ${s}.cards SET imported = true WHERE next_file_at = 'infinity'`,
      `DROP INDEX ${s}.cards_unfiled_idx`,
      `CREATE INDEX cards_unfiled_idx ON ${s}.cards (created_at)
         WHERE tracker_ref IS NULL AND next_file_at IS DISTINCT FROM 'infinity'`,
    ],
  },
  {
    version: 8,
    name: "team cards and merging",
    // FB-0014: duplicates become merged cards. merged_by says who made the link
    // (an operator or the tracker); existing links count as the team's, so a
    // tracker read never undoes them. by_team cards have no author_id.
    // card_events gain a type (stage, merged, unmerged) and, for merge events,
    // the receiving card (no FK: events outlive cards).
    up: (s) => [
      `ALTER TABLE ${s}.cards RENAME COLUMN duplicate_of TO merged_into`,
      `ALTER INDEX ${s}.cards_duplicate_idx RENAME TO cards_merged_idx`,
      `ALTER TABLE ${s}.cards RENAME CONSTRAINT cards_duplicate_of_fkey TO cards_merged_into_fkey`,
      `ALTER TABLE ${s}.cards ADD COLUMN merged_by text CHECK (merged_by IN ('team','tracker'))`,
      `UPDATE ${s}.cards SET merged_by = 'team' WHERE merged_into IS NOT NULL`,
      `ALTER TABLE ${s}.cards ADD COLUMN by_team boolean NOT NULL DEFAULT false`,
      `ALTER TABLE ${s}.card_events ADD COLUMN type text NOT NULL DEFAULT 'stage' CHECK (type IN ('stage','merged','unmerged'))`,
      `ALTER TABLE ${s}.card_events ADD COLUMN merged_into uuid`,
    ],
  },
  {
    version: 9,
    name: "operator publish with a tracker",
    // FB-0009 amendment of 2026-12-01: the operator decision next to the
    // tracker's state (published_at). operator_published: null follows the
    // tracker (or, without one, published_at), true published, false
    // unpublished; sync never changes it. operator_text: an operator rewrote
    // title or body with publish, so tracker text no longer replaces it.
    up: (s) => [
      `ALTER TABLE ${s}.cards ADD COLUMN operator_published boolean`,
      `ALTER TABLE ${s}.cards ADD COLUMN operator_text boolean NOT NULL DEFAULT false`,
    ],
  },
];

export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version;

function prelude(s: string): string[] {
  return [
    `CREATE SCHEMA IF NOT EXISTS ${s}`,
    `CREATE TABLE IF NOT EXISTS ${s}.migrations (
      version    int PRIMARY KEY,
      name       text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`,
  ];
}

/** Text form of `"name"`, quoted for SQL. Names are code constants, never input. */
const literal = (text: string) => `'${text.replace(/'/g, "''")}'`;

/** A dollar-quote tag `$name$` (or `$name1$`, ...) that `text` does not contain. */
function dollarTag(name: string, text: string): string {
  for (let i = 0; ; i++) {
    const tag = `$${name}${i || ""}$`;
    if (!text.includes(tag)) return tag;
  }
}

/**
 * The statements `migrate()` runs after `fromVersion`, for hosts with their own
 * migration tool: paste the output of each board release into a new migration
 * (Prisma: `npx feedback-board migration` writes it). After the prelude, each
 * version is one `DO` block that runs that migration's statements and records
 * the version, only when `<schema>.migrations` does not record it yet. So the
 * output may run again on a database where the board's schema survived, e.g.
 * after `prisma migrate reset`, which resets only the `public` schema.
 */
export function schemaSql(schema = "feedback_board", fromVersion = 0): string[] {
  const s = assertSchemaName(schema);
  const statements = prelude(s);
  for (const m of MIGRATIONS) {
    if (m.version <= fromVersion) continue;
    const up = m.up(s);
    const q = dollarTag("q", up.join("\n"));
    const body = [
      ...up.map((statement) => `    EXECUTE ${q}${statement}${q};`),
      `    INSERT INTO ${s}.migrations (version, name) VALUES (${m.version}, ${literal(m.name)}) ON CONFLICT DO NOTHING;`,
    ].join("\n");
    const fb = dollarTag("fb", body);
    statements.push(
      `DO ${fb}\nBEGIN\n  IF NOT EXISTS (SELECT 1 FROM ${s}.migrations WHERE version = ${m.version}) THEN\n${body}\n  END IF;\nEND\n${fb}`,
    );
  }
  return statements;
}

async function currentVersion(q: Sql, s: string): Promise<number> {
  const [exists] = await q(`SELECT to_regclass($1) IS NOT NULL AS ok`, [`${s}.migrations`]);
  if (!exists?.ok) return 0;
  const [row] = await q(`SELECT coalesce(max(version), 0)::int AS v FROM ${s}.migrations`, []);
  return Number(row?.v ?? 0);
}

/** How long one migration statement waits for a table lock. */
const LOCK_TIMEOUT = "5s";

/** One migration statement; a lock timeout becomes an error naming the table. */
async function run(q: Sql, s: string, m: Migration, statement: string): Promise<void> {
  try {
    await q(statement, []);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code !== "55P03") throw error; // lock_not_available
    const table = new RegExp(`\\b${s}\\.([a-z_][a-z0-9_]*)`).exec(statement)?.[1];
    throw new Error(
      `feedback-board: migration ${m.version} (${m.name}) waited more than ${LOCK_TIMEOUT} for a lock on ` +
        `${table ? `table ${s}.${table}` : `a table in schema ${s}`}; another transaction holds it. ` +
        `Run migrate() again when that transaction has ended.`,
      { cause: error },
    );
  }
}

/**
 * Applies migrations up to `target`, one transaction per migration under the
 * migrate advisory lock, so parallel runners apply each migration once.
 * Exported for the release pipeline's upgrade tests; hosts call `api.migrate()`.
 */
export async function migrateTo(
  transaction: Transaction,
  schema: string,
  target: number = SCHEMA_VERSION,
): Promise<{ from: number; to: number }> {
  const s = assertSchemaName(schema);
  let from: number | undefined;
  for (;;) {
    const step = await transaction(async (q) => {
      // Returns a value: pg_advisory_xact_lock is void, which Prisma cannot read.
      await q(`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext($1), 0)`, [s]);
      // After the advisory lock, so a runner waiting for another runner is not
      // cut short; DDL waiting behind a host query fails instead of queueing
      // every later query on that table.
      await q(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`, []);
      const version = await currentVersion(q, s);
      if (version === 0) {
        const [legacy] = await q(`SELECT to_regclass($1) IS NOT NULL AS ok`, [`${s}.cards`]);
        if (legacy?.ok) {
          throw new Error(
            `feedback-board: a v0.1 schema exists in ${s}; v0.1 was never released, drop the schema and run migrate() again`,
          );
        }
      }
      const next = MIGRATIONS.find((m) => m.version > version);
      if (!next || version >= target) return { version, applied: false };
      for (const statement of prelude(s)) await run(q, s, next, statement);
      for (const statement of next.up(s)) await run(q, s, next, statement);
      await q(`INSERT INTO ${s}.migrations (version, name) VALUES ($1, $2)`, [next.version, next.name]);
      return { version: next.version, applied: true, before: version };
    });
    if (from === undefined) from = "before" in step ? step.before! : step.version;
    if (!step.applied) return { from, to: step.version };
  }
}

/** The schema version recorded in the database (0 when none). */
export function readVersion(sql: Sql, schema: string): Promise<number> {
  return currentVersion(sql, schema);
}
