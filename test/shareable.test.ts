import { describe, expect, it } from "vitest";

import {
  formatCardForTracker,
  USER_INPUT_NOTICE,
  VISIBILITY_LINE,
  type BoardConfig,
  type BoardUser,
  type OutgoingCard,
  type Tracker,
  type TrackerStatus,
} from "../src/index.js";
import { alice, board, bob, carol, make, op, request, sql, S } from "./helpers.js";

type B = Awaited<ReturnType<typeof board>>;

/** The real default: nothing is shared unless the author ticks the box. */
const realBoard = (extra: Partial<BoardConfig> = {}) => board({ shareDefault: undefined, ...extra });

const ids = async (b: B, user: BoardUser, kind: "feature" | "bug" = "feature") =>
  (await b.api.list(user, { kind })).cards.map((c) => c.id);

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

const pastEditWindow = () => sql(`UPDATE ${S}.cards SET created_at = now() - interval '6 minutes'`, []);

describe("shareable tracer bullet", () => {
  it("share, publish, un-share through the handler", async () => {
    const b = await realBoard();
    const created = await request(b, "POST", "/cards", { user: alice, body: { kind: "feature", title: "Dark mode" } });
    const { card } = await created.json();
    expect(card.shareable).toBe(false);

    const refused = await request(b, "POST", `/cards/${card.id}/publish`, { user: op, body: { on: true } });
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatchObject({ code: "conflict", message: "The author did not share this card" });

    const shared = await request(b, "PATCH", `/cards/${card.id}`, { user: alice, body: { shareable: true } });
    expect(shared.status).toBe(200);
    expect((await shared.json()).card.shareable).toBe(true);
    expect((await request(b, "POST", `/cards/${card.id}/publish`, { user: op, body: { on: true } })).status).toBe(200);

    const seen = await (await request(b, "GET", "/cards?kind=feature", { user: bob })).json();
    expect(seen.cards.map((c: { id: string }) => c.id)).toEqual([card.id]);
    expect(seen.cards[0]).not.toHaveProperty("shareable");

    const unshared = await request(b, "PATCH", `/cards/${card.id}`, { user: alice, body: { shareable: false } });
    expect((await unshared.json()).card).toMatchObject({ shareable: false, published: true });
    expect((await (await request(b, "GET", "/cards?kind=feature", { user: bob })).json()).cards).toEqual([]);
    expect(await ids(b, alice)).toEqual([card.id]);
    expect(await ids(b, op)).toEqual([card.id]);
  });
});

