import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  checkForwardOnly,
  checkLock,
  FORWARD_ONLY_FROM,
  hashMigration,
  loadMigrations,
  updateLock,
  // @ts-expect-error plain .mjs pipeline script without types
} from "../../scripts/check-migrations-lock.mjs";
import { MIGRATIONS } from "../../src/migrations.js";

type M = { version: number; name: string; up(s: string): string[] };
const m = (version: number, sql: string, name = `m${version}`): M => ({ version, name, up: (s) => [sql.replace("$S", s)] });
const one = m(1, "CREATE TABLE $S.a (id int)");
const two = m(2, "ALTER TABLE $S.a ADD COLUMN b int");
const locked = updateLock({}, [one, two]);

describe("check-migrations-lock", () => {
  it("the committed lock matches src/migrations.ts", async () => {
    const lock = JSON.parse(readFileSync("migrations.lock.json", "utf8"));
    const migrations = await loadMigrations();
    expect(migrations.map((x: M) => x.version)).toEqual(MIGRATIONS.map((x) => x.version));
    expect(checkLock({ lock, migrations })).toEqual([]);
  });

  it("hashes the name and the SQL, not the schema name", () => {
    expect(hashMigration(one)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(hashMigration(m(1, "CREATE TABLE $S.a (id int)", "other"))).not.toBe(hashMigration(one));
    expect(hashMigration(m(1, "CREATE TABLE $S.a (id bigint)"))).not.toBe(hashMigration(one));
  });

  it("passes an unchanged lock", () => {
    expect(locked.migrations).toEqual({ "0001": hashMigration(one), "0002": hashMigration(two) });
    expect(checkLock({ lock: locked, migrations: [one, two], baseLock: locked })).toEqual([]);
  });

  it("fails when a shipped migration's SQL or name is edited", () => {
    expect(checkLock({ lock: locked, migrations: [one, m(2, "ALTER TABLE $S.a ADD COLUMN c int")] })).toEqual([
      expect.stringMatching(/^migration 0002 was edited after it shipped/),
    ]);
    expect(checkLock({ lock: locked, migrations: [m(1, "CREATE TABLE $S.a (id int)", "renamed"), two] })).toHaveLength(1);
  });

  it("fails when a shipped migration is removed or versions have a gap", () => {
    expect(checkLock({ lock: locked, migrations: [one] })).toEqual([expect.stringMatching(/0002 is locked but no longer/)]);
    const gap = [one, m(3, "SELECT 1")];
    expect(checkLock({ lock: updateLock({}, gap), migrations: gap })).toEqual([expect.stringMatching(/without gaps; position 2 has version 3/)]);
  });

  it("fails on a new migration until the lock is updated on purpose", () => {
    const three = m(3, "CREATE INDEX ON $S.a (b)");
    expect(checkLock({ lock: locked, migrations: [one, two, three] })).toEqual([expect.stringMatching(/0003 is not in migrations\.lock\.json/)]);
    const next = updateLock(locked, [one, two, three]);
    expect(checkLock({ lock: next, migrations: [one, two, three], baseLock: locked })).toEqual([]);
  });

  it("never rewrites a locked hash on update, so an edit keeps failing", () => {
    const edited = [one, m(2, "ALTER TABLE $S.a ADD COLUMN c int")];
    expect(updateLock(locked, edited).migrations["0002"]).toBe(hashMigration(two));
    expect(checkLock({ lock: updateLock(locked, edited), migrations: edited })).toHaveLength(1);
  });

  it("fails when the edit comes with a rewritten lock line, against the base branch's lock", () => {
    const edited = [one, m(2, "ALTER TABLE $S.a ADD COLUMN c int")];
    const rewritten = updateLock({ migrations: { "0001": locked.migrations["0001"] } }, edited);
    expect(checkLock({ lock: rewritten, migrations: edited })).toEqual([]);
    expect(checkLock({ lock: rewritten, migrations: edited, baseLock: locked })).toEqual([
      expect.stringMatching(/lock entry of shipped migration 0002 was changed or removed/),
    ]);
  });

  it("records a release as its highest migration and keeps released entries", () => {
    const released = updateLock(locked, [one, two], "0.2.0");
    expect(released.releases).toEqual({ "0.2.0": "0002" });
    expect(() => updateLock(released, [one, two, m(3, "SELECT 1")], "0.2.0")).toThrow(/already locked at migration 0002/);
    expect(checkLock({ lock: { ...released, releases: {} }, migrations: [one, two], baseLock: released })).toEqual([
      expect.stringMatching(/release 0\.2\.0 was changed or removed/),
    ]);
    expect(checkLock({ lock: { ...locked, releases: { "0.3.0": "0009" } }, migrations: [one, two] })).toEqual([
      expect.stringMatching(/release 0\.3\.0 names migration 0009/),
    ]);
  });

  describe("forward only", () => {
    const next = (sql: string) => m(FORWARD_ONLY_FROM, sql);

    it("the shipped migrations pass (version 8 renames a column, before the rule)", async () => {
      // The rule covers every migration no release shipped yet.
      const releases = Object.values(JSON.parse(readFileSync("migrations.lock.json", "utf8")).releases as Record<string, string>);
      expect(FORWARD_ONLY_FROM).toBeGreaterThan(Math.max(...releases.map(Number)));
      expect(checkForwardOnly(await loadMigrations())).toEqual([]);
      expect(checkForwardOnly([m(8, "ALTER TABLE $S.cards RENAME COLUMN a TO b")])).toEqual([]);
    });

    it.each([
      ["DROP TABLE", "DROP TABLE $S.votes"],
      ["DROP TABLE", "drop table if exists $S.votes"],
      ["DROP COLUMN", "ALTER TABLE $S.cards DROP COLUMN shareable"],
      ["DROP COLUMN", "ALTER TABLE $S.cards DROP shareable"],
      ["DROP COLUMN", "ALTER TABLE $S.cards DROP IF EXISTS shareable"],
      ["RENAME", "ALTER TABLE $S.cards RENAME COLUMN title TO name"],
      ["RENAME", "ALTER TABLE $S.cards RENAME TO tickets"],
      ["ALTER COLUMN ... TYPE", "ALTER TABLE $S.cards ALTER COLUMN fill_ms TYPE bigint"],
      ["ALTER COLUMN ... TYPE", "ALTER TABLE $S.cards ALTER COLUMN fill_ms SET DATA TYPE bigint"],
      ["ALTER COLUMN ... TYPE", "ALTER TABLE $S.cards ALTER fill_ms TYPE bigint"],
      ["DROP SCHEMA", "DROP SCHEMA $S CASCADE"],
      ["TRUNCATE", "TRUNCATE $S.cards"],
      ["TRUNCATE", "truncate table $S.cards, $S.votes"],
    ])("fails a new migration with %s: %s", (what, sql) => {
      expect(checkForwardOnly([one, next(sql)])).toEqual([
        expect.stringContaining(`migration 00${FORWARD_ONLY_FROM} statement 1 uses ${what}; board migrations only add`),
      ]);
    });

    it("passes what only adds or loosens", () => {
      for (const sql of [
        "ALTER TABLE $S.cards ADD COLUMN type text",
        "ALTER TABLE $S.card_events ALTER COLUMN type SET DEFAULT 'stage'",
        "ALTER TABLE $S.cards ALTER COLUMN title DROP NOT NULL",
        "ALTER TABLE $S.cards ALTER COLUMN title DROP DEFAULT",
        "ALTER TABLE $S.rate_limits DROP CONSTRAINT rate_limits_action_check",
        "DROP INDEX $S.cards_unfiled_idx",
        "CREATE TABLE $S.labels (id int) -- not a DROP TABLE",
      ]) {
        expect(checkForwardOnly([next(sql)]), sql).toEqual([]);
      }
    });

    it("a statement with the marker and a reason passes; a marker without a reason does not", () => {
      const allowed = next("-- allow-destructive: the table was never read by any release\nDROP TABLE $S.votes");
      expect(checkForwardOnly([allowed])).toEqual([]);
      expect(checkForwardOnly([next("-- allow-destructive: ok\nDROP TABLE $S.votes")])).toHaveLength(1);
      // The marker covers its own statement only.
      const two = { version: FORWARD_ONLY_FROM, name: "x", up: (s: string) => [`-- allow-destructive: never read by any release\nDROP TABLE ${s}.a`, `DROP TABLE ${s}.b`] };
      expect(checkForwardOnly([two])).toEqual([expect.stringContaining("statement 2 uses DROP TABLE")]);
    });

    it("checkLock reports it too", () => {
      const ms = [next("DROP TABLE $S.votes")];
      expect(checkLock({ lock: updateLock({}, ms), migrations: ms })).toEqual([
        expect.stringMatching(/^migration 0010 statement 1 uses DROP TABLE/),
        expect.stringMatching(/without gaps/),
      ]);
    });
  });
});
