import { describe, expect, it, vi } from "vitest";

import type { BoardConfig, BoardUser, Sql, Tracker, TrackerStatus, UpdatedCard } from "../src/index.js";
import { alice, board, bob, carol, op, published, request, sql, S } from "./helpers.js";

type B = Awaited<ReturnType<typeof board>>;

/** A tracker whose `states` map decides what the next sync reads back. */
class StubTracker implements Tracker {
  weightCapability = "none" as const;
  states = new Map<string, TrackerStatus>();
  private next = 0;
  async submit() {
    return { ref: `ref-${++this.next}` };
  }
  async statuses(refs: string[]) {
    return new Map(refs.filter((r) => this.states.has(r)).map((r) => [r, { ...this.states.get(r)! }]));
  }
}

const sync = (b: B) => b.api.sync({ force: true });
const eventCount = async () => Number((await sql(`SELECT count(*)::int AS n FROM ${S}.card_events`, []))[0]!.n);

/** A board with a tracker; `file` files a card and returns a setter for its tracker stage. */
async function tracked(extra: Partial<BoardConfig> = {}) {
  const tracker = new StubTracker();
  const b = await board({ tracker, ...extra });
  async function file(user: BoardUser, title: string) {
    const { card } = await b.api.create(user, { kind: "feature", title });
    await sql(`UPDATE ${S}.cards SET created_at = now() - interval '6 minutes'`, []);
    await sync(b);
    const ref = String((await sql(`SELECT tracker_ref FROM ${S}.cards WHERE id = $1`, [card.id]))[0]!.tracker_ref);
    const move = async (stage: TrackerStatus["stage"], isPublished = true) => {
      tracker.states.set(ref, { stage, published: isPublished });
      return sync(b);
    };
    return { card, move };
  }
  return { b, tracker, file };
}

const stage = (b: B, id: string, to: TrackerStatus["stage"], user: BoardUser = op) => b.api.setStage(user, id, to);
const unread = async (b: B, user: BoardUser) => (await b.api.updates(user, { limit: 0 })).unread;

describe("updates tracer bullet", () => {
  it("shows the author a tracker stage change once, until it is marked seen", async () => {
    const { b, file } = await tracked();
    const { card, move } = await file(alice, "Dark mode");
    expect(await unread(b, alice)).toBe(0);

    await move("planned", false);
    const res = await request(b, "GET", "/updates", { user: alice });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body).toEqual({
      unread: 1,
      updates: [{ type: "stage", cardId: card.id, kind: "feature", title: "Dark mode", from: "received", to: "planned", at: expect.any(String) }],
    });
    expect(Number.isNaN(Date.parse(body.updates[0].at))).toBe(false);

    const seen = await request(b, "POST", "/updates/seen", { user: alice, body: {} });
    expect(seen.status).toBe(200);
    expect(seen.headers.get("cache-control")).toBe("no-store");
    expect(await seen.json()).toEqual({ unread: 0 });
    expect(await (await request(b, "GET", "/updates", { user: alice })).json()).toEqual({ unread: 0, updates: [] });
  });

  it("writes no card event when sync finds no stage change", async () => {
    const { b, file } = await tracked();
    const { move } = await file(alice, "Same stage");
    await move("planned");
    expect(await eventCount()).toBe(1);
    await move("planned");
    await sync(b);
    expect(await eventCount()).toBe(1);
  });
});

describe("following", () => {
  it("voters follow from their vote on and stop when they withdraw it", async () => {
    const b = await board();
    const card = await published(b, alice, "Export to CSV");
    await stage(b, card.id, "planned");
    await b.api.vote(bob, card.id, true);
    // The change before Bob voted is not news to him; the author still has it.
    expect(await unread(b, bob)).toBe(0);
    expect(await unread(b, alice)).toBe(1);

    await stage(b, card.id, "done");
    expect((await b.api.updates(bob)).updates).toMatchObject([{ cardId: card.id, from: "planned", to: "done" }]);

    await b.api.vote(bob, card.id, false);
    expect(await unread(b, bob)).toBe(0);
    await b.api.vote(bob, card.id, true);
    expect(await unread(b, bob)).toBe(0); // a fresh follow: earlier updates are gone

    // Withdrawal rules never unfollow the author.
    await stage(b, card.id, "closed");
    expect(await unread(b, alice)).toBe(1);
    expect(await unread(b, bob)).toBe(1);
  });

  it("forgetUser deletes the user's follows and exportUser lists them", async () => {
    const b = await board();
    const card = await published(b, alice, "Shared filters");
    await b.api.vote(bob, card.id, true);
    const exported = await b.api.exportUser("bob");
    expect(exported.follows).toEqual([{ cardId: card.id, since: expect.any(String), seenAt: expect.any(String) }]);

    expect((await b.api.forgetUser("bob")).follows).toBe(1);
    await stage(b, card.id, "planned");
    expect(await unread(b, bob)).toBe(0);
    expect((await b.api.exportUser("bob")).follows).toEqual([]);
  });
});

