import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  BoardError,
  TrackerBusyError,
  createBoard,
  type BoardConfig,
  type OutgoingCard,
  type Tracker,
  type TrackerState,
} from "../src/index.js";
import { testDb, type TestDb } from "./db.js";

const alice = { id: "alice" };
const bob = { id: "bob" };
const orgA = "org-a";
const orgB = "org-b";

let db: TestDb;
const sql: BoardConfig["sql"] = (text, params) => db.sql(text, params);

class FakeTracker implements Tracker {
  submitted: OutgoingCard[] = [];
  states = new Map<string, TrackerState>();
  busyAfter = Infinity;
  async submit(card: OutgoingCard) {
    if (this.submitted.length >= this.busyAfter) throw new TrackerBusyError();
    this.submitted.push(card);
    return { ref: `ref-${this.submitted.length}` };
  }
  async statuses(refs: string[]) {
    return new Map(refs.filter((r) => this.states.has(r)).map((r) => [r, this.states.get(r)!]));
  }
}

async function board(extra: Partial<BoardConfig> = {}) {
  const b = createBoard({ sql, schema: db.schema, ...extra });
  await b.migrate();
  return b;
}

beforeEach(async () => {
  db = await testDb();
});

afterEach(async () => {
  await db.close();
});

describe("visibility", () => {
  it("shows a user their own cards but not other users' unapproved cards", async () => {
    const b = await board();
    await b.create(alice, orgA, { kind: "feature", title: "Export to CSV" });

    expect((await b.list(alice, orgA)).map((c) => [c.title, c.mine])).toEqual([["Export to CSV", true]]);
    expect(await b.list(bob, orgA)).toEqual([]);
  });

  it("shows approved feature cards to the whole scope, never to another scope", async () => {
    const tracker = new FakeTracker();
    const b = await board({ tracker });
    await b.create(alice, orgA, { kind: "feature", title: "Dark mode" });
    await b.sync();
    tracker.states.set("ref-1", { stage: "planned", public: true });
    await b.sync();

    const seen = await b.list(bob, orgA);
    expect(seen.map((c) => [c.title, c.stage, c.mine])).toEqual([["Dark mode", "planned", false]]);
    expect(await b.list(bob, orgB)).toEqual([]);
  });

  it("keeps bugs private even when approved, unless bugs are a public kind", async () => {
    const tracker = new FakeTracker();
    const b = await board({ tracker });
    await b.create(alice, orgA, { kind: "bug", title: "Login button broken" });
    await b.sync();
    tracker.states.set("ref-1", { stage: "reviewing", public: true });
    await b.sync();
    expect(await b.list(bob, orgA)).toEqual([]);

    const open = createBoard({ sql, schema: db.schema, tracker, publicKinds: ["feature", "bug"] });
    expect(await open.list(bob, orgA)).toHaveLength(1);
  });

  it("with visibility 'all' shows unapproved cards of public kinds", async () => {
    const b = await board({ visibility: "all" });
    await b.create(alice, orgA, { kind: "feature", title: "Bulk edit" });
    expect(await b.list(bob, orgA)).toHaveLength(1);
  });

  it("never exposes author ids, and names only when showAuthors is on", async () => {
    const resolveNames = async (ids: string[]) => new Map(ids.map((id) => [id, `Name of ${id}`]));
    const hidden = await board({ visibility: "all", resolveNames });
    await hidden.create(alice, orgA, { kind: "feature", title: "Bulk edit" });
    const [card] = await hidden.list(bob, orgA);
    expect(card).not.toHaveProperty("authorName");
    expect(JSON.stringify(card)).not.toContain("alice");

    const shown = createBoard({ sql, schema: db.schema, visibility: "all", showAuthors: true, resolveNames });
    expect((await shown.list(bob, orgA))[0]?.authorName).toBe("Name of alice");
  });
});

