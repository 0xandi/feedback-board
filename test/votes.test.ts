import { describe, expect, it } from "vitest";

import { alice, assertVoteInvariant, bob, board, carol, op, published, sql, S } from "./helpers.js";

const followers = async (cardId: string) =>
  (await sql(`SELECT user_id FROM ${S}.follows WHERE card_id = $1 ORDER BY user_id`, [cardId])).map((r) => r.user_id);

describe("votes", () => {
  it("toggles one vote per user, keeps voters and weight, and follows", async () => {
    const b = await board();
    const card = await published(b, alice, "Bulk edit");

    expect((await b.api.vote(bob, card.id, true)).card).toMatchObject({ voters: 1, weight: 1, votedByMe: true });
    expect((await b.api.vote(bob, card.id, true)).card).toMatchObject({ voters: 1, weight: 1 });
    expect((await b.api.vote(carol, card.id, true)).card).toMatchObject({ voters: 2, weight: 2, votedByMe: true });
    await assertVoteInvariant();
    expect(await followers(card.id)).toEqual(["alice", "bob", "carol"]);

    expect((await b.api.vote(bob, card.id, false)).card).toMatchObject({ voters: 1, weight: 1, votedByMe: false });
    expect((await b.api.vote(bob, card.id, false)).card).toMatchObject({ voters: 1 });
    await assertVoteInvariant();
    expect(await followers(card.id)).toEqual(["alice", "carol"]);

    const [row] = await sql(`SELECT weight_changed_at FROM ${S}.cards WHERE id = $1`, [card.id]);
    expect(row?.weight_changed_at).not.toBeNull();
  });

  it("lowers weight by the stored factor when a vote is removed", async () => {
    const b = await board();
    const card = await published(b, alice, "Bulk edit");
    await b.api.vote(bob, card.id, true);
    await sql(`UPDATE ${S}.votes SET factor = 3`, []);
    await sql(`UPDATE ${S}.cards SET weight = 3`, []);
    await assertVoteInvariant();
    expect((await b.api.vote(bob, card.id, false)).card).toMatchObject({ voters: 0, weight: 0 });
    await assertVoteInvariant();
  });

  it("refuses votes on own, hidden, invisible, other-space or malformed cards", async () => {
    const b = await board();
    const card = await published(b, alice, "Visible card");
    const { card: unpublished } = await b.api.create(alice, { kind: "feature", title: "Unpublished card" });

    await expect(b.api.vote(alice, card.id, true)).rejects.toMatchObject({ code: "forbidden" });
    await expect(b.api.vote(bob, unpublished.id, true)).rejects.toMatchObject({ code: "not_found" });
    await expect(b.api.vote({ id: "bob", space: "other" }, card.id, true)).rejects.toMatchObject({ code: "not_found" });
    await expect(b.api.vote(bob, "not-a-uuid", true)).rejects.toMatchObject({ code: "not_found" });
    await expect(b.api.vote(bob, card.id, "yes" as never)).rejects.toMatchObject({ code: "invalid" });
    await b.api.hide(op, card.id);
    await expect(b.api.vote(bob, card.id, true)).rejects.toMatchObject({ code: "not_found" });
    await expect(b.api.vote(op, card.id, true)).rejects.toMatchObject({ code: "not_found" });
    await assertVoteInvariant();
  });

  it("lets others vote on an anonymised card", async () => {
    const b = await board();
    const card = await published(b, alice, "Kept after forget");
    await b.api.forgetUser("alice");
    expect((await b.api.vote(bob, card.id, true)).card).toMatchObject({ voters: 1, mine: false });
  });

  it("limits vote toggles per minute with code rate", async () => {
    const b = await board({ limits: { votesPerMinute: 3 } });
    const card = await published(b, alice, "Popular card");
    await b.api.vote(bob, card.id, true);
    await b.api.vote(bob, card.id, false);
    await b.api.vote(bob, card.id, false);
    const error = await b.api.vote(bob, card.id, true).catch((e) => e);
    expect(error).toMatchObject({ code: "rate", detail: { limit: "votesPerMinute" } });
    expect(error.detail.retryAfter).toBeGreaterThan(0);
    expect(error.detail.retryAfter).toBeLessThanOrEqual(60);
    await expect(b.api.vote(carol, card.id, true)).resolves.toBeDefined();

    await sql(`UPDATE ${S}.rate_limits SET window_start = now() - interval '61 seconds'`, []);
    await expect(b.api.vote(bob, card.id, true)).resolves.toMatchObject({ card: { voters: 2 } });
    await assertVoteInvariant();
  });

  it("keeps counts right under parallel toggles", async () => {
    const b = await board({ limits: { votesPerMinute: 1000 } });
    const card = await published(b, alice, "Contended card");
    const users = Array.from({ length: 12 }, (_, i) => ({ id: `u${i}` }));
    await Promise.all(users.flatMap((u, i) => [b.api.vote(u, card.id, true), b.api.vote(u, card.id, i % 2 === 0)]));
    await assertVoteInvariant();
  });
});
