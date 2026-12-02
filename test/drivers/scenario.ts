/**
 * One board scenario, run through every documented driver recipe against a
 * real Postgres (test/drivers/*.test.ts). It walks the statement paths a host
 * reaches: migrate (twice), create, import, edit, share, list, similar, vote,
 * publish, stage, duplicate, hide, updates, seen, export, forget, remove, and a
 * tracker sync (file, filing failure, busy tracker, read statuses, push
 * weights, withdraw). test/sql-casts.test.ts covers statements it misses.
 */
import { expect, vi } from "vitest";

import {
  createBoard,
  type BoardConfig,
  type BoardUser,
  type OutgoingCard,
  type Sql,
  type Tracker,
  type TrackerStatus,
  type Transaction,
  TrackerBusyError,
  TrackerRejectedError,
  type UpdatedCard,
  type WeightSnapshot,
} from "feedback-board";

export interface Driver {
  sql: Sql;
  transaction: Transaction;
}

const alice: BoardUser = { id: "alice" };
const bob: BoardUser = { id: "bob" };
const carol: BoardUser = { id: "carol" };
const op: BoardUser = { id: "op" };

class MemoryTracker implements Tracker {
  weightCapability: Tracker["weightCapability"] = "field";
  states = new Map<string, TrackerStatus>();
  pushed: WeightSnapshot[] = [];
  withdrawn: string[] = [];
  /** What the next submit() does instead of filing: fail or report busy. */
  nextSubmit: "fail" | "busy" | null = null;
  private next = 0;
  async submit(_card: OutgoingCard) {
    const mode = this.nextSubmit;
    this.nextSubmit = null;
    if (mode === "fail") throw new TrackerRejectedError("tracker rejected the card");
    if (mode === "busy") throw new TrackerBusyError();
    return { ref: `ref-${++this.next}` };
  }
  async statuses(refs: string[]) {
    return new Map(refs.filter((r) => this.states.has(r)).map((r) => [r, this.states.get(r)!]));
  }
  async pushWeights(snapshots: WeightSnapshot[]) {
    this.pushed.push(...snapshots);
  }
  async withdraw(ref: string) {
    this.withdrawn.push(ref);
  }
}

const schemaName = (driver: string) => `fb_drv_${driver.replace(/\W/g, "")}_${Math.random().toString(36).slice(2, 8)}`;

function makeBoard(db: Driver, schema: string, extra: Partial<BoardConfig>) {
  const pending: Promise<unknown>[] = [];
  const onError = vi.fn();
  const board = createBoard({
    sql: db.sql,
    transaction: db.transaction,
    schema,
    getUser: () => null,
    isOperator: (user) => user.id === "op",
    waitUntil: (promise) => void pending.push(promise),
    onError,
    ...extra,
  } as BoardConfig);
  const settled = () => Promise.allSettled(pending.splice(0));
  return { board, onError, settled };
}

/** Without a tracker: the operator runs the board. */
async function manualBoard(db: Driver, schema: string) {
  const notified: UpdatedCard[] = [];
  const { board, onError, settled } = makeBoard(db, schema, {
    onUpdate: (card) => void notified.push(card),
  });
  const { api } = board;

  expect(await api.migrate()).toEqual({ from: 0, to: expect.any(Number) });
  const { to } = await api.migrate();
  expect(await api.migrate()).toEqual({ from: to, to });

  const { card } = await api.create(alice, { kind: "feature", title: "Dark mode", body: "Please", shareable: true });
  expect(card).toMatchObject({ title: "Dark mode", stage: "received", mine: true, editable: true });
  const { card: edited } = await api.edit(alice, card.id, { title: "Dark mode please", shareable: true });
  expect(edited.title).toBe("Dark mode please");
  const { card: other } = await api.create(bob, { kind: "feature", title: "Dark theme", shareable: true });

  await api.publish(op, card.id);
  await api.publish(op, other.id, { title: "Dark theme for the app" });
  expect((await api.list(carol, { kind: "feature" })).cards.map((c) => c.id).sort()).toEqual([card.id, other.id].sort());
  expect((await api.similar(carol, { kind: "feature", text: "dark" })).cards.length).toBe(2);

  expect((await api.vote(bob, card.id, true)).card).toMatchObject({ voters: 1, votedByMe: true });
  expect((await api.vote(carol, card.id, true)).card.voters).toBe(2);
  expect((await api.vote(carol, card.id, false)).card.voters).toBe(1);
  await api.vote(carol, card.id, true);

  await api.setStage(op, card.id, "planned");
  await api.markDuplicate(op, other.id, card.id);
  expect((await api.list(op, { kind: "feature" })).cards.find((c) => c.id === other.id)?.duplicateOf).toBe(card.id);
  await api.setStage(op, card.id, "in_progress");
  await api.markDuplicate(op, other.id, null);
  await settled();
  expect(notified.map((n) => n.to)).toContain("planned");

  const updates = await api.updates(carol);
  expect(updates.unread).toBe(1);
  expect(updates.updates[0]).toMatchObject({ cardId: card.id, to: "planned" });
  expect(await api.updates(carol, { limit: 0 })).toEqual({ unread: 1, updates: [] });
  expect(await api.markSeen(carol, [card.id])).toEqual({ unread: 0 });
  await api.setStage(op, card.id, "done");
  expect(await api.markSeen(carol)).toEqual({ unread: 0 });

  await api.hide(op, other.id);
  expect((await api.list(carol, { kind: "feature" })).cards.map((c) => c.id)).toEqual([card.id]);
  await api.hide(op, other.id, false);

  const { ids } = await api.importCards([{ authorId: "dave", kind: "bug", title: "Crash on save", createdAt: "2026-01-02T03:04:05.000Z" }]);
  expect(ids).toHaveLength(1);
  const { card: draft } = await api.create(alice, { kind: "bug", title: "Typo in footer" });
  await api.remove(alice, draft.id);

  const exported = await api.exportUser("carol");
  expect(exported.votes.map((v) => v.cardId)).toEqual([card.id]);
  expect(exported.follows.map((f) => f.cardId)).toEqual([card.id]);
  const forgotten = await api.forgetUser("carol");
  expect(forgotten).toMatchObject({ votes: 1, follows: 1, cardsDeleted: 0 });
  expect((await api.forgetUser("alice")).cardsAnonymised).toBe(1);
  expect((await api.list(bob, { kind: "feature" })).cards.find((c) => c.id === card.id)?.voters).toBe(1);

  await settled();
  expect(onError).not.toHaveBeenCalled();
}

