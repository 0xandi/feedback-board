import { describe, expect, it } from "vitest";

import { alice, bob, board, carol, make, op, published, request, sql, S } from "./helpers.js";

describe("tracer bullet", () => {
  it("creates and lists a card through the handler", async () => {
    const b = await board();
    const created = await request(b, "POST", "/cards", { user: alice, body: { kind: "feature", title: "Export to CSV" } });
    expect(created.status).toBe(201);
    const { card } = await created.json();
    expect(card).toMatchObject({ kind: "feature", title: "Export to CSV", stage: "received", mine: true, published: false });

    const mine = await request(b, "GET", "/cards?kind=feature", { user: alice });
    expect(mine.status).toBe(200);
    const body = await mine.json();
    expect(body.cards.map((c: { id: string }) => c.id)).toEqual([card.id]);
    expect(body.info).toMatchObject({ operator: false, tracker: false });

    const other = await request(b, "GET", "/cards?kind=feature", { user: bob });
    expect((await other.json()).cards).toEqual([]);

    const anonymous = await request(b, "GET", "/cards?kind=feature");
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toMatchObject({ error: { code: "unauthorized" } });
  });
});

const inA = (id: string) => ({ id, space: "a" });
const inB = (id: string) => ({ id, space: "b" });
const titles = (r: { cards: { title: string }[] }) => r.cards.map((c) => c.title);

