import { describe, expect, it, vi } from "vitest";

import { BoardError, type BoardUser, type Card, type CreatedCard, type Transaction } from "../src/index.js";
import { retryDeadlocks } from "../src/storage.js";
import { alice, bob, board, carol, make, op, published, request, sql, S, transaction } from "./helpers.js";

type B = Awaited<ReturnType<typeof board>>;

const dave: BoardUser = { id: "dave" };
const find = async (b: B, user: BoardUser, id: string, kind: "feature" | "bug" = "feature"): Promise<Card | undefined> =>
  (await b.api.list(user, { kind })).cards.find((c) => c.id === id);
const counts = async (id: string) => {
  const [row] = await sql(`SELECT vote_count, weight FROM ${S}.cards WHERE id = $1`, [id]);
  return [Number(row!.vote_count), Number(row!.weight)];
};

describe("team cards", () => {
  it("are published, shared, written by the team and open for votes", async () => {
    const created: CreatedCard[] = [];
    const background: Promise<unknown>[] = [];
    const b = await board({ onCardCreated: (c) => void created.push(c), waitUntil: (p) => void background.push(p) });
    const { card } = await b.api.create(op, { kind: "feature", title: "Export to CSV", body: "Download all data", asTeam: true });
    expect(card).toMatchObject({ author: "team", published: true, shareable: true, mine: false, editable: true, hidden: false });

    const seen = await find(b, bob, card.id);
    expect(seen).toMatchObject({ author: "team", published: true, mine: false, editable: false });
    expect(seen).not.toHaveProperty("shareable");
    expect((await b.api.vote(bob, card.id, true)).card).toMatchObject({ voters: 1, votedByMe: true });
    expect((await b.api.vote(op, card.id, true)).card).toMatchObject({ voters: 2 });

    await Promise.all(background);
    expect(created).toEqual([expect.objectContaining({ id: card.id, authorId: null, author: "team" })]);
    // Nobody follows a team card by writing it.
    expect(await sql(`SELECT user_id FROM ${S}.follows WHERE card_id = $1 ORDER BY user_id`, [card.id])).toEqual([
      { user_id: "bob" },
      { user_id: "op" },
    ]);
  });

  it("are for operators only and skip the per-user limits and the space limit", async () => {
    const b = await board({ limits: { openCardsPerUser: 1, cardsPerDay: 1, cardsPerSpacePerDay: 1 } });
    await expect(b.api.create(alice, { kind: "feature", title: "Not a team", asTeam: true })).rejects.toMatchObject({ code: "forbidden" });
    await expect(b.api.create(op, { kind: "feature", title: "Bad flag", asTeam: "yes" as never })).rejects.toMatchObject({ code: "invalid" });
    await b.api.create(op, { kind: "feature", title: "Team one", asTeam: true });
    await b.api.create(op, { kind: "feature", title: "Team two", asTeam: true });
    await b.api.create(op, { kind: "feature", title: "Own card" });
    await b.api.create(op, { kind: "feature", title: "Team three", asTeam: true });
    // An operator's own card is a user card and counts toward the space limit.
    await expect(b.api.create(bob, { kind: "feature", title: "Bob's card" })).rejects.toMatchObject({
      code: "limit",
      detail: { limit: "cardsPerSpacePerDay" },
    });
  });

  it("are edited by operators at any time, never by users, and are always shared", async () => {
    const b = await board();
    const { card } = await b.api.create(op, { kind: "feature", title: "Team card", asTeam: true });
    await b.api.setStage(op, card.id, "planned");
    const { card: edited } = await b.api.edit(op, card.id, { title: "Better wording", body: "Clear text" });
    expect(edited).toMatchObject({ title: "Better wording", body: "Clear text", stage: "planned", author: "team" });
    await expect(b.api.edit(bob, card.id, { title: "Mine now" })).rejects.toMatchObject({ code: "forbidden" });
    await expect(b.api.edit(op, card.id, { shareable: false })).rejects.toMatchObject({ code: "conflict" });
    await expect(b.api.remove(bob, card.id)).rejects.toMatchObject({ code: "forbidden" });
    await b.api.hide(op, card.id);
    await expect(b.api.edit(bob, card.id, { title: "Hidden one" })).rejects.toMatchObject({ code: "not_found" });
  });

  it("are deleted by operators only while nothing is merged into them", async () => {
    const b = await board();
    const { card } = await b.api.create(op, { kind: "feature", title: "Team card", asTeam: true });
    const { card: user } = await b.api.create(alice, { kind: "feature", title: "User card" });
    await b.api.merge(op, user.id, card.id);
    await expect(b.api.remove(op, card.id)).rejects.toMatchObject({ code: "conflict", message: "Unmerge or move its cards first" });
    await b.api.unmerge(op, user.id);
    await b.api.remove(op, card.id);
    expect(await find(b, op, card.id)).toBeUndefined();
  });

  it("are written through POST /cards with asTeam", async () => {
    const b = await board();
    const res = await request(b, "POST", "/cards", { user: op, body: { kind: "bug", title: "Known issue", asTeam: true } });
    expect(res.status).toBe(201);
    expect((await res.json()).card).toMatchObject({ author: "team", published: true });
    const refused = await request(b, "POST", "/cards", { user: bob, body: { kind: "bug", title: "Known issue", asTeam: true } });
    expect(refused.status).toBe(403);
  });
});

