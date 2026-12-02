import { describe, expect, it, vi } from "vitest";

import type { Transaction } from "../src/index.js";
import { usingPostgres } from "./db.js";
import { alice, assertVoteInvariant, bob, board, carol, op, published, sql, S, transaction } from "./helpers.js";

describe("forgetUser", () => {
  it("deletes votes, follows, rate rows and unpublished cards; anonymises published ones", async () => {
    const b = await board();
    const kept = await published(b, alice, "Published by Alice");
    await b.api.create(alice, { kind: "feature", title: "Unpublished by Alice" });
    const hiddenOwn = await b.api.create(alice, { kind: "feature", title: "Hidden by Alice" });
    await b.api.hide(op, hiddenOwn.card.id);
    const bobs = await published(b, bob, "Bob's card");
    await b.api.vote(alice, bobs.id, true);
    await b.api.vote(carol, bobs.id, true);
    await b.api.vote(carol, kept.id, true);

    expect(await b.api.forgetUser("alice")).toEqual({ votes: 1, follows: 4, cardsDeleted: 2, cardsAnonymised: 1 });
    await assertVoteInvariant();
    expect((await b.api.list(bob, { kind: "feature" })).cards.find((c) => c.id === bobs.id)).toMatchObject({ voters: 1 });
    expect(await sql(`SELECT 1 FROM ${S}.follows WHERE user_id = 'alice'`, [])).toEqual([]);
    expect(await sql(`SELECT 1 FROM ${S}.rate_limits WHERE user_id = 'alice'`, [])).toEqual([]);
    expect(await sql(`SELECT 1 FROM ${S}.cards WHERE author_id = 'alice'`, [])).toEqual([]);
    const [row] = await sql(`SELECT author_id, title, weight_changed_at FROM ${S}.cards WHERE id = $1`, [bobs.id]);
    expect(row?.weight_changed_at).not.toBeNull();
    expect((await b.api.list(alice, { kind: "feature" })).cards.find((c) => c.id === kept.id)).toMatchObject({ mine: false });
    expect((await b.api.vote(bob, kept.id, true)).card.voters).toBe(2);
  });

  it("anonymised cards lose their context, locale and fill time", async () => {
    const b = await board();
    const { card } = await b.api.create(alice, {
      kind: "feature", title: "With context", context: { url: "/settings", plan: "pro" }, locale: "de", fillMs: 4200,
    });
    await b.api.publish(op, card.id);
    expect((await b.api.get(op, card.id)).card).toMatchObject({ context: { url: "/settings", plan: "pro" }, locale: "de" });
    await b.api.forgetUser("alice");
    const seen = (await b.api.list(op, { kind: "feature" })).cards.find((c) => c.id === card.id);
    expect(seen).toMatchObject({ title: "With context", context: null, locale: null, mine: false });
    expect(await sql(`SELECT author_id, context, locale, fill_ms FROM ${S}.cards WHERE id = $1`, [card.id])).toEqual([
      { author_id: null, context: null, locale: null, fill_ms: null },
    ]);
  });

  it.skipIf(!usingPostgres)("runs next to the user's own votes without a deadlock (real Postgres)", async () => {
    let deadlocks = 0;
    const counting: Transaction = async (fn) => {
      try {
        return await transaction(fn);
      } catch (error) {
        if ((error as { code?: unknown }).code === "40P01") deadlocks++;
        throw error;
      }
    };
    const b = await board({ transaction: counting });
    const cards = [];
    for (let i = 0; i < 4; i++) cards.push(await published(b, bob, `Bob's card ${i}`));
    for (let round = 0; round < 15; round++) {
      const user = { id: `user-${round}` };
      for (const card of cards) await b.api.vote(user, card.id, true);
      const target = cards[round % cards.length]!;
      const [forgotten] = await Promise.allSettled([b.api.forgetUser(user.id), b.api.vote(user, target.id, false)]);
      expect(forgotten.status).toBe("fulfilled");
    }
    expect(deadlocks).toBe(0);
    await assertVoteInvariant();
  });

  it.skipIf(!usingPostgres)("waits for a first-ever vote that has not committed yet (real Postgres)", async () => {
    let hold: Promise<void> | null = null;
    let release = () => {};
    let held = () => {};
    const voteHeld = new Promise<void>((resolve) => (held = resolve));
    // Keeps the next transaction open after its work is done, until released.
    const holding: Transaction = (fn) =>
      transaction(async (q) => {
        const result = await fn(q);
        if (hold) {
          const gate = hold;
          hold = null;
          held();
          await gate;
        }
        return result;
      });
    const b = await board({ transaction: holding });
    const card = await published(b, bob, "Bob's card");
    hold = new Promise<void>((resolve) => (release = resolve));
    const voting = b.api.vote({ id: "newbie" }, card.id, true);
    await voteHeld;
    let forgotten = false;
    const forgetting = b.api.forgetUser("newbie").then((r) => ((forgotten = true), r));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const waited = !forgotten;
    release();
    await voting;
    expect(waited).toBe(true);
    expect(await forgetting).toMatchObject({ votes: 1, follows: 1 });
    expect(await sql(`SELECT count(*)::int AS n FROM ${S}.votes WHERE user_id = 'newbie'`, [])).toEqual([{ n: 0 }]);
    expect(await sql(`SELECT count(*)::int AS n FROM ${S}.rate_limits WHERE user_id = 'newbie'`, [])).toEqual([{ n: 0 }]);
    await assertVoteInvariant();
  });

  it("withdraws deleted cards that were filed with the tracker", async () => {
    const withdraw = vi.fn(async () => {});
    const waitUntil = vi.fn();
    const tracker = { submit: async () => ({ ref: "r" }), statuses: async () => new Map(), withdraw, weightCapability: "none" as const };
    const b = await board({ tracker, waitUntil });
    await b.api.create(alice, { kind: "feature", title: "Filed card" });
    await sql(`UPDATE ${S}.cards SET tracker_ref = 'ref-9'`, []);
    await b.api.forgetUser("alice");
    await Promise.all(waitUntil.mock.calls.map((c) => c[0]));
    expect(withdraw).toHaveBeenCalledWith("ref-9");
  });
});

