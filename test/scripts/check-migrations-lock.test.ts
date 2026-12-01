import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  checkLock,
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
});