describe("create", () => {
  it.each([
    ["an unknown kind", { kind: "spam", title: "Hello there" }],
    ["a short title", { kind: "feature", title: "Hi" }],
    ["a long title", { kind: "feature", title: "x".repeat(121) }],
    ["a long body", { kind: "feature", title: "Fine title", body: "x".repeat(4001) }],
  ])("rejects %s", async (_name, input) => {
    const b = await board();
    await expect(b.create(alice, orgA, input as never)).rejects.toBeInstanceOf(BoardError);
  });

  it("limits cards per user per day", async () => {
    const b = await board({ limits: { cardsPerDay: 2 } });
    await b.create(alice, orgA, { kind: "feature", title: "One card" });
    await b.create(alice, orgA, { kind: "feature", title: "Two cards" });
    await expect(b.create(alice, orgA, { kind: "feature", title: "Three cards" })).rejects.toMatchObject({ code: "limit" });
    await expect(b.create(alice, orgB, { kind: "feature", title: "Other org" })).resolves.toBeDefined();
  });

  it("stores text as given, so SQL in a title is just text", async () => {
    const b = await board();
    const title = "x'); DROP TABLE feedback_board.cards; --";
    await b.create(alice, orgA, { kind: "feature", title });
    expect((await b.list(alice, orgA))[0]?.title).toBe(title);
  });
});

describe("vote", () => {
  it("counts one vote per user and lets them take it back", async () => {
    const b = await board({ visibility: "all" });
    const card = await b.create(alice, orgA, { kind: "feature", title: "Bulk edit" });

    expect(await b.vote(bob, orgA, card.id, true)).toBe(1);
    expect(await b.vote(bob, orgA, card.id, true)).toBe(1);
    expect((await b.list(bob, orgA))[0]).toMatchObject({ votes: 1, votedByMe: true });
    expect(await b.vote(bob, orgA, card.id, false)).toBe(0);
  });

  it("refuses votes on own, invisible, other-scope or malformed cards", async () => {
    const b = await board();
    const card = await b.create(alice, orgA, { kind: "feature", title: "Hidden card" });

    await expect(b.vote(alice, orgA, card.id, true)).rejects.toMatchObject({ code: "not_found" });
    await expect(b.vote(bob, orgA, card.id, true)).rejects.toMatchObject({ code: "not_found" });
    await expect(b.vote(bob, orgB, card.id, true)).rejects.toMatchObject({ code: "not_found" });
    await expect(b.vote(bob, orgA, "not-a-uuid", true)).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("sync", () => {
  it("sends only kind, title, body and fill time to the tracker", async () => {
    const tracker = new FakeTracker();
    const b = await board({ tracker });
    await b.create(alice, orgA, { kind: "bug", title: "Crash on save", body: "Steps", fillMs: 12000 });

    expect(await b.sync()).toMatchObject({ pushed: 1, failed: 0 });
    expect(tracker.submitted).toEqual([{ kind: "bug", title: "Crash on save", body: "Steps", fillMs: 12000 }]);
    expect(await b.sync()).toMatchObject({ pushed: 0 });
  });

  it("stops pushing when the tracker is busy and continues next run", async () => {
    const tracker = new FakeTracker();
    tracker.busyAfter = 1;
    const b = await board({ tracker });
    await b.create(alice, orgA, { kind: "feature", title: "First card" });
    await b.create(alice, orgA, { kind: "feature", title: "Second card" });

    expect(await b.sync()).toMatchObject({ pushed: 1, throttled: true });
    tracker.busyAfter = Infinity;
    expect(await b.sync()).toMatchObject({ pushed: 1, throttled: false });
  });

  it("gives up on a card after repeated tracker errors", async () => {
    const tracker = new FakeTracker();
    tracker.submit = async () => {
      throw new Error("form not found");
    };
    const b = await board({ tracker });
    await b.create(alice, orgA, { kind: "feature", title: "Doomed card" });
    for (let i = 0; i < 5; i++) expect(await b.sync()).toMatchObject({ failed: 1 });
    expect(await b.sync()).toMatchObject({ failed: 0 });
  });

  it("moves a card when the tracker's state changes", async () => {
    const tracker = new FakeTracker();
    const b = await board({ tracker });
    await b.create(alice, orgA, { kind: "feature", title: "Dark mode" });
    await b.sync();

    tracker.states.set("ref-1", { stage: "in_progress", public: false });
    expect(await b.sync()).toMatchObject({ updated: 1 });
    expect((await b.list(alice, orgA))[0]?.stage).toBe("in_progress");
    expect(await b.sync()).toMatchObject({ updated: 0 });
  });
});