describe("merge and unmerge", () => {
  it("shows the merged card as merged into the other card with its stage, and unmerge restores its own", async () => {
    const b = await board();
    const target = await published(b, bob, "Dark mode");
    await b.api.setStage(op, target.id, "planned");
    const { card: a } = await b.api.create(alice, { kind: "feature", title: "Night theme" });

    const { card } = await b.api.merge(op, a.id, target.id);
    expect(card).toMatchObject({ mergedInto: { id: target.id, title: "Dark mode", stage: "planned" }, stage: "planned", ownStage: "received" });
    expect(await find(b, alice, a.id)).toMatchObject({ mergedInto: { id: target.id, title: "Dark mode", stage: "planned" }, stage: "planned" });
    expect(await find(b, alice, a.id)).not.toHaveProperty("ownStage");
    // Merged cards do not show up in similar-card hints.
    expect((await b.api.similar(op, { kind: "feature", text: "night theme" })).cards).toEqual([]);

    const { card: back } = await b.api.unmerge(op, a.id);
    expect(back).toMatchObject({ mergedInto: null, stage: "received" });
    expect(await b.api.unmerge(op, a.id)).toMatchObject({ card: { mergedInto: null } });
  });

  it("refuses unpublished, hidden, merged and other-kind targets, cards with merges, and other spaces", async () => {
    const b = await board();
    const target = await published(b, bob, "Target");
    const { card: a } = await b.api.create(alice, { kind: "feature", title: "Card A" });
    const c = await published(b, alice, "Card C");
    const { card: unpublished } = await b.api.create(bob, { kind: "feature", title: "Unpublished" });
    const hidden = await published(b, bob, "Hidden");
    await b.api.hide(op, hidden.id);
    const { card: unshared } = await b.api.create(bob, { kind: "feature", title: "Unshared", shareable: false });
    const bug = await published(b, bob, "A bug", "bug");
    const elsewhere = await published(b, { id: "zed", space: "acme" }, "Other space");

    const conflict = { code: "conflict", detail: { field: "into" } };
    await expect(b.api.merge(op, a.id, a.id)).rejects.toMatchObject(conflict);
    await expect(b.api.merge(op, a.id, unpublished.id)).rejects.toMatchObject(conflict);
    await expect(b.api.merge(op, a.id, unshared.id)).rejects.toMatchObject(conflict);
    await expect(b.api.merge(op, a.id, hidden.id)).rejects.toMatchObject(conflict);
    await expect(b.api.merge(op, a.id, bug.id)).rejects.toMatchObject(conflict);
    await b.api.merge(op, c.id, target.id);
    await expect(b.api.merge(op, a.id, c.id)).rejects.toMatchObject({ ...conflict, message: "That card is merged itself" });
    const other = await published(b, carol, "Other");
    await expect(b.api.merge(op, target.id, other.id)).rejects.toMatchObject(conflict);
    // FB-0007: a card of another space does not exist here, so the answer is the same as for a made-up id.
    await expect(b.api.merge(op, a.id, elsewhere.id)).rejects.toMatchObject({ code: "not_found", detail: { field: "into" } });
    await expect(b.api.merge(op, a.id, "00000000-0000-4000-8000-000000000000")).rejects.toMatchObject({ code: "not_found" });
    await expect(b.api.merge(op, a.id, "nope")).rejects.toMatchObject({ code: "invalid", detail: { field: "into" } });
    await expect(b.api.merge(alice, a.id, target.id)).rejects.toMatchObject({ code: "forbidden" });
    await expect(b.api.unmerge(alice, c.id)).rejects.toMatchObject({ code: "forbidden" });
  });

  it("moves a merged card to another card in one step with one update", async () => {
    const b = await board();
    const one = await published(b, bob, "First target");
    const two = await published(b, carol, "Second target");
    await b.api.setStage(op, two.id, "planned");
    const { card: a } = await b.api.create(alice, { kind: "feature", title: "Moving card" });
    await b.api.merge(op, a.id, one.id);
    await b.api.markSeen(alice);
    expect(await counts(one.id)).toEqual([1, 1]);

    const { card } = await b.api.merge(op, a.id, two.id);
    expect(card.mergedInto).toEqual({ id: two.id, title: "Second target", stage: "planned" });
    expect(await counts(one.id)).toEqual([0, 0]);
    expect(await counts(two.id)).toEqual([1, 1]);
    const types = await sql(`SELECT type, merged_into, from_stage, to_stage FROM ${S}.card_events WHERE card_id = $1 ORDER BY id`, [a.id]);
    expect(types).toEqual([
      { type: "merged", merged_into: one.id, from_stage: "received", to_stage: "received" },
      { type: "merged", merged_into: two.id, from_stage: "received", to_stage: "planned" },
    ]);
    expect((await b.api.updates(alice)).updates).toEqual([
      expect.objectContaining({ type: "merged", cardId: a.id, from: "received", to: "planned", mergedInto: { id: two.id, title: "Second target" } }),
    ]);
  });

  it("is served by POST /cards/:id/merge and /unmerge", async () => {
    const b = await board();
    const target = await published(b, bob, "Target");
    const { card: a } = await b.api.create(alice, { kind: "feature", title: "Card A" });
    const res = await request(b, "POST", `/cards/${a.id}/merge`, { user: op, body: { into: target.id } });
    expect(res.status).toBe(200);
    expect((await res.json()).card.mergedInto.id).toBe(target.id);
    const bad = await request(b, "POST", `/cards/${a.id}/merge`, { user: op, body: { into: a.id } });
    expect(bad.status).toBe(409);
    const out = await request(b, "POST", `/cards/${a.id}/unmerge`, { user: op, body: {} });
    expect((await out.json()).card.mergedInto).toBeNull();
    expect((await request(b, "POST", `/cards/${a.id}/duplicate`, { user: op, body: { of: null } })).status).toBe(404);
  });
});

