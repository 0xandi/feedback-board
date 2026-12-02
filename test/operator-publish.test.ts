/**
 * FB-0009 amendment of 2026-12-01: with a tracker, operators publish and
 * unpublish on the board too. The board keeps the operator decision next to
 * the tracker's state; sync never changes it and never overwrites text the
 * operator rewrote. The stage stays with the tracker.
 */
import { describe, expect, it } from "vitest";

import type { BoardConfig, BoardUser, OutgoingCard, Tracker, TrackerStatus } from "../src/index.js";
import { alice, board, bob, op, request, sql, S } from "./helpers.js";

type B = Awaited<ReturnType<typeof board>>;

/** A tracker in memory: `states` decides what the next sync reads back. */
class StubTracker implements Tracker {
  weightCapability = "none" as const;
  states = new Map<string, TrackerStatus>();
  submitted: OutgoingCard[] = [];
  async submit(card: OutgoingCard) {
    this.submitted.push(card);
    return { ref: `ref-${this.submitted.length}` };
  }
  async statuses(refs: string[]) {
    return new Map(refs.filter((r) => this.states.has(r)).map((r) => [r, { ...this.states.get(r)! }]));
  }
}

const ids = async (b: B, user: BoardUser) => (await b.api.list(user, { kind: "feature" })).cards.map((c) => c.id);

