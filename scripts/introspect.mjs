// Prints the board's schema as sorted text lines from pg_catalog: tables,
// columns (type, nullability, default), indexes and constraints. Shared by the
// contract snapshot (contract/schema.txt) and the migration tests, so "same
// schema" always means "same text".
//
// sql: the host-shaped (text, params) => rows function. The schema name is
// replaced by <schema> so two installs under different names compare equal.

/** @param {(text: string, params: unknown[]) => Promise<Record<string, unknown>[]>} sql */
export async function introspect(sql, schema) {
  const lines = [];
  const columns = await sql(
    `SELECT c.relname AS table_name, a.attname AS column_name,
            format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS not_null,
            pg_get_expr(d.adbin, d.adrelid) AS default_expr
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE n.nspname = $1 AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped`,
    [schema],
  );
  const tables = new Set();
  for (const c of columns) {
    tables.add(c.table_name);
    const parts = [`column ${c.table_name}.${c.column_name}`, String(c.type)];
    if (c.not_null) parts.push("not null");
    if (c.default_expr != null) parts.push(`default ${c.default_expr}`);
    lines.push(parts.join(" "));
  }
  for (const t of tables) lines.push(`table ${t}`);

  const indexes = await sql(
    `SELECT t.relname AS table_name, i.relname AS index_name, pg_get_indexdef(i.oid) AS def
       FROM pg_index x
       JOIN pg_class i ON i.oid = x.indexrelid
       JOIN pg_class t ON t.oid = x.indrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = $1`,
    [schema],
  );
  for (const i of indexes) lines.push(`index ${i.table_name}.${i.index_name} ${i.def}`);

  // Postgres 18 also stores NOT NULL as named constraints (contype 'n'); the
  // column lines already show "not null", so they are left out and the text
  // stays the same on Postgres 14 to 18.
  const constraints = await sql(
    `SELECT t.relname AS table_name, k.conname AS name, pg_get_constraintdef(k.oid) AS def
       FROM pg_constraint k
       JOIN pg_class t ON t.oid = k.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = $1 AND k.contype <> 'n'`,
    [schema],
  );
  for (const k of constraints) lines.push(`constraint ${k.table_name}.${k.name} ${k.def}`);

  const qualified = new RegExp(`\\b${schema}\\.`, "g");
  return lines
    .map((l) => l.replace(qualified, "<schema>."))
    .sort()
    .join("\n")
    .concat("\n");
}
