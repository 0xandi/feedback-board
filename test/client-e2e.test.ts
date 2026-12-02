/**
 * The client store against the real handler on PGlite: what a browser sees.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { createBoardClient } from "../src/client.js";
import { formatCardForTracker, fromJson, type OutgoingCard, type Tracker } from "../src/index.js";
import { alice, bob, board, carol, op, published, S, sql, type make } from "./helpers.js";

type TestBoard = ReturnType<typeof make>;

/** A client for `user` whose fetch goes straight into `board.handler`. */
function clientFor(b: TestBoard, user: { id: string }, extra: Parameters<typeof createBoardClient>[0] extends infer O ? Partial<O> : never = {}) {
  const requests: string[] = [];
  const fetch = (async (url: string, init: RequestInit = {}) => {
    requests.push(`${init.method ?? "GET"} ${url}`);
    const headers = new Headers(init.headers);
    headers.set("x-user", user.id);
    return b.handler(new Request(new URL(url, "http://test"), { ...init, headers }));
  }) as typeof globalThis.fetch;
  const client = createBoardClient({ baseUrl: "/api/feedback", fetch, ...extra });
  return { client, requests };
}

describe("client store against board.handler", () => {
  it("loads, votes optimistically and gets the server's counts", async () => {
    const b = await board();
    const card = await published(b, alice, "Dark mode please");
    const { client, requests } = clientFor(b, bob);
    await client.load("feature");
    expect(client.getSnapshot().lists.feature.cards.map((c) => c.id)).toEqual([card.id]);
    expect(client.getSnapshot().info).toMatchObject({ operator: false, tracker: false, kinds: ["feature", "bug"] });

    const p = client.vote(card.id, true);
    expect(client.getSnapshot().lists.feature.cards[0]).toMatchObject({ votedByMe: true, voters: 1 });
    expect(await p).toEqual({ ok: true, value: { voters: 1, weight: 1, votedByMe: true } });
    const { cards } = await b.api.list(bob, { kind: "feature" });
    expect(cards[0]).toMatchObject({ votedByMe: true, voters: 1 });
    expect(requests).toEqual(["GET /api/feedback/cards?kind=feature", `POST /api/feedback/cards/${card.id}/vote`]);
  });

  it("returns typed limit and rate errors and rolls back the vote", async () => {
    const b = await board({ limits: { cardsPerDay: 1, votesPerMinute: 1 } });
    const one = await published(b, bob, "First card");
    const two = await published(b, carol, "Second card");
    const { client } = clientFor(b, alice);
    await client.load("feature");

    expect(await client.create({ kind: "feature", title: "Allowed" })).toMatchObject({ ok: true });
    const limited = await client.create({ kind: "feature", title: "Over the limit" });
    expect(limited).toMatchObject({ ok: false, error: { code: "limit", detail: { limit: "cardsPerDay" } } });
    expect(!limited.ok && limited.error.message).toBe("You have added a lot of cards today. Please try again tomorrow.");

    expect(await client.vote(one.id, true)).toMatchObject({ ok: true });
    const rate = await client.vote(two.id, true);
    expect(rate).toMatchObject({ ok: false, error: { code: "rate", detail: { limit: "votesPerMinute" } } });
    expect(!rate.ok && rate.error.detail?.retryAfter).toBeGreaterThan(0);
    expect(client.getSnapshot().lists.feature.cards.find((c) => c.id === two.id)).toMatchObject({ votedByMe: false, voters: 0 });
  });

  it("creates, edits and deletes an own card, and shows similar cards", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const b = await board();
      const other = await published(b, bob, "Export to CSV");
      const { client } = clientFor(b, alice, { hintDebounceMs: 10 });
      client.setHintText("feature", "export");
      await vi.advanceTimersByTimeAsync(10);
      await vi.waitFor(() => expect(client.getSnapshot().hints.feature.phase).toBe("ready"));
      expect(client.getSnapshot().hints.feature.cards.map((c) => c.id)).toEqual([other.id]);

      const created = await client.create({ kind: "feature", title: "Export to PDF" });
      if (!created.ok) throw new Error(created.error.message);
      expect(created.value).toMatchObject({ mine: true, editable: true, locale: "en" });
      expect(client.getSnapshot().hints.feature.phase).toBe("idle");
      const edited = await client.edit(created.value.id, { title: "Export to PDF and CSV" });
      expect(edited).toMatchObject({ ok: true, value: { title: "Export to PDF and CSV" } });
      expect(await client.remove(created.value.id)).toEqual({ ok: true, value: undefined });
      await vi.waitFor(() => expect(client.getSnapshot().lists.feature.reloading).toBe(false));
      expect(client.getSnapshot().lists.feature.cards.map((c) => c.id)).toEqual([other.id]);
      expect(await client.remove(created.value.id)).toMatchObject({ ok: false, error: { code: "not_found" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs operator actions and maps forbidden", async () => {
    const b = await board();
    const { card } = await b.api.create(alice, { kind: "bug", title: "It crashes" });
    const operator = clientFor(b, op).client;
    await operator.load("bug");
    expect(operator.getSnapshot().info?.operator).toBe(true);
    expect(await operator.operator.publish(card.id)).toMatchObject({ ok: true, value: { published: true } });
    expect(await operator.operator.setStage(card.id, "done")).toMatchObject({ ok: true, value: { stage: "done" } });
    expect(await clientFor(b, bob).client.operator.hide(card.id)).toMatchObject({ ok: false, error: { code: "forbidden" } });
  });

  it("writes a team card, merges into it and sends votes on the merged card to it", async () => {
    const b = await board();
    const operator = clientFor(b, op).client;
    await operator.load("feature");
    const team = await operator.operator.createTeamCard({ kind: "feature", title: "Dark mode" });
    expect(team).toMatchObject({ ok: true, value: { author: "team", published: true, title: "Dark mode" } });
    const night = await published(b, alice, "Night theme");
    await b.api.vote(bob, night.id, true);
    await operator.reload("feature");
    const into = team.ok ? team.value.id : "";
    expect(await operator.operator.mergeTargets(night.id, "dark")).toMatchObject({ ok: true, value: [{ id: into }] });
    expect(await operator.operator.merge(night.id, into)).toMatchObject({ ok: true, value: { mergedInto: { id: into, title: "Dark mode" } } });

    // bob voted on the merged card, alice wrote it; carol votes through the merged card.
    const { client, requests } = clientFor(b, carol);
    await client.load("feature");
    expect(client.getCard(night.id)).toMatchObject({ mergedInto: { id: into }, stage: "received" });
    expect(client.getCard(into)).toMatchObject({ voters: 2, author: "team" });
    expect(await client.vote(night.id, true)).toEqual({ ok: true, value: { voters: 3, weight: 3, votedByMe: true } });
    expect(requests.at(-1)).toBe(`POST /api/feedback/cards/${into}/vote`);
    // bob removes his vote on the merged card: the receiving card counts him no more.
    const bobs = clientFor(b, bob).client;
    await bobs.load("feature");
    expect(await bobs.vote(night.id, false)).toMatchObject({ ok: true, value: { votedByMe: false } });
    await client.reload("feature");
    expect(client.getCard(into)).toMatchObject({ voters: 2, votedByMe: true });
    expect(await operator.operator.unmerge(night.id)).toMatchObject({ ok: true, value: { mergedInto: null } });
  });

  it("loads updates and markSeen clears them", async () => {
    const b = await board();
    const card = await published(b, alice, "Follow me");
    await b.api.setStage(op, card.id, "planned");
    const { client } = clientFor(b, alice);
    await client.loadUpdates();
    expect(client.getSnapshot().updates).toMatchObject({ phase: "ready", unseen: 1, updates: [{ cardId: card.id, to: "planned" }] });
    expect(await client.markSeen([card.id])).toEqual({ ok: true, value: undefined });
    expect(client.getSnapshot().updates.unseen).toBe(0);
    expect((await b.api.updates(alice)).unread).toBe(0);
  });

  it("loads the changelog, and a board without one answers not_found", async () => {
    const b = await board({ changelog: fromJson({ entries: [{ title: "Dark mode", date: "2026-11-30" }] }) });
    const { client } = clientFor(b, alice);
    await client.loadChangelog();
    expect(client.getSnapshot().changelog).toMatchObject({ phase: "ready", stale: false, entries: [{ title: "Dark mode" }] });

    const none = clientFor(await board(), alice).client;
    await none.loadChangelog();
    expect(none.getSnapshot().changelog).toMatchObject({ phase: "error", error: { code: "not_found" } });
  });

  it("hydrates from board.api results without a request", async () => {
    const b = await board();
    await published(b, alice, "Server rendered");
    const [feature, bug, updates] = await Promise.all([
      b.api.list(bob, { kind: "feature" }),
      b.api.list(bob, { kind: "bug" }),
      b.api.updates(bob),
    ]);
    // what a server component passes to a client component: JSON only
    const initial = JSON.parse(JSON.stringify({ at: new Date().toISOString(), feature, bug, updates }));
    const { client, requests } = clientFor(b, bob, { initial });
    await Promise.all([client.load("feature"), client.load("bug")]);
    expect(requests).toEqual([]);
    expect(client.getSnapshot().lists.feature.cards).toEqual(feature.cards);
  });
});

describe("bug context against board.handler", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("files a bug report with page, app version, browser, viewport and language in the tracker trailer", async () => {
    const submitted: OutgoingCard[] = [];
    const tracker: Tracker = {
      submit: async (card) => (submitted.push(card), { ref: "r1" }),
      statuses: async () => new Map(),
      withdraw: async () => {},
      weightCapability: "none",
    };
    const b = await board({ tracker, source: "nuro" });
    // After the board is up: PGlite treats a global window as a browser.
    vi.stubGlobal("location", { pathname: "/editor", search: "?token=secret", hash: "#private" });
    vi.stubGlobal("window", { innerWidth: 1280, innerHeight: 720 });
    vi.stubGlobal("navigator", { userAgent: "Firefox/140", language: "de-AT" });
    const { client } = clientFor(b, alice, { appVersion: "2.4.1" });
    const r = await client.create({ kind: "bug", title: "Crash on save" });
    expect(r.ok).toBe(true);
    const feature = await client.create({ kind: "feature", title: "Dark mode" });
    expect(feature.ok).toBe(true);

    vi.unstubAllGlobals();
    const cards = [...(await b.api.list(op, { kind: "bug" })).cards, ...(await b.api.list(op, { kind: "feature" })).cards];
    expect(cards.find((c) => c.title === "Crash on save")!.context).toEqual({
      page: "/editor", appVersion: "2.4.1", browser: "Firefox/140", viewport: "1280x720", language: "de-AT",
    });
    // Feature requests carry the page and the app version only.
    expect(cards.find((c) => c.title === "Dark mode")!.context).toEqual({ page: "/editor", appVersion: "2.4.1" });
    expect(JSON.stringify(cards)).not.toMatch(/secret|private/);

    await sql(`UPDATE ${S}.cards SET created_at = now() - interval '6 minutes'`, []);
    // A lazy sync started by the reads above may hold the lock: try until both are filed.
    await vi.waitFor(async () => {
      await b.api.sync({ force: true });
      expect(submitted).toHaveLength(2);
    });
    const bug = submitted.find((c) => c.kind === "bug")!;
    const { body } = formatCardForTracker(bug, { maxLength: 5000 });
    // One trailer line per key (jsonb keeps its own key order).
    for (const line of ["page: /editor", "appVersion: 2.4.1", "browser: Firefox/140", "viewport: 1280x720", "language: de-AT"]) {
      expect(body.split("\n")).toContain(line);
    }
  });
});
