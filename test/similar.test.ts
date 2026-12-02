import { describe, expect, it } from "vitest";

import { alice, bob, board, carol, op, published, request, S, sql } from "./helpers.js";

const titles = (r: { cards: { title: string }[] }) => r.cards.map((c) => c.title);

describe("similar", () => {
  it("matches word prefixes, ignoring case and accents, title before body", async () => {
    const b = await board();
    await published(b, alice, "Exports to CSV");
    await published(b, alice, "Café menu in Résumé view");
    const body = await b.api.create(alice, { kind: "feature", title: "Spreadsheet download", body: "export everything" });
    await b.api.publish(op, body.card.id);
    expect(titles(await b.api.similar(bob, { kind: "feature", text: "EXPORT" }))).toEqual(["Exports to CSV", "Spreadsheet download"]);
    expect(titles(await b.api.similar(bob, { kind: "feature", text: "resume cafe" }))).toEqual(["Café menu in Résumé view"]);
  });

  it("returns nothing for short queries and at most 5 cards", async () => {
    const b = await board();
    for (let i = 0; i < 7; i++) await published(b, { id: `u${i}` }, `Dark mode ${i}`);
    expect(await b.api.similar(bob, { kind: "feature", text: "da" })).toEqual({ cards: [] });
    expect((await b.api.similar(bob, { kind: "feature", text: "dark mode" })).cards).toHaveLength(5);
  });

  it("never suggests hidden, closed, other-kind or others' unpublished cards; includes own", async () => {
    const b = await board();
    const hidden = await published(b, alice, "Invoice export hidden");
    await b.api.hide(op, hidden.id);
    const closed = await published(b, alice, "Invoice export closed");
    await b.api.setStage(op, closed.id, "closed");
    await published(b, alice, "Invoice export bug", "bug");
    await b.api.create(alice, { kind: "feature", title: "Invoice export unpublished" });
    await b.api.create(bob, { kind: "feature", title: "Invoice export mine" });
    const found = await b.api.similar(bob, { kind: "feature", text: "invoice export" });
    expect(titles(found)).toEqual(["Invoice export mine"]);
    expect(found.cards[0]?.mine).toBe(true);
  });

  it("ranks by relevance then voters, through the route", async () => {
    const b = await board();
    const one = await published(b, alice, "Calendar sync");
    const two = await published(b, alice, "Calendar sync with Google");
    await b.api.vote(bob, two.id, true);
    const res = await request(b, "GET", "/similar?kind=feature&q=calendar%20sync", { user: bob });
    expect(res.status).toBe(200);
    expect((await res.json()).cards.map((c: { id: string }) => c.id)).toEqual([two.id, one.id]);
    expect((await request(b, "GET", "/similar?kind=nope&q=calendar", { user: bob })).status).toBe(400);
  });

  it("answers the 61st search in a minute with 429 and retryAfter; short queries do not count", async () => {
    const b = await board();
    await published(b, alice, "Calendar sync");
    for (let i = 0; i < 10; i++) await b.api.similar(bob, { kind: "feature", text: "ca" });
    for (let i = 0; i < 60; i++) await b.api.similar(bob, { kind: "feature", text: `calendar ${i}` });
    const res = await request(b, "GET", "/similar?kind=feature&q=calendar", { user: bob });
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body).toMatchObject({ error: { code: "rate", detail: { limit: "similarPerMinute", max: 60 } } });
    expect(body.error.detail.retryAfter).toBeGreaterThan(0);
    expect(body.error.detail.retryAfter).toBeLessThanOrEqual(60);
    expect(res.headers.get("retry-after")).toBe(String(body.error.detail.retryAfter));
    // Per user; and the window ends after a minute.
    expect((await b.api.similar(carol, { kind: "feature", text: "calendar" })).cards).toHaveLength(1);
    await sql(`UPDATE ${S}.rate_limits SET window_start = now() - interval '61 seconds' WHERE action = 'similar'`, []);
    expect((await b.api.similar(bob, { kind: "feature", text: "calendar" })).cards).toHaveLength(1);
  });

  it("takes limits.similarPerMinute from the config", async () => {
    const b = await board({ limits: { similarPerMinute: 2 } });
    await b.api.similar(bob, { kind: "feature", text: "calendar" });
    await b.api.similar(bob, { kind: "feature", text: "calendar" });
    await expect(b.api.similar(bob, { kind: "feature", text: "calendar" })).rejects.toMatchObject({
      code: "rate",
      detail: { limit: "similarPerMinute", max: 2 },
    });
  });
});