describe("stages that count", () => {
  it("ignores reviewing and in_progress by default", async () => {
    const b = await board();
    const card = await published(b, alice, "Keyboard shortcuts");
    await stage(b, card.id, "reviewing");
    await stage(b, card.id, "in_progress");
    expect(await b.api.updates(alice)).toEqual({ unread: 0, updates: [] });
    expect(await eventCount()).toBe(2); // recorded, just not updates
  });

  it("applies a changed updateStages to existing events, per space, and [] turns updates off", async () => {
    const b = await board();
    const card = await published(b, alice, "Webhooks");
    await stage(b, card.id, "in_progress");

    expect(await unread(b, alice)).toBe(0);
    expect(await unread(await board({ updateStages: ["in_progress"] }), alice)).toBe(1);
    expect(await unread(await board({ settings: () => ({ updateStages: ["in_progress"] }) }), alice)).toBe(1);
    await stage(b, card.id, "done");
    expect(await unread(await board({ updateStages: [] }), alice)).toBe(0);
  });

  it("rejects unknown stages at startup", async () => {
    await expect(board({ updateStages: ["shipped" as never] })).rejects.toThrow(/updateStages/);
  });
});

describe("the feed", () => {
  it("has one entry per card with its latest change, newest first, and a limit", async () => {
    const b = await board();
    const first = await published(b, alice, "First card");
    const second = await published(b, alice, "Second card");
    await stage(b, first.id, "planned");
    await stage(b, second.id, "planned");
    await stage(b, first.id, "done");

    const all = await b.api.updates(alice);
    expect(all.unread).toBe(2);
    expect(all.updates.map((u) => [u.cardId, u.from, u.to])).toEqual([
      [first.id, "planned", "done"],
      [second.id, "received", "planned"],
    ]);
    const one = await b.api.updates(alice, { limit: 1 });
    expect(one).toEqual({ unread: 2, updates: [all.updates[0]] });
  });

  it("shows the card's current title", async () => {
    const b = await board();
    const card = await published(b, alice, "Old title");
    await stage(b, card.id, "planned");
    await b.api.publish(op, card.id, { title: "Rewritten title" });
    expect((await b.api.updates(alice)).updates[0]!.title).toBe("Rewritten title");
  });

  it("counts with a single query when limit is 0", async () => {
    let queries = 0;
    const counting: Sql = (text, params) => {
      queries++;
      return sql(text, params);
    };
    const background: Promise<unknown>[] = [];
    const b = await board({ sql: counting, waitUntil: (p) => void background.push(p) });
    const card = await published(b, alice, "Badge");
    await stage(b, card.id, "planned");
    await b.api.updates(alice, { limit: 0 }); // the lazy sync check runs at most once a minute
    await Promise.all(background);
    queries = 0;
    expect(await b.api.updates(alice, { limit: 0 })).toEqual({ unread: 1, updates: [] });
    expect(queries).toBe(1);
    queries = 0;
    expect((await b.api.updates(alice)).unread).toBe(1);
    expect(queries).toBe(1);
  });

  it("marks single cards or everything seen and ignores ids it does not know", async () => {
    const b = await board();
    const first = await published(b, alice, "First card");
    const second = await published(b, alice, "Second card");
    const foreign = await published(b, bob, "Bob's card");
    for (const card of [first, second, foreign]) await stage(b, card.id, "planned");

    expect(await b.api.markSeen(alice, [first.id, foreign.id, "nope", 42 as never, "00000000-0000-4000-8000-000000000000"]))
      .toEqual({ unread: 1 });
    expect((await b.api.updates(alice)).updates.map((u) => u.cardId)).toEqual([second.id]);
    expect(await unread(b, bob)).toBe(1); // Alice's call never touches Bob's follows
    expect(await b.api.markSeen(alice, [])).toEqual({ unread: 1 });
    expect(await b.api.markSeen(alice)).toEqual({ unread: 0 });

    const many = Array.from({ length: 101 }, () => first.id);
    await expect(b.api.markSeen(alice, many)).rejects.toMatchObject({ code: "invalid" });
  });
});

