import { describe, expect, it } from "vitest";

import { alice, bob, board, op, published, sql, S } from "./helpers.js";

describe("edit and delete own cards", () => {
  it("lets the author edit title and body while received and unpublished", async () => {
    const b = await board();
    const { card } = await b.api.create(alice, { kind: "feature", title: "Typo in titel" });
    expect(card.editable).toBe(true);
    const { card: edited } = await b.api.edit(alice, card.id, { title: "Typo in title", body: "Details" });
    expect(edited).toMatchObject({ title: "Typo in title", body: "Details", editable: true });
    expect((await b.api.similar(alice, { kind: "feature", text: "title" })).cards.map((c) => c.id)).toEqual([card.id]);
    await expect(b.api.edit(alice, card.id, { title: "x" })).rejects.toMatchObject({ code: "invalid" });
    await expect(b.api.edit(alice, card.id, {})).rejects.toMatchObject({ code: "invalid" });
  });

  it("lets the author delete, which removes votes and follows", async () => {
    const b = await board();
    const { card } = await b.api.create(alice, { kind: "feature", title: "Delete me" });
    await b.api.remove(alice, card.id);
    expect((await b.api.list(alice, { kind: "feature" })).cards).toEqual([]);
    expect(await sql(`SELECT 1 FROM ${S}.follows`, [])).toEqual([]);
  });

  it.each([
    ["published", async (b: Awaited<ReturnType<typeof board>>, id: string) => void (await b.api.publish(op, id))],
    ["moved", async (b: Awaited<ReturnType<typeof board>>, id: string) => void (await b.api.setStage(op, id, "reviewing"))],
    ["hidden", async (b: Awaited<ReturnType<typeof board>>, id: string) => void (await b.api.hide(op, id))],
    ["filed", async (_b: unknown, id: string) => void (await sql(`UPDATE ${S}.cards SET tracker_ref = 'r1' WHERE id = $1`, [id]))],
  ])("refuses with conflict once the card is %s", async (_name, change) => {
    const b = await board();
    const { card } = await b.api.create(alice, { kind: "feature", title: "Frozen card" });
    await change(b, card.id);
    await expect(b.api.edit(alice, card.id, { title: "New title" })).rejects.toMatchObject({ code: "conflict" });
    await expect(b.api.remove(alice, card.id)).rejects.toMatchObject({ code: "conflict" });
  });

  it("gives others not_found for invisible cards and forbidden for visible ones", async () => {
    const b = await board();
    const { card: hidden } = await b.api.create(alice, { kind: "feature", title: "Unpublished card" });
    await expect(b.api.edit(bob, hidden.id, { title: "Mine now" })).rejects.toMatchObject({ code: "not_found" });
    await expect(b.api.remove(bob, hidden.id)).rejects.toMatchObject({ code: "not_found" });

    const visible = await published(b, alice, "Published card");
    await expect(b.api.edit(bob, visible.id, { title: "Mine now" })).rejects.toMatchObject({ code: "forbidden" });
    await expect(b.api.remove(bob, visible.id)).rejects.toMatchObject({ code: "forbidden" });
    expect((await b.api.list(alice, { kind: "feature" })).cards.find((c) => c.id === visible.id)?.editable).toBe(false);
  });
});