describe("visibility", () => {
  it("shows authors their own cards at every stage, published or not", async () => {
    const b = await board();
    const { card } = await b.api.create(alice, { kind: "bug", title: "Login broken" });
    await b.api.setStage(op, card.id, "planned");
    expect(titles(await b.api.list(alice, { kind: "bug" }))).toEqual(["Login broken"]);
  });

  it("never shows unpublished cards to other users, in any mode", async () => {
    for (const mode of ["public", "resolved", "private"] as const) {
      const b = await board({ visibility: { feature: mode, bug: mode } });
      const { card } = await b.api.create(alice, { kind: "feature", title: `Unpublished ${mode}` });
      await b.api.setStage(op, card.id, "done");
      expect(titles(await b.api.list(bob, { kind: "feature" }))).toEqual([]);
      await b.api.publish(op, card.id);
      const expected = mode === "private" ? [] : [`Unpublished ${mode}`];
      expect(titles(await b.api.list(bob, { kind: "feature" }))).toEqual(expected);
      await sql(`DROP SCHEMA ${S} CASCADE`, []);
    }
  });

  it("resolved mode shows published cards only once done", async () => {
    const b = await board({ visibility: { bug: "resolved" } });
    const card = await published(b, alice, "Crash on save", "bug");
    expect(titles(await b.api.list(bob, { kind: "bug" }))).toEqual([]);
    await b.api.setStage(op, card.id, "done");
    expect(titles(await b.api.list(bob, { kind: "bug" }))).toEqual(["Crash on save"]);
  });

  it("private mode shows only own cards", async () => {
    const b = await board({ visibility: { feature: "private" } });
    await published(b, alice, "Dark mode");
    expect(titles(await b.api.list(bob, { kind: "feature" }))).toEqual([]);
    expect(titles(await b.api.list(alice, { kind: "feature" }))).toEqual(["Dark mode"]);
  });

  it("hidden overrides publication and authorship; operators still see it", async () => {
    const b = await board();
    const card = await published(b, alice, "Spam card");
    await b.api.hide(op, card.id);
    expect(titles(await b.api.list(bob, { kind: "feature" }))).toEqual([]);
    expect(titles(await b.api.list(alice, { kind: "feature" }))).toEqual([]);
    const seen = await b.api.list(op, { kind: "feature" });
    expect(seen.cards[0]).toMatchObject({ title: "Spam card", hidden: true });
    await b.api.hide(op, card.id, false);
    expect(titles(await b.api.list(bob, { kind: "feature" }))).toEqual(["Spam card"]);
  });

  it("gives operators every card with context and hidden, and nobody else those fields or author ids", async () => {
    const b = await board();
    await b.api.create(alice, { kind: "feature", title: "Bulk edit", context: { url: "/settings" } });
    const asOp = await b.api.list(op, { kind: "feature" });
    expect(asOp.info.operator).toBe(true);
    expect(asOp.cards[0]).toMatchObject({ title: "Bulk edit", context: { url: "/settings" }, hidden: false, filed: false });

    await b.api.publish(op, asOp.cards[0]!.id);
    const asBob = await b.api.list(bob, { kind: "feature" });
    const asAlice = await b.api.list(alice, { kind: "feature" });
    for (const card of [...asBob.cards, ...asAlice.cards]) {
      expect(card).not.toHaveProperty("context");
      expect(card).not.toHaveProperty("hidden");
      expect(card).not.toHaveProperty("filed");
    }
    expect(JSON.stringify([asBob, asAlice, asOp])).not.toContain("alice");
  });

  it("stores a context value whose 500-character cut splits an emoji, without the lone half", async () => {
    const b = await board();
    const long = "x".repeat(499) + "\u{1F600}";
    await b.api.create(alice, { kind: "bug", title: "Emoji at the edge", context: { note: long, ok: "\u{1F600}" } });
    const [card] = (await b.api.list(op, { kind: "bug" })).cards;
    expect(card!.context).toEqual({ note: "x".repeat(499), ok: "\u{1F600}" });
  });

  it("drops other users' done and closed cards after 90 days, not the author's", async () => {
    const b = await board();
    const card = await published(b, alice, "Old shipped thing");
    await b.api.setStage(op, card.id, "done");
    await sql(`UPDATE ${S}.cards SET stage_changed_at = now() - interval '91 days'`, []);
    expect(titles(await b.api.list(bob, { kind: "feature" }))).toEqual([]);
    expect(titles(await b.api.list(alice, { kind: "feature" }))).toEqual(["Old shipped thing"]);
  });

  it("drops a card merged into an old done card together with that card (FB-0014)", async () => {
    const b = await board();
    const x = await published(b, alice, "Old shipped thing");
    const y = await published(b, bob, "Same old thing");
    await b.api.merge(op, y.id, x.id);
    await b.api.setStage(op, x.id, "done");
    // The merged card's own stage stays received; it shows X's stage and goes by it.
    await sql(`UPDATE ${S}.cards SET stage_changed_at = now() - interval '91 days'`, []);
    expect(titles(await b.api.list(carol, { kind: "feature" }))).toEqual([]);
    expect(titles(await b.api.list(bob, { kind: "feature" }))).toEqual(["Same old thing"]);
  });

  it("shows author names only with showAuthors and resolveNames", async () => {
    const resolveNames = async (ids: string[]) => new Map(ids.map((id) => [id, `Name of ${id}`]));
    const b = await board({ resolveNames });
    await published(b, alice, "Bulk edit");
    expect((await b.api.list(bob, { kind: "feature" })).cards[0]).not.toHaveProperty("authorName");
    const shown = make({ resolveNames, showAuthors: true });
    expect((await shown.api.list(bob, { kind: "feature" })).cards[0]?.authorName).toBe("Name of alice");
  });

  it("returns info for the client", async () => {
    const b = await board({ visibility: { bug: "private" }, tabs: ["feature", "bug"], limits: { titleMax: 80 } });
    expect((await b.api.list(alice, { kind: "feature" })).info).toEqual({
      operator: false,
      tracker: false,
      kinds: ["feature", "bug"],
      tabs: ["feature", "bug"],
      visibility: { feature: "public", bug: "private" },
      shareDefault: { feature: true, bug: true },
      showAuthors: false,
      titleMax: 80,
      bodyMax: 4000,
    });
  });
});

