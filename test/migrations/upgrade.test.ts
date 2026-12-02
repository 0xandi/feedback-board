/**
 * Upgrade from every shipped schema version: apply the migrations up to N, seed
 * the data as it looked at N (fixtures/<N>.sql), run migrate(), and get the
 * same schema as a fresh install with the seeded cards, votes and follows still
 * readable through board.api. Versions come from src/migrations.ts (the lock
 * check keeps it equal to migrations.lock.json); every released version needs
 * a fixture, a newer one may run without.
 */
import { existsSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SCHEMA_VERSION } from "../../src/index.js";
import { MIGRATIONS, migrateTo } from "../../src/migrations.js";
// @ts-expect-error plain JS helper shared with the contract snapshot
import { introspect } from "../../scripts/introspect.mjs";
import type { Tracker, TrackerStatus } from "../../src/index.js";
import { alice, bob, make, S, sql, transaction } from "../helpers.js";

/** A tracker that files nothing new and reads back the given states. */
const stubTracker = (states: Record<string, TrackerStatus> = {}): Tracker => ({
  weightCapability: "none",
  submit: async () => ({ ref: "EXP-new" }),
  statuses: async (refs) => new Map(refs.filter((r) => r in states).map((r) => [r, states[r]!])),
});

const fixture = (version: number) => new URL(`./fixtures/${version}.sql`, import.meta.url);
const lock = JSON.parse(readFileSync("migrations.lock.json", "utf8")) as { releases: Record<string, string> };

/** Runs fixtures/<version>.sql (statements end with ";" at the end of a line) in the board schema. */
async function seed(version: number) {
  const text = readFileSync(fixture(version), "utf8").replaceAll("<schema>", S);
  const statements = text
    .split(/;\s*$/m)
    .map((s) => s.replace(/^\s*--.*$/gm, "").trim())
    .filter(Boolean);
  for (const statement of statements) await sql(statement, []);
}

/** The schema text of a fresh install, built next to the test schema and dropped again. */
let fresh: string | undefined;
async function freshSchema(): Promise<string> {
  const name = `${S}_fresh`;
  await migrateTo(transaction, name);
  fresh = name;
  return introspect(sql, name);
}

afterEach(async () => {
  if (fresh) await sql(`DROP SCHEMA IF EXISTS ${fresh} CASCADE`, []);
  fresh = undefined;
});