describe("visibility", () => {
  it("leaves out hidden cards, other spaces and cards the user may no longer see", async () => {
    const b = await board();
    const hidden = await published(b, alice, "Hidden later");
    const unpublished = await published(b, alice, "Unpublished later");
    await b.api.vote(bob, hidden.id, true);
    await b.api.vote(bob, unpublished.id, true);
    for (const card of [hidden, unpublished]) await stage(b, card.id, "planned");
    expect(await unread(b, bob)).toBe(2);

    await b.api.hide(op, hidden.id);
    await b.api.publish(op, unpublished.id, { on: false });
    expect(await b.api.updates(bob)).toEqual({ unread: 0, updates: [] });
    // The author still sees her unpublished card, but nobody sees a hidden one.
    expect((await b.api.updates(alice)).updates.map((u) => u.cardId)).toEqual([unpublished.id]);
    await b.api.hide(op, hidden.id, false);
    expect(await unread(b, bob)).toBe(1);

    // Visibility per kind: once features are private, voters no longer get their updates.
    const strict = await board({ visibility: { feature: "private" } });
    expect(await unread(strict, bob)).toBe(0);
    expect(await unread(strict, alice)).toBe(2);
  });

  it("never crosses spaces", async () => {
    const b = await board();
    const anna = { id: "anna", space: "acme" };
    const card = await published(b, anna, "Acme card");
    await stage(b, card.id, "planned", { id: "op", space: "acme" });
    expect(await unread(b, anna)).toBe(1);
    expect(await unread(b, { id: "anna" })).toBe(0);
    expect(await unread(b, { id: "anna", space: "other" })).toBe(0);
    expect(await b.api.markSeen({ id: "anna" })).toEqual({ unread: 0 });
    expect(await unread(b, anna)).toBe(1); // marking seen in another space changed nothing here
  });
});

describe("operator stage changes", () => {
  it("reach followers but not the operator who made them, merged cards included", async () => {
    const b = await board();
    const card = await published(b, alice, "Original");
    const dup = await published(b, carol, "Same thing");
    await b.api.vote(op, card.id, true);
    await b.api.vote(bob, dup.id, true);
    await b.api.merge(op, dup.id, card.id);
    await b.api.markSeen(bob);
    await b.api.markSeen(carol);

    await stage(b, card.id, "planned");
    expect(await unread(b, op)).toBe(0);
    expect((await b.api.updates(alice)).updates).toMatchObject([{ type: "stage", cardId: card.id, to: "planned" }]);
    for (const user of [bob, carol]) {
      expect((await b.api.updates(user)).updates).toMatchObject([{ type: "stage", cardId: dup.id, from: "received", to: "planned" }]);
    }
  });

  it("records nothing when the stage does not change", async () => {
    const b = await board();
    const card = await published(b, alice, "Still received");
    await stage(b, card.id, "received");
    expect(await eventCount()).toBe(0);
  });
});