describe("defaults and validation", () => {
  it("defaults to not shared for both kinds and says so in info", async () => {
    const b = await realBoard();
    const { info } = await b.api.list(alice, { kind: "feature" });
    expect(info.shareDefault).toEqual({ feature: false, bug: false });
    expect((await b.api.create(alice, { kind: "feature", title: "Feature" })).card.shareable).toBe(false);
    expect((await b.api.create(alice, { kind: "bug", title: "Bug report" })).card.shareable).toBe(false);
    expect((await b.api.create(alice, { kind: "bug", title: "Shared bug", shareable: true })).card.shareable).toBe(true);
  });

  it("takes the host's default per kind; the author can still untick", async () => {
    const b = await board({ shareDefault: { feature: true } });
    expect((await b.api.list(alice, { kind: "feature" })).info.shareDefault).toEqual({ feature: true, bug: false });
    expect((await b.api.create(alice, { kind: "feature", title: "Feature" })).card.shareable).toBe(true);
    expect((await b.api.create(alice, { kind: "bug", title: "Bug report" })).card.shareable).toBe(false);
    expect((await b.api.create(alice, { kind: "feature", title: "Private", shareable: false })).card.shareable).toBe(false);
  });

  it("rejects a bad shareDefault and a non-boolean shareable", async () => {
    expect(() => make({ shareDefault: { feature: "yes" } as never })).toThrow(/shareDefault.feature` must be true or false/);
    expect(() => make({ shareDefault: { idea: true } as never })).toThrow(/shareDefault` has an unknown kind "idea"/);
    expect(() => make({ shareDefault: true as never })).toThrow(/shareDefault` must be an object/);
    const b = await realBoard();
    await expect(b.api.create(alice, { kind: "feature", title: "Card", shareable: "yes" as never })).rejects.toMatchObject({
      code: "invalid",
      detail: { field: "shareable" },
    });
    const { card } = await b.api.create(alice, { kind: "feature", title: "Card" });
    await expect(b.api.edit(alice, card.id, { shareable: 1 as never })).rejects.toMatchObject({
      code: "invalid",
      detail: { field: "shareable" },
    });
  });

  it("lets only the author change sharing, at any time, also after publishing, moving and hiding", async () => {
    const b = await realBoard();
    const { card } = await b.api.create(alice, { kind: "feature", title: "Card", shareable: true });
    await b.api.publish(op, card.id);
    await b.api.setStage(op, card.id, "planned");
    await expect(b.api.edit(alice, card.id, { title: "New title" })).rejects.toMatchObject({ code: "conflict" });
    await expect(b.api.edit(bob, card.id, { shareable: false })).rejects.toMatchObject({ code: "forbidden" });
    await expect(b.api.edit(op, card.id, { shareable: false })).rejects.toMatchObject({ code: "forbidden" });
    expect((await b.api.edit(alice, card.id, { shareable: false })).card.shareable).toBe(false);
    // Not visible to bob any more: not_found, which reveals nothing.
    await expect(b.api.edit(bob, card.id, { shareable: true })).rejects.toMatchObject({ code: "not_found" });
    await b.api.hide(op, card.id);
    await expect(b.api.edit(alice, card.id, { shareable: true })).resolves.toBeDefined();
    // Mixed with a text change, the editable rule applies to the whole request.
    await expect(b.api.edit(alice, card.id, { title: "Other", shareable: false })).rejects.toMatchObject({ code: "conflict" });
    expect((await sql(`SELECT shareable FROM ${S}.cards WHERE id = $1`, [card.id]))[0]!.shareable).toBe(true);
  });

  it("operators may still unpublish a card that is not shared", async () => {
    const b = await realBoard();
    const { card } = await b.api.create(alice, { kind: "feature", title: "Card", shareable: true });
    await b.api.publish(op, card.id);
    await b.api.edit(alice, card.id, { shareable: false });
    await expect(b.api.publish(op, card.id)).rejects.toMatchObject({ code: "conflict" });
    expect((await b.api.publish(op, card.id, { on: false })).card.published).toBe(false);
  });
});

describe("tracker mode and trailer", () => {
  it("keeps a tracker-published card hidden from others until the author shares it", async () => {
    const tracker = new StubTracker();
    const b = await realBoard({ tracker });
    const { card } = await b.api.create(alice, { kind: "feature", title: "Tracked" });
    await pastEditWindow();
    await b.api.sync({ force: true });
    tracker.states.set("ref-1", { stage: "planned", published: true });
    await b.api.sync({ force: true });

    expect((await b.api.list(alice, { kind: "feature" })).cards[0]).toMatchObject({ published: true, shareable: false });
    expect(await ids(b, bob)).toEqual([]);
    await b.api.edit(alice, card.id, { shareable: true });
    expect(await ids(b, bob)).toEqual([card.id]);
  });

  it("sends the author's choice at filing to the tracker", async () => {
    const tracker = new StubTracker();
    const b = await realBoard({ tracker });
    await b.api.create(alice, { kind: "feature", title: "Private one" });
    await b.api.create(bob, { kind: "feature", title: "Shared one", shareable: true });
    await pastEditWindow();
    await b.api.sync({ force: true });
    // Cards created in the same instant may be filed in either order.
    expect(tracker.submitted.map((c) => [c.title, c.shareable]).sort()).toEqual([
      ["Private one", false],
      ["Shared one", true],
    ]);
  });

  it("formats the visibility line right after the kind line, never cut", () => {
    const base = { kind: "feature" as const, title: "T", body: "Body", context: { url: "/x" }, locale: "en" };
    expect(formatCardForTracker({ ...base, shareable: true }, { maxLength: 5000 }).body).toBe(
      `${USER_INPUT_NOTICE}\n\nBody\n\n---\nKind: Feature request\nVisibility: shared on the public board\nLocale: en\nurl: /x`,
    );
    expect(formatCardForTracker({ ...base, shareable: false }, { maxLength: 5000 }).body).toContain(
      "\nKind: Feature request\nVisibility: team only (author did not share)\n",
    );
    expect(VISIBILITY_LINE).toEqual({
      shared: "Visibility: shared on the public board",
      teamOnly: "Visibility: team only (author did not share)",
    });
    const tight = formatCardForTracker({ ...base, locale: null, body: "b".repeat(2000), shareable: false }, { maxLength: 500 });
    expect(tight.body.length).toBe(500);
    expect(tight.body.endsWith(`b…\n\n---\nKind: Feature request\n${VISIBILITY_LINE.teamOnly}`)).toBe(true);
  });
});

describe("exclusions everywhere", () => {
  async function publishedUnshared(b: B) {
    const { card } = await b.api.create(alice, { kind: "feature", title: "Export to spreadsheet", shareable: true });
    await b.api.publish(op, card.id);
    return card;
  }

  it("leaves a card that is not shared out of similar-card hints", async () => {
    const b = await realBoard();
    const card = await publishedUnshared(b);
    expect((await b.api.similar(bob, { kind: "feature", text: "spreadsheet" })).cards.map((c) => c.id)).toEqual([card.id]);
    await b.api.edit(alice, card.id, { shareable: false });
    expect((await b.api.similar(bob, { kind: "feature", text: "spreadsheet" })).cards).toEqual([]);
    expect((await b.api.similar(alice, { kind: "feature", text: "spreadsheet" })).cards.map((c) => c.id)).toEqual([card.id]);
  });

  it("keeps votes already cast, refuses new ones from others with not_found", async () => {
    const b = await realBoard();
    const card = await publishedUnshared(b);
    await b.api.vote(bob, card.id, true);
    await b.api.edit(alice, card.id, { shareable: false });
    await expect(b.api.vote(carol, card.id, true)).rejects.toMatchObject({ code: "not_found" });
    await expect(b.api.vote(bob, card.id, false)).rejects.toMatchObject({ code: "not_found" });
    const [own] = (await b.api.list(alice, { kind: "feature" })).cards;
    expect(own).toMatchObject({ voters: 1, weight: 1 });
  });

  it("gives other followers no updates while the card is not shared; the author still gets them", async () => {
    const b = await realBoard();
    const card = await publishedUnshared(b);
    await b.api.vote(bob, card.id, true);
    await b.api.edit(alice, card.id, { shareable: false });
    await b.api.setStage(op, card.id, "planned");
    expect((await b.api.updates(bob)).unread).toBe(0);
    expect((await b.api.updates(alice)).unread).toBe(1);
    await b.api.edit(alice, card.id, { shareable: true });
    expect((await b.api.updates(bob)).unread).toBe(1);
  });

  it("exports the flag; imported cards are not shared", async () => {
    const b = await realBoard({ shareDefault: { feature: true, bug: true } });
    await b.api.create(alice, { kind: "feature", title: "Shared card", shareable: true });
    await b.api.importCards([{ authorId: alice.id, kind: "feature", title: "Imported card" }]);
    const exported = await b.api.exportUser(alice.id);
    expect(exported.cards.map((c) => [c.title, c.shareable])).toEqual([
      ["Shared card", true],
      ["Imported card", false],
    ]);
  });
});