describe("spaces", () => {
  it("never lists, votes, edits or acts on a card through another space", async () => {
    const b = await board();
    const { card } = await b.api.create(inA("alice"), { kind: "feature", title: "Space A card" });
    await b.api.publish(inA("op"), card.id);

    expect(titles(await b.api.list(inA("bob"), { kind: "feature" }))).toEqual(["Space A card"]);
    expect(titles(await b.api.list(inB("bob"), { kind: "feature" }))).toEqual([]);
    expect(titles(await b.api.list(inB("op"), { kind: "feature" }))).toEqual([]);
    expect(titles(await b.api.list(alice, { kind: "feature" }))).toEqual([]);
    expect((await b.api.similar(inB("bob"), { kind: "feature", text: "space card" })).cards).toEqual([]);

    await expect(b.api.vote(inB("bob"), card.id, true)).rejects.toMatchObject({ code: "not_found" });
    await expect(b.api.edit(inB("alice"), card.id, { title: "Moved" })).rejects.toMatchObject({ code: "not_found" });
    await expect(b.api.remove(inB("alice"), card.id)).rejects.toMatchObject({ code: "not_found" });
    for (const act of [
      () => b.api.hide(inB("op"), card.id),
      () => b.api.publish(inB("op"), card.id),
      () => b.api.setStage(inB("op"), card.id, "planned"),
      () => b.api.merge(inB("op"), card.id, card.id),
      () => b.api.unmerge(inB("op"), card.id),
    ]) {
      await expect(act()).rejects.toMatchObject({ code: "not_found" });
    }
  });

  it("takes the space from getUser only, never from the request", async () => {
    const b = await board();
    await b.api.create(inA("alice"), { kind: "feature", title: "Space A card" });
    const res = await request(b, "GET", "/cards?kind=feature&space=a", { user: alice });
    expect((await res.json()).cards).toEqual([]);
    const own = await request(b, "GET", "/cards?kind=feature", { user: inA("alice") });
    expect(titles(await own.json())).toEqual(["Space A card"]);
  });

  it("applies settings(space) per space", async () => {
    const b = await board({ settings: (space) => (space === "b" ? { visibility: { feature: "private" }, kinds: ["bug"] } : {}) });
    await expect(b.api.create(inB("alice"), { kind: "feature", title: "Not here" })).rejects.toMatchObject({
      code: "invalid",
      detail: { field: "kind" },
    });
    const info = (await b.api.list(inB("alice"), { kind: "bug" })).info;
    expect(info).toMatchObject({ kinds: ["bug"], visibility: { feature: "private", bug: "public" } });
    expect((await b.api.list(inA("alice"), { kind: "bug" })).info.kinds).toEqual(["feature", "bug"]);
  });
});

describe("operator publish and hide", () => {
  it("publish with a rewritten title or body replaces the text for everyone", async () => {
    const b = await board();
    const { card } = await b.api.create(alice, { kind: "feature", title: "My email is a@b.c", body: "call 0123" });
    await b.api.publish(op, card.id, { title: "Share by email", body: "Send a card by email" });
    for (const user of [alice, bob]) {
      expect((await b.api.list(user, { kind: "feature" })).cards[0]).toMatchObject({
        title: "Share by email",
        body: "Send a card by email",
        published: true,
      });
    }
    await b.api.publish(op, card.id, { on: false });
    expect(titles(await b.api.list(bob, { kind: "feature" }))).toEqual([]);
  });

  it("refuses non-operators, and setStage when a tracker is configured (hide and publish still work)", async () => {
    const tracker = { submit: async () => ({ ref: "r" }), statuses: async () => new Map(), weightCapability: "none" as const };
    const b = await board({ tracker });
    const { card } = await b.api.create(alice, { kind: "feature", title: "Tracked card" });
    for (const act of [
      () => b.api.hide(bob, card.id),
      () => b.api.publish(bob, card.id),
      () => b.api.setStage(bob, card.id, "planned"),
      () => b.api.merge(bob, card.id, card.id),
      () => b.api.unmerge(bob, card.id),
      () => b.api.setStage(op, card.id, "planned"),
    ]) {
      await expect(act()).rejects.toMatchObject({ code: "forbidden" });
    }
    await expect(b.api.hide(op, card.id)).resolves.toMatchObject({ card: { hidden: true } });
    await expect(b.api.publish(op, card.id)).resolves.toMatchObject({ card: { published: true } });
  });
});