describe("distinct vote count", () => {
  it("counts each person once among the target's voters, the merged cards' voters and their authors", async () => {
    const b = await board();
    const target = await published(b, bob, "Target");
    const a = await published(b, alice, "Card A");
    await b.api.vote(carol, target.id, true);
    await b.api.vote(carol, a.id, true); // carol on both: once
    await b.api.vote(alice, target.id, true); // A's author also voted on the target: once
    await b.api.vote(bob, a.id, true); // the target's author: never
    await b.api.vote(dave, a.id, true);

    const { card } = await b.api.merge(op, a.id, target.id);
    expect(card.voters).toBe(3); // A keeps its own count for its author and operators
    expect((await find(b, carol, target.id))?.voters).toBe(3); // carol, alice, dave
    expect(await counts(target.id)).toEqual([3, 3]);

    // Unmerge removes A's people unless they voted on the target.
    await b.api.unmerge(op, a.id);
    expect(await counts(target.id)).toEqual([2, 2]); // carol, alice
  });

  it("refuses a vote on a merged card with the target, lets a vote be taken back, and recounts", async () => {
    const b = await board();
    const target = await published(b, bob, "Target");
    const a = await published(b, alice, "Card A");
    await b.api.vote(carol, a.id, true);
    await b.api.merge(op, a.id, target.id);
    expect(await counts(target.id)).toEqual([2, 2]);

    await expect(b.api.vote(dave, a.id, true)).rejects.toMatchObject({
      code: "conflict",
      message: "This request was merged",
      detail: { mergedInto: target.id },
    });
    const res = await request(b, "POST", `/cards/${a.id}/vote`, { user: dave, body: { on: true } });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: { code: "conflict", message: "This request was merged", detail: { mergedInto: target.id } } });

    expect((await b.api.vote(carol, a.id, false)).card).toMatchObject({ voters: 0, votedByMe: false });
    expect(await counts(target.id)).toEqual([1, 1]); // alice as A's author
    await b.api.vote(dave, target.id, true);
    await b.api.vote(alice, target.id, true);
    expect(await counts(target.id)).toEqual([2, 2]);
    await b.api.vote(dave, target.id, false);
    expect(await counts(target.id)).toEqual([1, 1]);
  });

  it("leaves hidden merged cards out and counts them again when shown", async () => {
    const b = await board();
    const target = await published(b, bob, "Target");
    const { card: a } = await b.api.create(alice, { kind: "feature", title: "Card A" });
    await b.api.merge(op, a.id, target.id);
    expect(await counts(target.id)).toEqual([1, 1]);
    await b.api.hide(op, a.id);
    expect(await counts(target.id)).toEqual([0, 0]);
    await b.api.hide(op, a.id, false);
    expect(await counts(target.id)).toEqual([1, 1]);
  });

  it("recounts after the merged card is deleted and after forgetUser", async () => {
    const b = await board();
    const target = await published(b, bob, "Target");
    const { card: a } = await b.api.create(alice, { kind: "feature", title: "Card A" });
    const c = await published(b, carol, "Card C");
    await b.api.vote(dave, c.id, true);
    await b.api.merge(op, a.id, target.id);
    await b.api.merge(op, c.id, target.id);
    expect(await counts(target.id)).toEqual([3, 3]); // alice, carol, dave

    await b.api.remove(alice, a.id);
    expect(await counts(target.id)).toEqual([2, 2]);
    await b.api.forgetUser("dave");
    expect(await counts(target.id)).toEqual([1, 1]);
    await b.api.forgetUser("carol"); // C stays published, anonymised: no author to count
    expect(await counts(target.id)).toEqual([0, 0]);
    expect((await find(b, op, c.id))?.mergedInto?.id).toBe(target.id);
  });

  it("keeps the count right under concurrent votes on the target and a merged card", async () => {
    const b = await board({ limits: { votesPerMinute: 1000 } });
    const target = await published(b, bob, "Target");
    const a = await published(b, alice, "Card A");
    for (const id of ["v1", "v2", "v3"]) await b.api.vote({ id }, a.id, true);
    await b.api.merge(op, a.id, target.id);
    await Promise.all([
      ...["w1", "w2", "w3", "w4"].map((id) => b.api.vote({ id }, target.id, true)),
      ...["v1", "v2"].map((id) => b.api.vote({ id }, a.id, false)),
    ]);
    expect(await counts(target.id)).toEqual([6, 6]); // alice, v3, w1..w4
  });
});