/** A forced sync that really ran (a lazy sync started by a read may hold the lock for a moment). */
async function syncNow(b: B) {
  for (let i = 0; i < 50; i++) {
    const result = await b.api.sync({ force: true });
    if (result.ran) return result;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("sync never ran");
}

/** A board with a tracker and one card of alice's, filed as ref-1. */
async function tracked(extra: Partial<BoardConfig> = {}) {
  const tracker = new StubTracker();
  const b = await board({ tracker, ...extra });
  const { card } = await b.api.create(alice, { kind: "feature", title: "Dark mode", body: "Please add it" });
  await sql(`UPDATE ${S}.cards SET created_at = now() - interval '6 minutes'`, []);
  await syncNow(b);
  expect(tracker.submitted).toHaveLength(1);
  return { b, tracker, card };
}

describe("operator publish with a tracker", () => {
  it("publishes a shareable card the tracker has not published; a following sync does not hide it", async () => {
    const { b, tracker, card } = await tracked();
    tracker.states.set("ref-1", { stage: "reviewing", published: false });
    await syncNow(b);
    expect(await ids(b, bob)).toEqual([]);

    const { card: after } = await b.api.publish(op, card.id);
    expect(after.published).toBe(true);
    expect(await ids(b, bob)).toEqual([card.id]);

    await syncNow(b);
    expect(await ids(b, bob)).toEqual([card.id]);
    expect((await b.api.list(bob, { kind: "feature" })).cards[0]).toMatchObject({ published: true, stage: "reviewing" });
  });

  it("unpublishes a card the tracker marks published: hidden at once and after the next sync", async () => {
    const { b, tracker, card } = await tracked();
    tracker.states.set("ref-1", { stage: "planned", published: true });
    await syncNow(b);
    expect(await ids(b, bob)).toEqual([card.id]);

    const res = await request(b, "POST", `/cards/${card.id}/publish`, { user: op, body: { on: false } });
    expect(res.status).toBe(200);
    expect((await res.json()).card.published).toBe(false);
    expect(await ids(b, bob)).toEqual([]);

    await syncNow(b);
    expect(await ids(b, bob)).toEqual([]);
    // The author still sees her card, with the tracker's stage.
    expect((await b.api.list(alice, { kind: "feature" })).cards[0]).toMatchObject({ id: card.id, published: false, stage: "planned" });
  });

  it("keeps a non-shareable card invisible to others whatever the operator decision", async () => {
    const { b, tracker, card } = await tracked({ shareDefault: undefined });
    tracker.states.set("ref-1", { stage: "planned", published: true });
    await syncNow(b);
    // Unpublished by the operator: stays hidden even once the author shares it.
    const { card: off } = await b.api.publish(op, card.id, { on: false });
    expect(off).toMatchObject({ published: false, shareable: false });
    await b.api.edit(alice, card.id, { shareable: true });
    expect(await ids(b, bob)).toEqual([]);
    await b.api.edit(alice, card.id, { shareable: false });

    // With a tracker the decision is recorded before the author shares (no conflict),
    // but the card stays invisible to others until she does.
    const res = await request(b, "POST", `/cards/${card.id}/publish`, { user: op, body: { on: true } });
    expect(res.status).toBe(200);
    expect((await res.json()).card).toMatchObject({ published: true, shareable: false });
    expect(await ids(b, bob)).toEqual([]);
    await syncNow(b);
    expect(await ids(b, bob)).toEqual([]);

    await b.api.edit(alice, card.id, { shareable: true });
    expect(await ids(b, bob)).toEqual([card.id]);
    // The author withdraws consent after the operator published: hidden again.
    await b.api.edit(alice, card.id, { shareable: false });
    expect(await ids(b, bob)).toEqual([]);
    await syncNow(b);
    expect(await ids(b, bob)).toEqual([]);
  });

  it("after the tracker is removed, operators publish and unpublish through published_at again", async () => {
    const { b, card } = await tracked();
    await b.api.publish(op, card.id);
    const noTracker = await board();

    const { card: off } = await noTracker.api.publish(op, card.id, { on: false });
    expect(off.published).toBe(false);
    expect(await ids(noTracker, bob)).toEqual([]);
    expect(await sql(`SELECT operator_published, published_at FROM ${S}.cards WHERE id = $1`, [card.id])).toEqual([
      { operator_published: null, published_at: null },
    ]);

    // A leftover unpublish decision does not block publishing either.
    await b.api.publish(op, card.id, { on: false });
    const { card: on } = await noTracker.api.publish(op, card.id);
    expect(on.published).toBe(true);
    expect(await ids(noTracker, bob)).toEqual([card.id]);
  });

  it("keeps operator-rewritten text when the tracker brings different text", async () => {
    const { b, tracker, card } = await tracked();
    await b.api.publish(op, card.id, { title: "Dark theme", body: "A dark colour scheme" });
    tracker.states.set("ref-1", { stage: "planned", published: true, title: "Night mode from the tracker", body: "Tracker text" });
    await syncNow(b);

    const [seen] = (await b.api.list(bob, { kind: "feature" })).cards;
    expect(seen).toMatchObject({ id: card.id, title: "Dark theme", body: "A dark colour scheme", stage: "planned" });
    // search_text follows the operator's text, not the tracker's.
    expect((await b.api.similar(bob, { kind: "feature", text: "colour scheme" })).cards.map((c) => c.id)).toEqual([card.id]);
    expect((await b.api.similar(bob, { kind: "feature", text: "night tracker" })).cards).toEqual([]);
  });

  it("still takes tracker text for a card the operator did not rewrite", async () => {
    const { b, tracker, card } = await tracked();
    await b.api.publish(op, card.id);
    tracker.states.set("ref-1", { stage: "planned", published: true, title: "Dark theme", body: "Rewritten in the tracker" });
    await syncNow(b);
    expect((await b.api.list(bob, { kind: "feature" })).cards[0]).toMatchObject({ id: card.id, title: "Dark theme" });
  });

  it("leaves the stage with the tracker: setStage is forbidden", async () => {
    const { b, card } = await tracked();
    await expect(b.api.setStage(op, card.id, "planned")).rejects.toMatchObject({ code: "forbidden" });
    const res = await request(b, "POST", `/cards/${card.id}/stage`, { user: op, body: { stage: "planned" } });
    expect(res.status).toBe(403);
  });

  it("is still forbidden for users who are not operators", async () => {
    const { b, card } = await tracked();
    await expect(b.api.publish(bob, card.id)).rejects.toMatchObject({ code: "forbidden" });
  });

  it("unpublishing releases the cards merged into it (FB-0014)", async () => {
    const { b, tracker, card } = await tracked();
    tracker.states.set("ref-1", { stage: "planned", published: true });
    await syncNow(b);
    const { card: other } = await b.api.create(bob, { kind: "feature", title: "Dark theme please" });
    await b.api.merge(op, other.id, card.id);
    await b.api.publish(op, card.id, { on: false });
    expect((await b.api.list(bob, { kind: "feature" })).cards.find((c) => c.id === other.id)?.mergedInto).toBeNull();
  });
});
