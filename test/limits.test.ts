import { describe, expect, it, vi } from "vitest";

import { BoardError } from "../src/index.js";
import { alice, bob, board, op, operatorKey, request, sql, S } from "./helpers.js";

const card = (title: string) => ({ kind: "feature" as const, title });

describe("create", () => {
  it.each([
    ["an unknown kind", { kind: "spam", title: "Hello there" }, "kind"],
    ["a short title", { kind: "feature", title: "Hi" }, "title"],
    ["a long title", { kind: "feature", title: "x".repeat(121) }, "title"],
    ["a long body", { kind: "feature", title: "Fine title", body: "x".repeat(4001) }, "body"],
    ["a non-object context", { kind: "feature", title: "Fine title", context: "url" }, "context"],
    ["a bad context key", { kind: "feature", title: "Fine title", context: { "bad key": "x" } }, "context"],
    ["a non-text context value", { kind: "feature", title: "Fine title", context: { url: 1 } }, "context"],
    ["too many context keys", { kind: "feature", title: "Fine title", context: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${i}`, "v"])) }, "context"],
  ])("rejects %s", async (_name, input, field) => {
    const b = await board();
    const error = await b.api.create(alice, input as never).catch((e) => e);
    expect(error).toBeInstanceOf(BoardError);
    expect(error).toMatchObject({ code: "invalid", detail: { field } });
  });

  it("stores space, kind, text, locale, context and fill time", async () => {
    const b = await board();
    const { card: created } = await b.api.create(
      { id: "alice", space: "acme" },
      { kind: "bug", title: "  Crash on save ", body: "Steps", locale: "pt-BR", context: { url: "/x", browser: " Firefox " }, fillMs: 12000.4 },
    );
    expect(created).toMatchObject({ kind: "bug", title: "Crash on save", body: "Steps", locale: "pt-BR", mine: true, editable: true });
    expect(created).not.toHaveProperty("context");
    const [row] = await sql(`SELECT space, author_id, context, fill_ms, locale FROM ${S}.cards`, []);
    expect(row).toMatchObject({ space: "acme", author_id: "alice", context: { url: "/x", browser: "Firefox" }, fill_ms: 12000 });
    const follows = await sql(`SELECT user_id, card_id FROM ${S}.follows`, []);
    expect(follows).toEqual([{ user_id: "alice", card_id: created.id }]);
  });

  it("stores an invalid locale as null and clamps fill time", async () => {
    const b = await board();
    const { card: created } = await b.api.create(alice, { ...card("Locale test"), locale: "not a locale!", fillMs: -5 });
    expect(created.locale).toBeNull();
    const [row] = await sql(`SELECT fill_ms FROM ${S}.cards`, []);
    expect(row?.fill_ms).toBe(0);
  });

  it("stores text as given, so SQL in a title is just text", async () => {
    const b = await board();
    const title = "x'); DROP TABLE feedback_board.cards; --";
    await b.api.create(alice, card(title));
    expect((await b.api.list(alice, { kind: "feature" })).cards[0]?.title).toBe(title);
  });

  it("calls onCardCreated after commit with space, author and context", async () => {
    const onCardCreated = vi.fn();
    const waitUntil = vi.fn();
    const b = await board({ onCardCreated, waitUntil });
    const { card: created } = await b.api.create(alice, { ...card("Hook card"), context: { url: "/a" } });
    await Promise.all(waitUntil.mock.calls.map((c) => c[0]));
    expect(onCardCreated).toHaveBeenCalledWith(
      expect.objectContaining({ id: created.id, space: "default", authorId: "alice", context: { url: "/a" } }),
    );
  });

  it("a throwing onCardCreated does not fail the create and goes to onError", async () => {
    const onError = vi.fn();
    const waitUntil = vi.fn();
    const b = await board({ onCardCreated: () => { throw new Error("boom"); }, onError, waitUntil });
    const { card: created } = await b.api.create(alice, card("Still created"));
    await Promise.all(waitUntil.mock.calls.map((c) => c[0]));
    expect(onError).toHaveBeenCalledWith(expect.any(Error), { where: "onCardCreated", cardId: created.id });
    expect((await b.api.list(alice, { kind: "feature" })).cards).toHaveLength(1);
  });

  it("a throwing waitUntil plus a throwing onError does not reject create", async () => {
    const onError = vi.fn(() => {
      throw new Error("onError broke");
    });
    const waitUntil = () => {
      throw new Error("waitUntil broke");
    };
    const b = await board({ onCardCreated: vi.fn(), onUpdate: vi.fn(), onError, waitUntil });
    const { card: created } = await b.api.create(alice, card("Still created"));
    expect(created.title).toBe("Still created");
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "waitUntil broke" }), { where: "waitUntil" });
    await expect(b.api.list(alice, { kind: "feature" })).resolves.toBeDefined();
    await expect(b.api.setStage(op, created.id, "planned")).resolves.toBeDefined();
  });

  it("refuses kinds the board does not take", async () => {
    const b = await board({ kinds: ["bug"] });
    await expect(b.api.create(alice, card("A feature"))).rejects.toMatchObject({ code: "invalid", detail: { field: "kind" } });
  });
});

describe("limits", () => {
  it("cardsPerDay counts across spaces and is not lowered by deleting cards", async () => {
    const b = await board({ limits: { cardsPerDay: 2 } });
    const { card: first } = await b.api.create(alice, card("One card"));
    await b.api.create({ id: "alice", space: "other" }, card("Two cards"));
    await b.api.remove(alice, first.id);
    const error = await b.api.create(alice, card("Three cards")).catch((e) => e);
    expect(error).toMatchObject({ code: "limit", detail: { limit: "cardsPerDay", max: 2 } });
    expect(error.detail.retryAfter).toBeGreaterThan(86_000);
    await expect(b.api.create(bob, card("Bob is fine"))).resolves.toBeDefined();

    await sql(`UPDATE ${S}.rate_limits SET window_start = now() - interval '25 hours'`, []);
    await expect(b.api.create(alice, card("Next day"))).resolves.toBeDefined();
  });

  it("openCardsPerUser counts open, non-hidden cards across spaces", async () => {
    const b = await board({ limits: { openCardsPerUser: 2 } });
    const { card: first } = await b.api.create(alice, card("One card"));
    await b.api.create({ id: "alice", space: "other" }, card("Two cards"));
    await expect(b.api.create(alice, card("Three cards"))).rejects.toMatchObject({
      code: "limit",
      detail: { limit: "openCardsPerUser" },
    });
    await b.api.setStage(op, first.id, "done");
    await expect(b.api.create(alice, card("Three cards"))).resolves.toBeDefined();
  });

  it("cardsPerSpacePerDay counts the space's cards of the last day", async () => {
    const b = await board({ limits: { cardsPerSpacePerDay: 2 } });
    await b.api.create(alice, card("One card"));
    await b.api.create(bob, card("Two cards"));
    await expect(b.api.create({ id: "carol" }, card("Three cards"))).rejects.toMatchObject({
      code: "limit",
      detail: { limit: "cardsPerSpacePerDay" },
    });
    await expect(b.api.create({ id: "carol", space: "other" }, card("Other space"))).resolves.toBeDefined();
  });

  it("cardsPerSpacePerDay never blocks team cards, from an operator or a key", async () => {
    const { key, entry } = await operatorKey("agent");
    const b = await board({ limits: { cardsPerSpacePerDay: 2 }, operatorKeys: [entry] });
    await b.api.create(alice, card("One card"));
    await b.api.create(bob, card("Two cards"));
    await expect(b.api.create({ id: "carol" }, card("Three cards"))).rejects.toMatchObject({
      detail: { limit: "cardsPerSpacePerDay" },
    });
    await expect(b.api.create(op, { ...card("From the team"), asTeam: true })).resolves.toBeDefined();
    const res = await request(b, "POST", "/cards", {
      headers: { authorization: `Bearer ${key}` },
      body: { ...card("From a key"), asTeam: true },
    });
    expect(res.status).toBe(201);
  });

  it("team cards do not use up cardsPerSpacePerDay", async () => {
    const b = await board({ limits: { cardsPerSpacePerDay: 2 } });
    for (const title of ["Team one", "Team two", "Team three"]) await b.api.create(op, { ...card(title), asTeam: true });
    await b.api.create(alice, card("One card"));
    await b.api.create(bob, card("Two cards"));
    await expect(b.api.create({ id: "carol" }, card("Three cards"))).rejects.toMatchObject({
      detail: { limit: "cardsPerSpacePerDay" },
    });
  });

  it("lets exactly the space cap of user cards through under parallel creates, and every team card", async () => {
    const b = await board({ limits: { cardsPerSpacePerDay: 3 } });
    const users = Array.from({ length: 6 }, (_, i) => b.api.create({ id: `user${i}` }, card(`User ${i}`)));
    const team = Array.from({ length: 4 }, (_, i) => b.api.create(op, { ...card(`Team ${i}`), asTeam: true }));
    const [userResults, teamResults] = await Promise.all([Promise.allSettled(users), Promise.allSettled(team)]);
    expect(userResults.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    expect(teamResults.filter((r) => r.status === "fulfilled")).toHaveLength(4);
  });

  it("does not count rejected creates", async () => {
    const b = await board({ limits: { cardsPerDay: 2, cardsPerSpacePerDay: 1 } });
    await b.api.create(bob, card("Fills the space"));
    await expect(b.api.create(alice, card("Rejected"))).rejects.toMatchObject({ code: "limit" });
    await b.api.create({ id: "alice", space: "x" }, card("One card"));
    await expect(b.api.create({ id: "alice", space: "y" }, card("Two cards"))).resolves.toBeDefined();
  });

  it("lets exactly the cap through under parallel creates", async () => {
    const b = await board({ limits: { cardsPerDay: 3 } });
    const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => b.api.create(alice, card(`Parallel ${i}`))));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    expect(results.filter((r) => r.status === "rejected").map((r) => (r as PromiseRejectedResult).reason.code)).toEqual(
      Array(5).fill("limit"),
    );
  });
});