describe("exportUser", () => {
  it("returns the user's cards, votes and follows as plain JSON", async () => {
    const b = await board();
    const own = await b.api.create({ id: "alice", space: "x" }, { kind: "bug", title: "Alice bug", context: { url: "/a" } });
    const pub = await published(b, bob, "Bob published");
    const { card: unpub } = await b.api.create(bob, { kind: "feature", title: "Bob unpublished" });
    await b.api.vote(alice, pub.id, true);
    await sql(`INSERT INTO ${S}.votes (card_id, user_id) VALUES ($1, 'alice')`, [unpub.id]);

    const data = await b.api.exportUser("alice");
    expect(JSON.parse(JSON.stringify(data))).toEqual(data);
    expect(data.cards).toEqual([
      expect.objectContaining({ id: own.card.id, space: "x", kind: "bug", title: "Alice bug", context: { url: "/a" }, published: false, hidden: false }),
    ]);
    expect(data.votes).toEqual([
      expect.objectContaining({ cardId: pub.id, cardTitle: "Bob published", segment: null, factor: 1 }),
      expect.not.objectContaining({ cardTitle: expect.anything() }),
    ]);
    expect(data.follows.map((f) => f.cardId).sort()).toEqual([own.card.id, pub.id].sort());
    expect(JSON.stringify(data)).not.toContain("tracker");
  });
});