describe("upgrade", () => {
  it("every released schema version has a fixture", () => {
    for (const k of Object.values(lock.releases)) expect(existsSync(fixture(Number(k))), `fixtures/${Number(k)}.sql`).toBe(true);
  });

  it.each([0, ...MIGRATIONS.map((m) => m.version)])("from version %i gives the fresh schema and keeps the data", async (version) => {
    await migrateTo(transaction, S, version);
    const seeded = version > 0 && existsSync(fixture(version));
    if (seeded) await seed(version);

    const b = make();
    expect(await b.api.migrate()).toEqual({ from: version, to: SCHEMA_VERSION });
    expect(await introspect(sql, S)).toBe(await freshSchema());
    expect(await b.api.migrate()).toEqual({ from: SCHEMA_VERSION, to: SCHEMA_VERSION });
    if (!seeded) return;

    const features = (await b.api.list(alice, { kind: "feature" })).cards;
    expect(features).toEqual([
      expect.objectContaining({
        id: "00000000-0000-4000-8000-000000000001",
        title: "Dark mode",
        body: "Please",
        stage: "planned",
        published: true,
        voters: 1,
        mine: true,
        // Cards from before version 3 stay private (default false); fixture 3 shared it.
        shareable: version >= 3,
      }),
    ]);
    const bugs = (await b.api.list(alice, { kind: "bug" })).cards;
    expect(bugs).toEqual([expect.objectContaining({ id: "00000000-0000-4000-8000-000000000002", published: false, mine: true })]);
    expect(await b.api.updates(alice)).toEqual({
      unread: 1,
      updates: [
        {
          type: "stage", cardId: "00000000-0000-4000-8000-000000000001", kind: "feature", title: "Dark mode",
          from: "received", to: "planned", at: expect.any(String),
        },
      ],
    });
  });

  it("from version 4 stops cards that gave up under the old rules instead of filing them once more", async () => {
    await migrateTo(transaction, S, 4);
    await seed(4);
    await sql(`UPDATE ${S}.cards SET sync_attempts = 5, sync_error = 'exponential: HTTP 502' WHERE id = '00000000-0000-4000-8000-000000000002'`, []);
    await sql(`UPDATE ${S}.cards SET sync_attempts = 2, sync_error = 'exponential: Field too long' WHERE id = '00000000-0000-4000-8000-000000000001'`, []);
    await make().api.migrate();
    expect(await sql(`SELECT id, sync_attempts, sync_error FROM ${S}.cards ORDER BY id`, [])).toEqual([
      { id: "00000000-0000-4000-8000-000000000001", sync_attempts: 2, sync_error: "exponential: Field too long" },
      { id: "00000000-0000-4000-8000-000000000002", sync_attempts: 5, sync_error: "outcome unknown" },
    ]);
  });

  it("from version 8 keeps tracker-published cards visible: no operator decision is set", async () => {
    await migrateTo(transaction, S, 8);
    await seed(8);
    await sql(`UPDATE ${S}.cards SET tracker_ref = 'EXP-9' WHERE id = '00000000-0000-4000-8000-000000000001'`, []);
    await make().api.migrate();
    expect(await sql(`SELECT id, operator_published, operator_text FROM ${S}.cards ORDER BY id`, [])).toEqual([
      { id: "00000000-0000-4000-8000-000000000001", operator_published: null, operator_text: false },
      { id: "00000000-0000-4000-8000-000000000002", operator_published: null, operator_text: false },
    ]);
    // Read through a board with a tracker: the tracker's publication (published_at) still holds.
    const seen = (await make({ tracker: stubTracker() }).api.list(bob, { kind: "feature" })).cards;
    expect(seen).toEqual([expect.objectContaining({ id: "00000000-0000-4000-8000-000000000001", published: true })]);
  });

  it("from version 9 keeps the operator decision and rewrite: a tracker that unpublishes and renames does not win", async () => {
    await migrateTo(transaction, S, 9);
    await seed(9);
    await sql(`UPDATE ${S}.cards SET tracker_ref = 'EXP-9' WHERE id = '00000000-0000-4000-8000-000000000001'`, []);
    await make().api.migrate();
    expect(await sql(`SELECT id, operator_published, operator_text FROM ${S}.cards ORDER BY id`, [])).toEqual([
      { id: "00000000-0000-4000-8000-000000000001", operator_published: true, operator_text: true },
      { id: "00000000-0000-4000-8000-000000000002", operator_published: false, operator_text: false },
    ]);
    const b = make({ tracker: stubTracker({ "EXP-9": { stage: "in_progress", published: false, title: "Tracker title" } }) });
    await vi.waitFor(async () => expect((await b.api.sync({ force: true })).ran).toBe(true));
    const seen = (await b.api.list(bob, { kind: "feature" })).cards;
    expect(seen).toEqual([expect.objectContaining({ id: "00000000-0000-4000-8000-000000000001", title: "Dark mode", stage: "in_progress", published: true })]);
  });

  it("from version 6 marks cards imported without filing as imported", async () => {
    await migrateTo(transaction, S, 6);
    await seed(6);
    await sql(`UPDATE ${S}.cards SET next_file_at = 'infinity' WHERE id = '00000000-0000-4000-8000-000000000002'`, []);
    await make().api.migrate();
    expect(await sql(`SELECT id, imported FROM ${S}.cards ORDER BY id`, [])).toEqual([
      { id: "00000000-0000-4000-8000-000000000001", imported: false },
      { id: "00000000-0000-4000-8000-000000000002", imported: true },
    ]);
  });
});
