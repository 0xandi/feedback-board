import { describe, expect, it } from "vitest";

import { alice, bob, board, op, request, sql, S } from "./helpers.js";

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
