import { describe, expect, it } from "vitest";

import { alice, bob, board, op, published, sql, S } from "./helpers.js";

const events = async () =>
  (await sql(`SELECT card_id, from_stage, to_stage FROM ${S}.card_events ORDER BY id`, [])).map((r) => [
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

  it("moves the stage of the card's duplicates, with their own events", async () => {
    const b = await board();
    const main = await published(b, alice, "Main card");
    const { card: dup } = await b.api.create(bob, { kind: "feature", title: "Same thing" });
    await b.api.markDuplicate(op, dup.id, main.id);
    await b.api.setStage(op, main.id, "in_progress");
    const list = (await b.api.list(op, { kind: "feature" })).cards;
    expect(list.find((c) => c.id === dup.id)).toMatchObject({ stage: "in_progress", duplicateOf: main.id });
    expect(await events()).toEqual([
      [main.id, "received", "in_progress"],
      [dup.id, "received", "in_progress"],
    ]);
    await expect(b.api.setStage(op, dup.id, "done")).rejects.toMatchObject({ code: "conflict" });
  });
});

describe("markDuplicate", () => {
  it("copies the target's stage and unlinks with null (stage stays)", async () => {
    const b = await board();
    const { card: target } = await b.api.create(alice, { kind: "feature", title: "Target card" });
    await b.api.setStage(op, target.id, "planned");
    const { card } = await b.api.create(bob, { kind: "feature", title: "Duplicate card" });
    expect((await b.api.markDuplicate(op, card.id, target.id)).card).toMatchObject({ duplicateOf: target.id, stage: "planned" });
    expect((await b.api.markDuplicate(op, card.id, null)).card).toMatchObject({ duplicateOf: null, stage: "planned" });
  });

  it("refuses self, other-space and chained targets", async () => {
    const b = await board();
    const { card: a } = await b.api.create(alice, { kind: "feature", title: "Card A" });
    const { card: c } = await b.api.create(alice, { kind: "feature", title: "Card C" });
    const { card: d } = await b.api.create(alice, { kind: "feature", title: "Card D" });
    const { card: other } = await b.api.create({ id: "alice", space: "x" }, { kind: "feature", title: "Other space" });

    await expect(b.api.markDuplicate(op, a.id, a.id)).rejects.toMatchObject({ code: "conflict" });
    await expect(b.api.markDuplicate(op, a.id, other.id)).rejects.toMatchObject({ code: "conflict" });
    await b.api.markDuplicate(op, c.id, a.id);
    await expect(b.api.markDuplicate(op, d.id, c.id)).rejects.toMatchObject({ code: "conflict" });
    await expect(b.api.markDuplicate(op, a.id, d.id)).rejects.toMatchObject({ code: "conflict" });
    await expect(b.api.markDuplicate(op, a.id, "00000000-0000-4000-8000-000000000000")).rejects.toMatchObject({ code: "not_found" });
    await expect(b.api.markDuplicate(op, a.id, "nope")).rejects.toMatchObject({ code: "invalid" });
  });

  it("keeps votes on the card they were cast on", async () => {
    const b = await board();
    const main = await published(b, alice, "Main card");
    const dup = await published(b, alice, "Dup card");
    await b.api.vote(bob, dup.id, true);
    const { card } = await b.api.markDuplicate(op, dup.id, main.id);
    expect(card.voters).toBe(1);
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