/** With a tracker: sync files, reads statuses, pushes weights and withdraws. */
async function trackedBoard(db: Driver, schema: string) {
  const tracker = new MemoryTracker();
  const { board, onError, settled } = makeBoard(db, schema, { tracker, source: "drivers" });
  const { api } = board;
  await api.migrate();

  const { card } = await api.create(alice, { kind: "feature", title: "Export to CSV", shareable: true });
  const { card: twin } = await api.create(bob, { kind: "feature", title: "CSV export", shareable: true });
  const { card: gone } = await api.create(carol, { kind: "bug", title: "Logo is blurry" });
  // Past the 5-minute edit window, so sync files them.
  await db.sql(`UPDATE ${schema}.cards SET created_at = now() - interval '6 minutes'`, []);
  // A rejected submit counts an attempt and backs off; a busy tracker releases the card and stops the phase.
  tracker.nextSubmit = "fail";
  expect(await api.sync({ force: true })).toMatchObject({ ran: true, filed: 2, failed: 1 });
  expect(onError).toHaveBeenCalledTimes(1);
  onError.mockClear();
  const [failed] = await db.sql(
    `SELECT sync_attempts, filing_since, next_file_at > now() AS backoff FROM ${schema}.cards WHERE tracker_ref IS NULL`,
    [],
  );
  expect(failed).toMatchObject({ sync_attempts: 1, filing_since: null, backoff: true });
  // Past the backoff, so the next sync tries it again.
  await db.sql(`UPDATE ${schema}.cards SET next_file_at = now() - interval '1 second' WHERE tracker_ref IS NULL`, []);
  tracker.nextSubmit = "busy";
  expect(await api.sync({ force: true })).toMatchObject({ ran: true, filed: 0, throttled: true });
  const [released] = await db.sql(`SELECT sync_attempts, filing_since FROM ${schema}.cards WHERE tracker_ref IS NULL`, []);
  expect(released).toMatchObject({ sync_attempts: 1, filing_since: null });
  expect(await api.sync({ force: true })).toMatchObject({ ran: true, filed: 1, failed: 0 });

  const refs = await db.sql(`SELECT id::text AS id, tracker_ref FROM ${schema}.cards`, []);
  const refOf = (id: string) => String(refs.find((r) => r.id === id)?.tracker_ref);
  tracker.states.set(refOf(card.id), { stage: "planned", published: true, title: "Export cards to CSV" });
  tracker.states.set(refOf(twin.id), { stage: "planned", published: true, duplicateOf: refOf(card.id) });
  expect(await api.sync({ force: true })).toMatchObject({ ran: true, changed: 2 });

  await api.vote(carol, card.id, true);
  expect((await api.sync({ force: true })).weights).toBeGreaterThan(0);
  expect(tracker.pushed.some((s) => s.ref === refOf(card.id) && s.voters === 1)).toBe(true);

  const listed = (await api.list(carol, { kind: "feature" })).cards;
  expect(listed.find((c) => c.id === card.id)).toMatchObject({ title: "Export cards to CSV", stage: "planned" });
  expect(listed.find((c) => c.id === twin.id)?.duplicateOf).toBe(card.id);
  expect(await api.updates(alice)).toMatchObject({ unread: 1 });

  expect((await api.forgetUser("carol")).cardsDeleted).toBe(1);
  await api.sync({ force: true });
  await settled();
  expect(tracker.withdrawn).toContain(refOf(gone.id));
  expect(onError).not.toHaveBeenCalled();
}

/** Runs the scenario in fresh schemas and drops them again. */
export async function runScenario(name: string, db: Driver) {
  const manual = schemaName(`${name}_m`);
  const tracked = schemaName(`${name}_t`);
  try {
    await manualBoard(db, manual);
    await trackedBoard(db, tracked);
  } finally {
    for (const s of [manual, tracked]) await db.sql(`DROP SCHEMA IF EXISTS ${s} CASCADE`, []);
  }
}
