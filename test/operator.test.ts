import { describe, expect, it } from "vitest";

import { alice, bob, board, carol, op, published, sql, S } from "./helpers.js";

const events = async () =>
  (await sql(`SELECT card_id, from_stage, to_stage FROM ${S}.card_events WHERE type = 'stage' ORDER BY id`, [])).map((r) => [
    r.card_id,
    r.from_stage,
    r.to_stage,
  ]);

describe("setStage", () => {
  it("records one card event per real change and moves the card", async () => {
    const b = await board();
    const { card } = await b.api.create(alice, { kind: "feature", title: "Stage me" });
    const { card: moved } = await b.api.setStage(op, card.id, "planned");
    expect(moved.stage).toBe("planned");
    await b.api.setStage(op, card.id, "planned");
    await b.api.setStage(op, card.id, "done");
    expect(await events()).toEqual([
      [card.id, "received", "planned"],
      [card.id, "planned", "done"],
    ]);
    await expect(b.api.setStage(op, card.id, "shipped" as never)).rejects.toMatchObject({
      code: "invalid",
      detail: { field: "stage" },
    });
  });

  it("shows the new stage on the cards merged into the card, and refuses a merged card", async () => {
    const b = await board();
    const main = await published(b, alice, "Main card");
    const { card: dup } = await b.api.create(bob, { kind: "feature", title: "Same thing" });
    await b.api.merge(op, dup.id, main.id);
    await b.api.setStage(op, main.id, "in_progress");
    const list = (await b.api.list(op, { kind: "feature" })).cards;
    expect(list.find((c) => c.id === dup.id)).toMatchObject({
      stage: "in_progress",
      ownStage: "received",
      mergedInto: { id: main.id, title: "Main card", stage: "in_progress" },
    });
    expect(await events()).toEqual([[main.id, "received", "in_progress"]]);
    await expect(b.api.setStage(op, dup.id, "done")).rejects.toMatchObject({ code: "conflict" });
  });
});

