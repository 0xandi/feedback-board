/**
 * Driver neutrality (Server core): some drivers (Prisma 6) send every string
 * parameter as text, and Postgres has no implicit text-to-uuid cast. So every
 * parameter compared with or written to a uuid column carries `::uuid`, and no
 * statement selects a void function (Prisma cannot read a void column). The
 * driver suite (test/drivers) runs the statements; this test keeps new ones in line.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

/** Columns of type uuid in the board schema. */
const UUID_COLUMNS = ["id", "card_id", "duplicate_of"];
/** Tables whose `id` is not a uuid. */
const NON_UUID_ID = ["card_events", "sync_state"];

const PARAM = String.raw`(?:\$\d+|\$\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\})`;
const COLUMN = String.raw`\b(?:[a-z]\.)?(${UUID_COLUMNS.join("|")})`;

/** Splits on commas outside parentheses. */
function topLevel(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of list) {
    if (ch === "(" || ch === "{") depth++;
    if (ch === ")" || ch === "}") depth--;
    if (ch === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
    } else current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

const isParam = (expr: string) => new RegExp(`^${PARAM}$`).test(expr);
const castTo = (expr: string, type: string) => expr.endsWith(`::${type}`);

/** Problems in one source text, as `line: snippet` strings. */
export function uncastUuidParams(source: string): string[] {
  const problems: string[] = [];
  const lineOf = (index: number) => source.slice(0, index).split("\n").length;
  const report = (index: number, snippet: string) => problems.push(`${lineOf(index)}: ${snippet.replace(/\s+/g, " ")}`);

  // Comparisons: col = $n, col <> $n, col IS [NOT] DISTINCT FROM $n.
  const compare = new RegExp(`${COLUMN}\\s*(?:=|<>|!=|IS\\s+(?:NOT\\s+)?DISTINCT\\s+FROM)\\s*(${PARAM})(::\\w+)?`, "g");
  for (const m of source.matchAll(compare)) {
    const before = source.slice(Math.max(0, m.index - 200), m.index);
    // The nearest table named before the comparison, within the same statement.
    const statement = before.slice(before.lastIndexOf("`") + 1);
    const table = [...statement.matchAll(/(?:FROM|UPDATE|JOIN|INTO)\s+\$\{s\}\.(\w+)/g)].at(-1)?.[1];
    if (m[1] === "id" && table && NON_UUID_ID.includes(table) && m[3]) continue;
    if (m[3] !== "::uuid") report(m.index, m[0]);
  }
  // Lists: col = ANY($n) needs ::uuid[].
  const any = new RegExp(`${COLUMN}\\s*=\\s*ANY\\(\\s*(${PARAM})(::\\w+\\[\\])?`, "g");
  for (const m of source.matchAll(any)) if (m[3] !== "::uuid[]") report(m.index, m[0]);
  // Writes: INSERT INTO t (cols) VALUES (...) or SELECT ...
  const insert = /INSERT INTO \$\{s\}\.(\w+)(?:\s+AS\s+\w+)?\s*\(([^)]*)\)\s*(VALUES\s*\(|SELECT\s)/g;
  for (const m of source.matchAll(insert)) {
    const columns = m[2]!.split(",").map((c) => c.trim());
    const start = m.index + m[0].length;
    let end = start;
    if (m[3]!.startsWith("VALUES")) {
      for (let depth = 1; end < source.length && depth > 0; end++) {
        if (source[end] === "(") depth++;
        if (source[end] === ")") depth--;
      }
      end--;
    } else end = source.indexOf(" FROM ", start);
    const values = topLevel(source.slice(start, end));
    columns.forEach((column, i) => {
      const value = values[i] ?? "";
      const uuid = UUID_COLUMNS.includes(column) && !(column === "id" && NON_UUID_ID.includes(m[1]!));
      if (uuid && (isParam(value) || /^\$\d+::(?!uuid\b)/.test(value)) && !castTo(value, "uuid")) report(m.index, `${m[1]}.${column} = ${value}`);
    });
  }
  // Void functions in a select list.
  for (const m of source.matchAll(/SELECT\s+pg_advisory(?:_xact)?_lock\(/g)) report(m.index, m[0]);
  return problems;
}

describe("uuid parameters are cast", () => {
  const dir = join(import.meta.dirname, "..", "src");
  const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));

  it.each(files)("src/%s", (file) => {
    expect(uncastUuidParams(readFileSync(join(dir, file), "utf8"))).toEqual([]);
  });

  it("catches what it is meant to catch", () => {
    const bad = [
      "`UPDATE ${s}.cards SET x = 1 WHERE id = $1`",
      "`SELECT 1 FROM ${s}.cards c WHERE c.id = ${p.add(id)} AND c.space = $2`",
      "`DELETE FROM ${s}.votes WHERE card_id = $1 AND user_id = $2`",
      "`SELECT 1 FROM ${s}.cards WHERE duplicate_of = $1`",
      "`SELECT id FROM ${s}.cards WHERE id <> $3`",
      "`SELECT 1 FROM ${s}.follows f WHERE f.card_id IS DISTINCT FROM $1`",
      "`SELECT 1 FROM ${s}.cards WHERE id = ANY($1::text[])`",
      "`SELECT 1 FROM ${s}.cards WHERE id = ANY($1)`",
      "`INSERT INTO ${s}.follows (user_id, card_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`",
      "`INSERT INTO ${s}.card_events (card_id, from_stage) SELECT $1, from_stage FROM upd`",
      "`SELECT pg_advisory_xact_lock(hashtext($1), 0)`",
    ];
    for (const text of bad) expect(uncastUuidParams(text), text).toHaveLength(1);
    const good = [
      "`UPDATE ${s}.cards SET x = 1 WHERE id = $1::uuid`",
      "`SELECT 1 FROM ${s}.cards c WHERE c.id = ${p.add(id)}::uuid`",
      "`SELECT 1 FROM ${s}.cards WHERE id = ANY($1::uuid[])`",
      "`SELECT at FROM ${s}.card_events WHERE id = ${p.add(event.id)}::bigint`",
      "`SELECT 1 FROM ${s}.cards c JOIN ${s}.votes v ON v.card_id = c.id WHERE c.author_id = $1`",
      "`INSERT INTO ${s}.follows (user_id, card_id) VALUES ($1, $2::uuid) ON CONFLICT DO NOTHING`",
      "`INSERT INTO ${s}.cards (space, author_id, context) VALUES ($1, $2, coalesce($3::jsonb, null))`",
      "`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext($1), 0)`",
    ];
    for (const text of good) expect(uncastUuidParams(text), text).toEqual([]);
  });
});