describe("auto-unmerge (FB-0014)", () => {
  async function mergedPair() {
    const onUpdate = vi.fn();
    const background: Promise<unknown>[] = [];
    const b = await board({ onUpdate, waitUntil: (p) => void background.push(p) });
    const target = await published(b, bob, "Target");
    const { card: a } = await b.api.create(alice, { kind: "feature", title: "Card A" });
    await b.api.vote(carol, target.id, true);
    await b.api.merge(op, a.id, target.id);
    await b.api.markSeen(alice);
    return { b, target, a, onUpdate, background };
  }
  /**
   * The merged card stands alone again, and its followers' unmerged update does
   * not name the receiving card, which they can no longer see: not in GET
   * /updates and not in onUpdate.
   */
  const expectReleased = async ({ b, target, a, onUpdate, background }: Awaited<ReturnType<typeof mergedPair>>) => {
    expect((await find(b, alice, a.id))?.mergedInto).toBeNull();
    expect(await counts(target.id)).toEqual([1, 1]);
    expect((await b.api.updates(alice)).updates).toEqual([
      { type: "unmerged", cardId: a.id, kind: "feature", title: "Card A", from: "received", to: "received", at: expect.any(String) },
    ]);
    await Promise.all(background);
    const unmerged = onUpdate.mock.calls.filter(([card]) => card.type === "unmerged");
    expect(unmerged).toHaveLength(1);
    expect(unmerged[0]![0]).not.toHaveProperty("mergedInto");
    expect(unmerged[0]![1]).toEqual(["alice"]);
  };

  it("releases the merged cards when the receiving card is unpublished", async () => {
    const pair = await mergedPair();
    await pair.b.api.publish(op, pair.target.id, { on: false });
    await expectReleased(pair);
  });

  it("releases the merged cards when the receiving card is hidden", async () => {
    const pair = await mergedPair();
    await pair.b.api.hide(op, pair.target.id);
    await expectReleased(pair);
  });

  it("releases the merged cards when its author un-shares the receiving card", async () => {
    const pair = await mergedPair();
    await pair.b.api.edit(bob, pair.target.id, { shareable: false });
    await expectReleased(pair);
  });

  it("names the receiving card again once followers can see it again", async () => {
    const pair = await mergedPair();
    await pair.b.api.hide(op, pair.target.id);
    await pair.b.api.hide(op, pair.target.id, false);
    expect((await pair.b.api.updates(alice)).updates).toEqual([
      expect.objectContaining({ type: "unmerged", cardId: pair.a.id, mergedInto: { id: pair.target.id, title: "Target" } }),
    ]);
  });

  it("never leaves a merge on a deleted card: a receiving card cannot be deleted", async () => {
    const { b, target } = await mergedPair();
    // A user's receiving card is published, so its author cannot delete it; a team card with merges is a conflict.
    await expect(b.api.remove(bob, target.id)).rejects.toMatchObject({ code: "conflict" });
  });
});