describe("operator rights per space", () => {
  // "lead" operates space "a" only.
  const isOperator = (user: { id: string; space?: string }) => user.id === "lead" && user.space === "a";
  const lead = { id: "lead", space: "a" };

  it("an operator of one space listing another space gets the non-operator view", async () => {
    const b = await board({ isOperator });
    const inB = { id: "dora", space: "b" };
    const { card: unpublished } = await b.api.create(inB, { kind: "feature", title: "Private in b", context: { url: "/x" } });
    const { card: hidden } = await b.api.create(inB, { kind: "feature", title: "Hidden in b" });
    await sql(`UPDATE ${S}.cards SET published_at = now(), hidden_at = now() WHERE id = $1`, [hidden.id]);
    const shown = await b.api.create(inB, { kind: "feature", title: "Shown in b" });
    await sql(`UPDATE ${S}.cards SET published_at = now() WHERE id = $1`, [shown.card.id]);

    const result = await b.api.list(lead, { space: "b", kind: "feature" });
    expect(result.info.operator).toBe(false);
    expect(result.cards.map((c) => c.title)).toEqual(["Shown in b"]);
    expect(result.cards[0]).not.toHaveProperty("context");
    expect(result.cards.map((c) => c.id)).not.toContain(unpublished.id);
    expect((await b.api.list(lead, { kind: "feature" })).info.operator).toBe(true);
    await expect(b.api.triage(lead, { space: "b" })).rejects.toMatchObject({ code: "forbidden" });
    expect((await b.api.triage(lead)).cards).toEqual([]);
  });

  it("an operator sees a done card whose stage changed 100 days ago; other users do not", async () => {
    const b = await board();
    const card = await published(b, alice, "Shipped long ago");
    await b.api.setStage(op, card.id, "done");
    await sql(`UPDATE ${S}.cards SET stage_changed_at = now() - interval '100 days'`, []);
    expect((await b.api.list(op, { kind: "feature" })).cards.map((c) => c.title)).toEqual(["Shipped long ago"]);
    expect((await b.api.list(bob, { kind: "feature" })).cards).toEqual([]);
  });

  it("hide and publish answer forbidden to a non-operator before checking the body", async () => {
    const b = await board();
    const card = await published(b, alice, "Some card");
    await expect(b.api.hide(bob, card.id, { on: "x" } as never)).rejects.toMatchObject({ code: "forbidden" });
    await expect(b.api.publish(bob, card.id, { on: "x" } as never)).rejects.toMatchObject({ code: "forbidden" });
    await expect(b.api.publish(bob, card.id, "x" as never)).rejects.toMatchObject({ code: "forbidden" });
    await expect(b.api.publish(bob, card.id, { title: "" })).rejects.toMatchObject({ code: "forbidden" });
    await expect(b.api.hide(op, card.id, { on: "x" } as never)).rejects.toMatchObject({ code: "invalid", detail: { field: "on" } });
    await expect(b.api.publish(op, card.id, { title: "" })).rejects.toMatchObject({ code: "invalid", detail: { field: "title" } });
  });

  it("an operator's bad body is invalid even for a malformed or unknown card id", async () => {
    const b = await board();
    const unknown = "00000000-0000-4000-8000-000000000000";
    for (const id of ["not-a-uuid", unknown]) {
      await expect(b.api.hide(op, id, "x" as never)).rejects.toMatchObject({ code: "invalid", detail: { field: "on" } });
      await expect(b.api.publish(op, id, { title: "" })).rejects.toMatchObject({ code: "invalid", detail: { field: "title" } });
    }
    await expect(b.api.hide(op, unknown, true)).rejects.toMatchObject({ code: "not_found" });
  });

  it("triage with a bad space is forbidden for a non-operator and invalid for an operator", async () => {
    const b = await board();
    await expect(b.api.triage(bob, { space: 42 as never })).rejects.toMatchObject({ code: "forbidden" });
    await expect(b.api.triage(op, { space: 42 as never })).rejects.toMatchObject({ code: "invalid" });
  });

  it("new cards stay in an operator's list behind 500 old done cards with votes", async () => {
    const b = await board();
    const old = await published(b, alice, "Old");
    await b.api.vote(bob, old.id, true);
    await b.api.setStage(op, old.id, "done");
    await sql(
      `INSERT INTO ${S}.cards (space, author_id, kind, title, body, search_text, stage, stage_changed_at, published_at,
         shareable, vote_count, weight, created_at, updated_at)
       SELECT space, author_id, kind, title || ' ' || g, body, search_text, stage, stage_changed_at, published_at,
         shareable, vote_count, weight, created_at, updated_at
       FROM ${S}.cards, generate_series(1, 500) g WHERE id = $1`,
      [old.id],
    );
    await sql(`UPDATE ${S}.cards SET stage_changed_at = now() - interval '100 days', created_at = now() - interval '200 days'`, []);
    const { card: fresh } = await b.api.create(carol, { kind: "feature", title: "Needs review" });
    const ids = (await b.api.list(op, { kind: "feature" })).cards.map((c) => c.id);
    expect(ids).toHaveLength(500);
    expect(ids[0]).toBe(fresh.id);
  });
});

describe("triage and get", () => {
  it("are for operators only and validate kind and limit", async () => {
    const b = await board();
    const { card } = await b.api.create(alice, { kind: "feature", title: "Dark mode" });
    await expect(b.api.triage(alice)).rejects.toMatchObject({ code: "forbidden" });
    await expect(b.api.get(alice, card.id)).rejects.toMatchObject({ code: "forbidden" });
    await expect(b.api.triage(op, { kind: "idea" as never })).rejects.toMatchObject({ code: "invalid", detail: { field: "kind" } });
    for (const limit of [0, 101, 1.5, Number.NaN]) {
      await expect(b.api.triage(op, { limit })).rejects.toMatchObject({ code: "invalid", detail: { field: "limit", max: 100 } });
    }
    expect((await b.api.triage(op, { kind: "bug" })).cards).toEqual([]);
    expect((await b.api.triage(op)).cards).toEqual([expect.objectContaining({ id: card.id, context: null, shareable: true })]);
    await expect(b.api.get(op, "not-a-card")).rejects.toMatchObject({ code: "not_found" });
    expect(await b.api.get(op, card.id)).toEqual({ card: expect.objectContaining({ id: card.id, hidden: false }), merged: [] });
  });

  it("triage leaves out anonymised cards of forgotten users and other spaces", async () => {
    const b = await board();
    const { card } = await b.api.create(alice, { kind: "feature", title: "Will be forgotten" });
    await b.api.create({ id: "dora", space: "acme" }, { kind: "feature", title: "Acme card" });
    await b.api.publish(op, card.id);
    await b.api.forgetUser("alice");
    await b.api.publish(op, card.id, { on: false });
    expect((await b.api.triage(op)).cards).toEqual([]);
    expect((await b.api.triage({ id: "op", space: "acme" })).cards.map((c) => c.title)).toEqual(["Acme card"]);
  });
});