describe("onUpdate", () => {
  function hooked(onUpdate: BoardConfig["onUpdate"]) {
    const background: Promise<unknown>[] = [];
    const onError = vi.fn();
    const waitUntil = (p: Promise<unknown>) => void background.push(p);
    return { background, onError, extra: { onUpdate, onError, waitUntil } };
  }

  it("is called once per qualifying change after sync, with the followers who can see the card", async () => {
    const calls: [UpdatedCard, string[]][] = [];
    const { background, extra } = hooked(async (card, followers) => void calls.push([card, followers]));
    const { b, file } = await tracked(extra);
    const { card, move } = await file(alice, "Hooked card");
    await move("reviewing");
    await b.api.vote(bob, card.id, true);
    await move("in_progress");
    expect(calls).toEqual([]);

    await move("planned");
    await b.api.vote(carol, card.id, true); // after the change: not a follower for it
    await Promise.all(background);
    expect(calls).toEqual([
      [
        {
          type: "stage", cardId: card.id, kind: "feature", title: "Hooked card", from: "in_progress", to: "planned",
          at: expect.any(String), eventId: expect.any(String), space: "default",
        },
        ["alice", "bob"],
      ],
    ]);
  });

  it("leaves out the acting operator and is not called for hidden cards", async () => {
    const calls: [UpdatedCard, string[]][] = [];
    const { background, extra } = hooked((card, followers) => void calls.push([card, followers]));
    const b = await board(extra);
    const card = await published(b, alice, "Operator moved");
    const hidden = await published(b, alice, "Hidden card");
    await b.api.vote(op, card.id, true);
    await b.api.hide(op, hidden.id);
    await stage(b, card.id, "planned");
    await stage(b, hidden.id, "planned");
    await Promise.all(background);
    expect(calls.map(([c, f]) => [c.cardId, f])).toEqual([[card.id, ["alice"]]]);
  });

  it("never changes the sync result: a throwing hook goes to onError", async () => {
    const boom = new Error("hook failed");
    const throwing = hooked(() => {
      throw boom;
    });
    const t1 = await tracked(throwing.extra);
    const first = await t1.file(alice, "Throwing hook");
    const result = await first.move("planned");
    expect(result).toMatchObject({ ran: true, changed: 1 });
    expect(result.error).toBeUndefined();
    await Promise.all(throwing.background);
    expect(throwing.onError).toHaveBeenCalledWith(boom, { where: "onUpdate", cardId: first.card.id });
  });

  it("does not hold up sync while a hook never settles", async () => {
    const hanging = hooked(() => new Promise<void>(() => {}));
    const t2 = await tracked(hanging.extra);
    const second = await t2.file(bob, "Hanging hook");
    await expect(second.move("done")).resolves.toMatchObject({ changed: 1 });
    expect(await unread(t2.b, bob)).toBe(1); // the feed does not depend on the hook
  });
});

describe("retention", () => {
  it("ignores card events older than 180 days and sync prunes them", async () => {
    const b = await board();
    const card = await published(b, alice, "Old news");
    await stage(b, card.id, "planned");
    await sql(`UPDATE ${S}.follows SET seen_at = now() - interval '200 days', created_at = now() - interval '200 days'`, []);
    await sql(`UPDATE ${S}.card_events SET at = now() - interval '181 days'`, []);
    expect(await unread(b, alice)).toBe(0);

    // No tracker: housekeeping still runs. On a real pool the lazy sync started by unread() may
    // still hold the lock, so the forced run can report "running": retry until one prunes.
    await vi.waitFor(async () => {
      await sync(b);
      expect(await eventCount()).toBe(0);
    });
  });
});

describe("routes", () => {
  it("answer 401 without a user and 400 for a bad limit or body", async () => {
    const b = await board();
    for (const [method, path] of [["GET", "/updates"], ["POST", "/updates/seen"]] as const) {
      const res = await request(b, method, path, method === "POST" ? { body: {} } : {});
      expect(res.status).toBe(401);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    for (const limit of ["51", "-1", "abc", "1.5"]) {
      expect((await request(b, "GET", `/updates?limit=${limit}`, { user: alice })).status).toBe(400);
    }
    expect(await (await request(b, "GET", "/updates?limit=0", { user: alice })).json()).toEqual({ unread: 0, updates: [] });
    const bad = await request(b, "POST", "/updates/seen", { user: alice, body: { cardIds: "all" } });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: { code: "invalid", detail: { field: "cardIds" } } });
  });

  it("POST /updates/seen with an empty JSON body clears everything, with cardIds only those", async () => {
    const b = await board();
    const first = await published(b, alice, "First card");
    const second = await published(b, alice, "Second card");
    for (const card of [first, second]) await stage(b, card.id, "planned");
    const some = await request(b, "POST", "/updates/seen", { user: alice, body: { cardIds: [first.id] } });
    expect(await some.json()).toEqual({ unread: 1 });
    const all = await request(b, "POST", "/updates/seen", { user: alice, body: "", headers: { "content-type": "application/json" } });
    expect(all.status).toBe(200);
    expect(await all.json()).toEqual({ unread: 0 });
  });
});