describe("importCards", () => {
  it("inserts private cards with author follows, keeps created_at and skips limits", async () => {
    const b = await board({ limits: { cardsPerDay: 1 } });
    const { ids } = await b.api.importCards([
      { authorId: "alice", kind: "feature", title: "Old one", createdAt: "2025-01-02T03:04:05.000Z" },
      { authorId: "alice", kind: "bug", title: "Old two", space: "x" },
    ]);
    expect(ids).toHaveLength(2);
    const [card] = (await b.api.list(alice, { kind: "feature" })).cards;
    expect(card).toMatchObject({ title: "Old one", published: false, createdAt: "2025-01-02T03:04:05.000Z" });
    expect((await b.api.list(bob, { kind: "feature" })).cards).toEqual([]);
    expect(await sql(`SELECT count(*)::int AS n FROM ${S}.follows WHERE user_id = 'alice'`, [])).toEqual([{ n: 2 }]);
    await expect(b.api.importCards([{ authorId: "a", kind: "feature", title: "x" }])).rejects.toMatchObject({ code: "invalid" });
  });

  it("accepts createdAt only as ISO 8601 date and time with Z or an offset", async () => {
    const b = await board();
    const row = (createdAt: unknown) => ({ authorId: "alice", kind: "feature" as const, title: "Old", createdAt: createdAt as string });
    for (const bad of ["2023-01-01", "2023-01-01T00:00:00", "Jan 1 2023", "2023-01-01 00:00:00Z", "2023-13-01T00:00:00Z", "2023-02-30T00:00:00Z", "2023-04-31T00:00:00Z", "2023-02-29T00:00:00Z", "2023-01-00T00:00:00Z", 1672531200000]) {
      await expect(b.api.importCards([row(bad)])).rejects.toMatchObject({ code: "invalid" });
    }
    for (const good of ["2023-01-01T00:00:00Z", "2023-01-01T00:00Z", "2023-01-01T01:00:00.123+01:00", "2022-12-31T19:00:00-05:00", "2024-02-29T00:00:00Z"]) {
      await expect(b.api.importCards([row(good)])).resolves.toMatchObject({ ids: [expect.any(String)] });
    }
    const dates = await sql(`SELECT created_at FROM ${S}.cards ORDER BY created_at, id`, []);
    expect(dates.map((r) => new Date(r.created_at as string).toISOString())).toEqual([
      "2023-01-01T00:00:00.000Z", "2023-01-01T00:00:00.000Z", "2023-01-01T00:00:00.000Z", "2023-01-01T00:00:00.123Z", "2024-02-29T00:00:00.000Z",
    ]);
    await expect(b.api.importCards([row("2023-01-01T00:00:00Z"), row("2023-02-30T00:00:00Z")])).rejects.toMatchObject({
      code: "invalid",
      message: expect.stringMatching(/^Row 1: createdAt/),
    });
    await expect(b.api.importCards([row("2023-01-01T00:00:00Z")], { file: "yes" } as never)).rejects.toMatchObject({ code: "invalid" });
  });

  it("does not count imported received cards toward openCardsPerUser", async () => {
    const b = await board({ limits: { openCardsPerUser: 10 } });
    await b.api.importCards(Array.from({ length: 10 }, (_, i) => ({ authorId: "alice", kind: "bug" as const, title: `Old ${i}` })));
    await expect(b.api.create(alice, { kind: "feature", title: "New one" })).resolves.toMatchObject({ card: { title: "New one" } });
  });

  it("does not count imported cards toward openCardsPerUser after they are filed or refiled", async () => {
    const b = await board({ limits: { openCardsPerUser: 2 } });
    const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ authorId: "alice", kind: "bug" as const, title: `Old ${i}` }));
    await b.api.importCards(rows(2), { file: true });
    const { ids } = await b.api.importCards(rows(2));
    for (const id of ids) await b.api.refile(id);
    await b.api.create(alice, { kind: "feature", title: "New one" });
    await b.api.create(alice, { kind: "feature", title: "New two" });
    await expect(b.api.create(alice, { kind: "feature", title: "New three" })).rejects.toMatchObject({ code: "limit" });
  });
});

describe("no author ids or refs in results", () => {
  it("keeps author ids and refs out of every card", async () => {
    const b = await board();
    const card = await published(b, alice, "Some card");
    await sql(`UPDATE ${S}.cards SET tracker_ref = 'secret-ref'`, []);
    const results = [
      await b.api.list(bob, { kind: "feature" }),
      await b.api.list(op, { kind: "feature" }),
      await b.api.vote(bob, card.id, true),
      await b.api.similar(bob, { kind: "feature", text: "some card" }),
      await b.api.hide(op, card.id),
    ];
    const text = JSON.stringify(results);
    expect(text).not.toContain("alice");
    expect(text).not.toContain("secret-ref");
  });
});

describe("context is for the team only", () => {
  it("never reaches the author or other users in list, similar or updates, also on a published shareable card", async () => {
    const b = await board();
    const context = { page: "/editor", browser: "Firefox/140", error1: "TypeError: x is undefined at app.js:12, 8s before" };
    const { card } = await b.api.create(alice, { kind: "feature", title: "Export broken", context, shareable: true });
    await b.api.publish(op, card.id);
    await b.api.setStage(op, card.id, "planned");
    await b.api.vote(bob, card.id, true);

    for (const user of [alice, bob, carol]) {
      const results = [
        await b.api.list(user, { kind: "feature" }),
        await b.api.similar(user, { kind: "feature", text: "export broken" }),
        await b.api.updates(user),
      ];
      expect(results[0].cards.map((c) => c.id), user.id).toContain(card.id);
      expect(results[1].cards.map((c) => c.id), user.id).toContain(card.id);
      const text = JSON.stringify(results);
      expect(text, user.id).not.toContain("Firefox");
      expect(text, user.id).not.toContain("/editor");
      expect(text, user.id).not.toContain('"context"');
    }
    expect((await b.api.updates(alice)).updates.map((u) => u.cardId)).toContain(card.id);
    // Operators get it.
    expect((await b.api.list(op, { kind: "feature" })).cards.find((c) => c.id === card.id)!.context).toEqual(context);
    expect((await b.api.get(op, card.id)).card.context).toEqual(context);
  });
});
