/**
 * The board's two tables, in their own Postgres schema so they never touch the
 * host app's tables. Run `schemaSql()` through your migration tool, or call
 * `board.migrate()` once at startup (idempotent).
 */

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

export function assertSchemaName(name: string): string {
  if (!IDENTIFIER.test(name)) {
    throw new Error(
      `feedback-board: schema name must match ${IDENTIFIER} (got "${name}")`,
    );
  }
  return name;
}

export function schemaSql(schema = "feedback_board"): string[] {
  const s = assertSchemaName(schema);
  return [
    `CREATE SCHEMA IF NOT EXISTS ${s}`,
    `CREATE TABLE IF NOT EXISTS ${s}.cards (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scope text NOT NULL,
      author_id text NOT NULL,
      kind text NOT NULL,
      title text NOT NULL,
      body text NOT NULL DEFAULT '',
      stage text NOT NULL DEFAULT 'received',
      is_public boolean NOT NULL DEFAULT false,
      tracker_ref text,
      sync_attempts integer NOT NULL DEFAULT 0,
      sync_error text,
      fill_ms integer,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX IF NOT EXISTS cards_scope_idx ON ${s}.cards (scope, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS cards_unsynced_idx ON ${s}.cards (created_at) WHERE tracker_ref IS NULL`,
    `CREATE TABLE IF NOT EXISTS ${s}.votes (
      card_id uuid NOT NULL REFERENCES ${s}.cards (id) ON DELETE CASCADE,
      user_id text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (card_id, user_id)
    )`,
  ];
}