describe("updates through merges", () => {
  it("merge and unmerge reach only the merged card's followers, once each", async () => {
    const onUpdate = vi.fn();
    const background: Promise<unknown>[] = [];
    const b = await board({ onUpdate, waitUntil: (p) => void background.push(p) });
    const target = await published(b, bob, "Target");
    const a = await published(b, alice, "Card A");
    await b.api.vote(carol, a.id, true);
    await b.api.vote(dave, target.id, true);

    await b.api.merge(op, a.id, target.id);
    for (const user of [alice, carol]) {
      expect((await b.api.updates(user)).updates).toEqual([
        {
          type: "merged", cardId: a.id, kind: "feature", title: "Card A", from: "received", to: "received",
          mergedInto: { id: target.id, title: "Target" }, at: expect.any(String),
        },
      ]);
      await b.api.markSeen(user);
    }
    for (const user of [bob, dave, op]) expect((await b.api.updates(user)).unread).toBe(0);

    await b.api.unmerge(op, a.id);
    for (const user of [alice, carol]) expect((await b.api.updates(user)).updates).toMatchObject([{ type: "unmerged", cardId: a.id }]);
    for (const user of [bob, dave, op]) expect((await b.api.updates(user)).unread).toBe(0);

    await Promise.all(background);
    expect(onUpdate.mock.calls.map(([card, followers]) => [card.type, card.cardId, card.mergedInto, followers])).toEqual([
      ["merged", a.id, { id: target.id, title: "Target" }, ["alice", "carol"]],
      ["unmerged", a.id, { id: target.id, title: "Target" }, ["alice", "carol"]],
    ]);
  });

  it("stage changes of the receiving card reach the merged card's followers until it is unmerged", async () => {
    const onUpdate = vi.fn();
    const background: Promise<unknown>[] = [];
    const b = await board({ onUpdate, waitUntil: (p) => void background.push(p) });
    const target = await published(b, bob, "Target");
    const a = await published(b, alice, "Card A");
    await b.api.vote(carol, a.id, true);
    await b.api.merge(op, a.id, target.id);
    await b.api.markSeen(alice);
    await b.api.markSeen(carol);

    await b.api.setStage(op, target.id, "planned");
    expect((await b.api.updates(alice)).updates).toEqual([
      { type: "stage", cardId: a.id, kind: "feature", title: "Card A", from: "received", to: "planned", at: expect.any(String) },
    ]);
    expect((await b.api.updates(bob)).updates).toMatchObject([{ type: "stage", cardId: target.id, to: "planned" }]);

    await b.api.unmerge(op, a.id);
    await b.api.markSeen(alice);
    await b.api.setStage(op, target.id, "done");
    expect((await b.api.updates(alice)).unread).toBe(0);
    expect((await b.api.updates(bob)).updates).toMatchObject([{ type: "stage", cardId: target.id, to: "done" }]);

    await Promise.all(background);
    const stageCalls = onUpdate.mock.calls.filter(([card]) => card.type === "stage");
    expect(stageCalls.map(([card, followers]) => [card.cardId, card.to, followers])).toEqual([
      [target.id, "planned", ["bob", "alice", "carol"]],
      [target.id, "done", ["bob"]],
    ]);
  });
});

describe("visibility modes (FB-0009, FB-0014)", () => {
  it("in a private kind a team card is seen and voted on by every user and is the only card that receives merges", async () => {
    const b = await board({ visibility: { bug: "private" } });
    const { card: team } = await b.api.create(op, { kind: "bug", title: "Login fails on Safari", asTeam: true });
    const bobs = await published(b, bob, "Bob secret bug title", "bug");
    const { card: alices } = await b.api.create(alice, { kind: "bug", title: "Alice bug" });

    expect((await find(b, carol, team.id, "bug"))).toMatchObject({ author: "team" });
    expect((await b.api.vote(carol, team.id, true)).card.voters).toBe(1);
    expect((await b.api.similar(carol, { kind: "bug", text: "safari" })).cards.map((c) => c.id)).toEqual([team.id]);

    // alice cannot see bob's card, so it cannot receive her card.
    expect(await find(b, alice, bobs.id, "bug")).toBeUndefined();
    await expect(b.api.merge(op, alices.id, bobs.id)).rejects.toMatchObject({
      code: "conflict",
      message: "Only a card other users can see can receive merges",
      detail: { field: "into" },
    });
    const { card } = await b.api.merge(op, alices.id, team.id);
    expect(card.mergedInto).toMatchObject({ id: team.id, title: "Login fails on Safari" });
    expect((await find(b, alice, alices.id, "bug"))?.mergedInto?.id).toBe(team.id);
    expect((await b.api.updates(alice)).updates).toMatchObject([{ type: "merged", mergedInto: { id: team.id } }]);
  });

  it("in a resolved kind only a done card receives merges, and leaving done releases them", async () => {
    const b = await board({ visibility: { feature: "resolved" } });
    const target = await published(b, bob, "Target");
    const { card: a } = await b.api.create(alice, { kind: "feature", title: "Card A" });
    await expect(b.api.merge(op, a.id, target.id)).rejects.toMatchObject({ code: "conflict", detail: { field: "into" } });

    await b.api.setStage(op, target.id, "done");
    await b.api.merge(op, a.id, target.id);
    expect((await find(b, alice, a.id))?.mergedInto?.id).toBe(target.id);
    await b.api.markSeen(alice);

    await b.api.setStage(op, target.id, "planned");
    expect((await find(b, alice, a.id))?.mergedInto).toBeNull();
    expect(await find(b, alice, target.id)).toBeUndefined();
    expect((await b.api.updates(alice)).updates).toMatchObject([{ type: "unmerged", cardId: a.id }]);
  });
});

describe("one lock order (no deadlocks on Postgres)", () => {
  /** Statements per transaction, to check which card locks come first. */
  function recorded() {
    const txs: string[][] = [];
    const b = make({
      transaction: (fn) =>
        transaction((q) => {
          const log: string[] = [];
          txs.push(log);
          return fn((text, params) => {
            log.push(text);
            return q(text, params);
          });
        }),
    });
    return { b, txs };
  }
  const isGroupLock = (t: string) => t.includes("OR merged_into = ANY($1::uuid[])");
  // A user's rate-limit row is locked before the cards (vote, forgetUser), so it does not count here.
  const locksCards = (t: string) =>
    (/FOR UPDATE/.test(t) && !/\.rate_limits\b/.test(t)) || /UPDATE \S+\.cards\b/.test(t) || /DELETE FROM \S+\.(cards|votes)\b/.test(t) || /INSERT INTO \S+\.votes\b/.test(t);

  it("every transaction that changes a card or its votes locks the card group first", async () => {
    const { b, txs } = recorded();
    await b.api.migrate();
    const target = await published(b, bob, "Target");
    const other = await published(b, carol, "Other target");
    const a = await published(b, alice, "Card A");
    txs.length = 0;

    await b.api.vote(dave, a.id, true);
    await b.api.merge(op, a.id, target.id);
    await b.api.vote(dave, a.id, false);
    await b.api.vote(dave, target.id, true);
    await b.api.merge(op, a.id, other.id); // a move
    await b.api.hide(op, a.id);
    await b.api.hide(op, a.id, false);
    await b.api.unmerge(op, a.id);
    await b.api.merge(op, a.id, target.id);
    await b.api.setStage(op, target.id, "planned");
    await b.api.edit(bob, target.id, { shareable: false });
    await b.api.edit(bob, target.id, { shareable: true });
    await b.api.merge(op, a.id, target.id);
    await b.api.publish(op, target.id, { on: false });
    await b.api.merge(op, a.id, other.id);
    await b.api.forgetUser("dave");
    await b.api.remove(op, a.id).catch(() => undefined);

    const changing = txs.filter((log) => log.some(locksCards));
    expect(changing.length).toBeGreaterThan(15);
    for (const log of changing) {
      const first = log.findIndex(locksCards);
      expect(log.findIndex(isGroupLock), log[first]).toBe(first);
    }
  });

  it("runs a deadlock victim again, at most three times, and nothing else", async () => {
    const deadlock = Object.assign(new Error("deadlock detected"), { code: "40P01" });
    const prisma = Object.assign(new Error("Raw query failed"), { meta: { code: "40P01" } });
    let calls = 0;
    const failing = (errors: unknown[]) => (async (fn) => {
      calls++;
      const error = errors.shift();
      if (error) throw error;
      return fn(async () => []);
    }) as Transaction;

    expect(await retryDeadlocks(failing([deadlock, prisma]))(async () => "ok")).toBe("ok");
    expect(calls).toBe(3);
    calls = 0;
    await expect(retryDeadlocks(failing([deadlock, deadlock, deadlock]))(async () => "ok")).rejects.toBe(deadlock);
    expect(calls).toBe(3);
    calls = 0;
    const other = new BoardError("conflict", "No");
    await expect(retryDeadlocks(failing([other]))(async () => "ok")).rejects.toBe(other);
    expect(calls).toBe(1);
  });

  it("concurrent votes, merges, unmerges and hides on a merged pair all succeed", async () => {
    const b = await board({ limits: { votesPerMinute: 1000 } });
    const target = await published(b, bob, "Target");
    const a = await published(b, alice, "Card A");
    for (const id of ["v1", "v2", "v3"]) await b.api.vote({ id }, a.id, true);
    await b.api.merge(op, a.id, target.id);
    for (let round = 0; round < 8; round++) {
      const results = await Promise.allSettled([
        b.api.unmerge(op, a.id).then(() => b.api.merge(op, a.id, target.id)),
        b.api.vote({ id: "v1" }, a.id, round % 2 === 1),
        b.api.vote({ id: "v2" }, target.id, true),
        b.api.hide(op, a.id).then(() => b.api.hide(op, a.id, false)),
        b.api.hide(op, target.id, round % 2 === 0).then(() => b.api.hide(op, target.id, false)),
        b.api.vote({ id: "v3" }, a.id, false),
      ]);
      // A vote on a card that is merged or hidden at that moment is refused by design
      // (a BoardError); a database error such as a deadlock (40P01) is not.
      const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected" && !(r.reason instanceof BoardError));
      expect(failed.map((r) => String(r.reason))).toEqual([]);
      await expectConsistent();
      await b.api.merge(op, a.id, target.id);
      await expectConsistent();
    }
    expect((await find(b, op, a.id))?.mergedInto?.id).toBe(target.id);

    /**
     * Whatever order the runs took: no card is merged into a hidden, unpublished
     * or merged card, and the target's count and weight are the distinct people
     * behind it, recounted here from the votes and the merges.
     */
    async function expectConsistent() {
      expect(
        await sql(
          `SELECT c.id FROM ${S}.cards c JOIN ${S}.cards m ON m.id = c.merged_into
           WHERE m.hidden_at IS NOT NULL OR m.published_at IS NULL OR m.merged_into IS NOT NULL`,
          [],
        ),
      ).toEqual([]);
      // Each person once: voters of the target and of its visible merged cards, and
      // the authors of those cards, never the target's own author (factor 1 each).
      const [row] = await sql(
        `SELECT count(DISTINCT x.u)::int AS n FROM (
           SELECT v.user_id AS u FROM ${S}.votes v JOIN ${S}.cards c ON c.id = v.card_id
           WHERE c.id = $1::uuid OR (c.merged_into = $1::uuid AND c.hidden_at IS NULL)
           UNION ALL SELECT author_id FROM ${S}.cards WHERE merged_into = $1::uuid AND hidden_at IS NULL AND author_id IS NOT NULL) x
         WHERE x.u IS DISTINCT FROM (SELECT author_id FROM ${S}.cards WHERE id = $1::uuid)`,
        [target.id],
      );
      const n = Number(row!.n);
      expect(await counts(target.id)).toEqual([n, n]);
    }
  });
});

describe("tracker merges and segments under merges", () => {
  it("a stage change of the receiving card is one update for someone who follows both cards", async () => {
    const b = await board();
    const target = await published(b, bob, "Target");
    const a = await published(b, alice, "Card A");
    await b.api.vote(carol, a.id, true);
    await b.api.vote(carol, target.id, true);
    await b.api.merge(op, a.id, target.id);
    await b.api.markSeen(carol);
    await b.api.setStage(op, target.id, "planned");
    expect(await b.api.updates(carol)).toEqual({
      unread: 1,
      updates: [expect.objectContaining({ type: "stage", cardId: target.id, to: "planned" })],
    });
    expect((await b.api.updates(alice)).updates).toMatchObject([{ type: "stage", cardId: a.id, to: "planned" }]);
  });
});
