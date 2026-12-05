import { afterEach, describe, expect, it, vi } from "vitest";

import { createBoardClient, operatorActions, voteTarget, type BoardClientOptions } from "../src/client.js";
import type { ListInfo } from "../src/types.js";
import pt from "../examples/locales/pt.js";
import { card, deferredFetch, flush, info } from "./client-fakes.js";

function setup(extra: Partial<BoardClientOptions> = {}) {
  const f = deferredFetch();
  const client = createBoardClient({ baseUrl: "/api/feedback/", fetch: f.fn, ...extra });
  return { client, ...f };
}

/** A client whose feature list holds `cards`, loaded through the fake server. */
async function loaded(cards: ReturnType<typeof card>[], extra: Partial<BoardClientOptions> = {}, listInfo: ListInfo = info) {
  const s = setup(extra);
  const done = s.client.load("feature");
  s.next().reply(200, { cards, info: listInfo });
  await done;
  return s;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("client store: loading and snapshots", () => {
  it("never fetches on creation; load fetches once with credentials and no body", async () => {
    const { client, calls, next } = setup();
    expect(calls).toHaveLength(0);
    expect(client.getSnapshot().lists.feature.phase).toBe("idle");

    const a = client.load("feature");
    const b = client.load("feature");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "GET", url: "/api/feedback/cards?kind=feature", credentials: "same-origin", body: undefined });
    expect(client.getSnapshot().lists.feature.phase).toBe("loading");

    const c = card();
    next().reply(200, { cards: [c], info });
    await Promise.all([a, b]);
    const s = client.getSnapshot();
    expect(s.lists.feature).toMatchObject({ phase: "ready", cards: [c], error: null });
    expect(s.info).toEqual(info);
    await client.load("feature");
    expect(calls).toHaveLength(1);
  });

  it("keeps one snapshot until a change, notifies each subscriber once per change, keeps other slices", async () => {
    const { client, next } = setup();
    const before = client.getSnapshot();
    expect(client.getSnapshot()).toBe(before);
    const one = vi.fn();
    const two = vi.fn();
    const off = client.subscribe(one);
    client.subscribe(two);

    const p = client.load("feature");
    expect(one).toHaveBeenCalledTimes(1);
    expect(two).toHaveBeenCalledTimes(1);
    const loading = client.getSnapshot();
    expect(loading).not.toBe(before);
    expect(loading.lists.bug).toBe(before.lists.bug);
    expect(loading.hints).toBe(before.hints);
    expect(loading.updates).toBe(before.updates);
    expect(loading.changelog).toBe(before.changelog);

    next().reply(200, { cards: [], info });
    await p;
    expect(one).toHaveBeenCalledTimes(2);
    off();
    void client.reload("feature");
    expect(one).toHaveBeenCalledTimes(2);
    expect(two).toHaveBeenCalledTimes(3);
  });

  it("reload keeps the old cards visible and drops an older response", async () => {
    const c1 = card();
    const { client, next, calls } = await loaded([c1]);
    const first = client.reload("feature");
    expect(client.getSnapshot().lists.feature).toMatchObject({ phase: "ready", reloading: true, cards: [c1] });
    const second = client.reload("feature");
    const c2 = card();
    calls[2]!.reply(200, { cards: [c2], info });
    await second;
    next().reply(200, { cards: [], info });
    await first;
    expect(client.getSnapshot().lists.feature).toMatchObject({ reloading: false, cards: [c2] });
  });

  it("stores a load error in the slice and keeps cards on a failed reload", async () => {
    const { client, next } = setup();
    const p = client.load("bug");
    next().reply(500, "<html>oops</html>");
    await p;
    expect(client.getSnapshot().lists.bug).toMatchObject({ phase: "error", error: { code: "server" } });
    const again = client.load("bug");
    next().reply(200, { cards: [card({ kind: "bug" })], info });
    await again;
    const r = client.reload("bug");
    next().fail();
    await r;
    expect(client.getSnapshot().lists.bug).toMatchObject({ phase: "ready", cards: [expect.any(Object)], error: { code: "network" } });
  });
});

describe("client store: votes", () => {
  it("shows a vote before the server answers and takes the server's values", async () => {
    const c = card({ voters: 2, weight: 2 });
    const { client, next } = await loaded([c]);
    const p = client.vote(c.id, true);
    expect(client.getSnapshot().lists.feature.cards[0]).toMatchObject({ votedByMe: true, voters: 3, weight: 3 });
    expect(client.getSnapshot().lists.feature.busy[c.id]).toBe("vote");
    const call = next();
    expect(call).toMatchObject({ method: "POST", url: `/api/feedback/cards/${c.id}/vote`, body: { on: true } });
    expect(call.headers["content-type"]).toBe("application/json");
    call.reply(200, { card: { ...c, votedByMe: true, voters: 7, weight: 7 } });
    expect(await p).toEqual({ ok: true, value: { voters: 7, weight: 7, votedByMe: true } });
    expect(client.getSnapshot().lists.feature.cards[0]).toMatchObject({ votedByMe: true, voters: 7 });
    expect(client.getSnapshot().lists.feature.busy).toEqual({});
  });

  it("rolls back on error and resolves a typed rate error", async () => {
    const c = card({ voters: 1, weight: 1 });
    const { client, next } = await loaded([c]);
    const p = client.vote(c.id, true);
    next().reply(429, { error: { code: "rate", message: "slow", detail: { limit: "votesPerMinute", max: 30 } } }, { "retry-after": "12" });
    const r = await p;
    expect(r).toEqual({
      ok: false,
      error: { code: "rate", detail: { limit: "votesPerMinute", max: 30, retryAfter: 12 }, message: "You are voting very fast. Please wait 12 seconds." },
    });
    expect(client.getSnapshot().lists.feature.cards[0]).toMatchObject({ votedByMe: false, voters: 1, weight: 1 });
  });

  it("sends at most two requests for five quick clicks and ends in the last click's state", async () => {
    const c = card();
    const { client, calls, next } = await loaded([c]);
    const before = calls.length;
    const results = [true, false, true, false, true].map((on) => client.vote(c.id, on));
    expect(client.getSnapshot().lists.feature.cards[0]).toMatchObject({ votedByMe: true, voters: 1 });
    next().reply(200, { card: { ...c, votedByMe: true, voters: 1, weight: 1 } });
    await flush();
    expect(calls.length - before).toBe(1);
    expect((await Promise.all(results)).every((r) => r.ok)).toBe(true);

    const more = [false, true, false].map((on) => client.vote(c.id, on));
    next().reply(200, { card: { ...c, votedByMe: false, voters: 0, weight: 0 } });
    await flush();
    // the first request carried `false`, the last click is `false`: no second request
    expect(calls.length - before).toBe(2);
    await Promise.all(more);

    const last = [true, false].map((on) => client.vote(c.id, on));
    next().reply(200, { card: { ...c, votedByMe: true, voters: 1, weight: 1 } });
    await flush();
    const second = next();
    expect(second.body).toEqual({ on: false });
    second.reply(200, { card: { ...c, votedByMe: false, voters: 0, weight: 0 } });
    await Promise.all(last);
    expect(calls.length - before).toBe(4);
    expect(client.getSnapshot().lists.feature.cards[0]).toMatchObject({ votedByMe: false, voters: 0 });
  });

  it("votes on the card a merged card was merged into, and removes a vote on the merged card there", async () => {
    const target = card({ title: "Dark mode", voters: 4, weight: 4 });
    const merged = card({ title: "Night theme", voters: 1, weight: 1, mergedInto: { id: target.id, title: "Dark mode", stage: "planned" } });
    const own = card({ title: "Dark UI", votedByMe: true, voters: 1, weight: 1, mergedInto: { id: target.id, title: "Dark mode", stage: "planned" } });
    const { client, next, calls } = await loaded([target, merged, own]);
    expect(voteTarget(merged)).toBe(target.id);
    expect(voteTarget(own)).toBe(own.id);
    expect(voteTarget(target)).toBe(target.id);

    const p = client.vote(merged.id, true);
    const cards = () => client.getSnapshot().lists.feature.cards;
    expect(cards()[0]).toMatchObject({ votedByMe: true, voters: 5 });
    expect(cards()[1]).toMatchObject({ votedByMe: false, voters: 1 });
    expect(client.getSnapshot().lists.feature.busy).toEqual({ [target.id]: "vote" });
    expect(next()).toMatchObject({ url: `/api/feedback/cards/${target.id}/vote`, body: { on: true } });
    calls.at(-1)!.reply(200, { card: { ...target, votedByMe: true, voters: 5, weight: 5 } });
    expect(await p).toEqual({ ok: true, value: { voters: 5, weight: 5, votedByMe: true } });

    // The viewer's own vote on a merged card is removed where it is.
    const q = client.vote(own.id, false);
    expect(next()).toMatchObject({ url: `/api/feedback/cards/${own.id}/vote`, body: { on: false } });
    calls.at(-1)!.reply(200, { card: { ...own, votedByMe: false, voters: 0, weight: 0 } });
    expect(await q).toMatchObject({ ok: true, value: { votedByMe: false } });
    expect(calls.filter((c) => !c.done)).toHaveLength(0);
  });

  it("votes on the target when the server says the card was merged meanwhile, and reloads the list", async () => {
    const stale = card({ title: "Night theme" });
    const target = card({ title: "Dark mode", voters: 2, weight: 2 });
    const { client, next, calls } = await loaded([stale, target]);
    const p = client.vote(stale.id, true);
    expect(next()).toMatchObject({ url: `/api/feedback/cards/${stale.id}/vote` });
    calls.at(-1)!.reply(409, { error: { code: "conflict", message: "This request was merged", detail: { mergedInto: target.id } } });
    await flush();
    expect(client.getSnapshot().lists.feature.cards[0]).toMatchObject({ votedByMe: false, voters: 0 });
    const pending = calls.filter((c) => !c.done).map((c) => `${c.method} ${c.url}`);
    expect(pending).toEqual(["GET /api/feedback/cards?kind=feature", `POST /api/feedback/cards/${target.id}/vote`]);
    calls.find((c) => !c.done && c.method === "POST")!.reply(200, { card: { ...target, votedByMe: true, voters: 3, weight: 3 } });
    expect(await p).toEqual({ ok: true, value: { voters: 3, weight: 3, votedByMe: true } });
  });

  it("offers only done shared cards as merge targets in a resolved kind", async () => {
    const a = card({ title: "Crash on save", kind: "bug" });
    const open = card({ title: "Crash on load", kind: "bug", shareable: true, mine: true });
    const done = card({ title: "Crash on exit", kind: "bug", shareable: true, mine: true, stage: "done" });
    const team = card({ title: "Crash reports", kind: "bug", author: "team" });
    const s = setup();
    const loading = s.client.load("bug");
    s.next().reply(200, { cards: [a], info: { ...info, operator: true, visibility: { feature: "public", bug: "resolved" } } });
    await loading;
    const t = s.client.operator.mergeTargets(a.id, "crash");
    s.next().reply(200, { cards: [open, done, team] });
    expect(await t).toEqual({ ok: true, value: [done, team] });
  });

  it("acts on the last intent when a vote toggled while in flight meets a merge the client has not seen", async () => {
    const stale = card({ title: "Night theme" });
    const target = card({ title: "Dark mode", voters: 2, weight: 2 });
    const { client, next, calls } = await loaded([stale, target]);
    const on = client.vote(stale.id, true);
    const off = client.vote(stale.id, false);
    expect(next()).toMatchObject({ url: `/api/feedback/cards/${stale.id}/vote`, body: { on: true } });
    calls.at(-1)!.reply(409, { error: { code: "conflict", message: "This request was merged", detail: { mergedInto: target.id } } });
    // The user took the vote back: nothing goes to the target, both callers see the card unvoted.
    expect(await on).toEqual({ ok: true, value: { voters: 0, weight: 0, votedByMe: false } });
    expect(await off).toEqual({ ok: true, value: { voters: 0, weight: 0, votedByMe: false } });
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    // The list reloads to show the merge; the server still lists the card unmerged here.
    const gets = calls.filter((c) => !c.done);
    expect(gets.map((c) => `${c.method} ${c.url}`)).toContain("GET /api/feedback/cards?kind=feature");
    for (const g of gets) g.reply(200, { cards: [stale, target], info });
    await flush();

    // Off then on again: the final intent is on, and one vote goes to the target.
    const a1 = client.vote(stale.id, true);
    const a2 = client.vote(stale.id, false);
    const a3 = client.vote(stale.id, true);
    expect(next()).toMatchObject({ url: `/api/feedback/cards/${stale.id}/vote`, body: { on: true } });
    calls.at(-1)!.reply(409, { error: { code: "conflict", message: "This request was merged", detail: { mergedInto: target.id } } });
    await flush();
    const posts = calls.filter((c) => !c.done && c.method === "POST");
    expect(posts.map((c) => [c.url, c.body])).toEqual([[`/api/feedback/cards/${target.id}/vote`, { on: true }]]);
    posts[0]!.reply(200, { card: { ...target, votedByMe: true, voters: 3, weight: 3 } });
    const want = { ok: true, value: { voters: 3, weight: 3, votedByMe: true } };
    expect(await a1).toEqual(want);
    expect(await a2).toEqual(want);
    expect(await a3).toEqual(want);
  });

  it("refuses a vote on your own card without a request", async () => {
    const own = card({ mine: true });
    const { client, calls } = await loaded([own]);
    const n = calls.length;
    const r = await client.vote(own.id, true);
    expect(r).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(calls).toHaveLength(n);
  });

  it("updates a card shown both in the list and in hints", async () => {
    vi.useFakeTimers();
    const c = card({ title: "Dark mode" });
    const { client, next } = await loaded([c]);
    client.setHintText("feature", "dark");
    await vi.advanceTimersByTimeAsync(300);
    next().reply(200, { cards: [c] });
    await vi.advanceTimersByTimeAsync(0);
    expect(client.getSnapshot().hints.feature.cards).toEqual([c]);

    const p = client.vote(c.id, true);
    const s = client.getSnapshot();
    expect(s.lists.feature.cards[0]!.votedByMe).toBe(true);
    expect(s.hints.feature.cards[0]!.votedByMe).toBe(true);
    next().reply(500, { error: { code: "weird" } });
    expect(await p).toMatchObject({ ok: false, error: { code: "server" } });
    expect(client.getSnapshot().hints.feature.cards[0]!.votedByMe).toBe(false);
  });
});

describe("client store: errors", () => {
  it.each([
    [400, "invalid", { field: "title", max: 120 }, "The title can have at most 120 characters."],
    [401, "unauthorized", undefined, "Please sign in to use the board."],
    [403, "forbidden", undefined, "You cannot do this."],
    [404, "not_found", undefined, "This card no longer exists."],
    [409, "conflict", undefined, "This card can no longer be changed."],
    [422, "limit", { limit: "openCardsPerUser" }, "You have many open cards. Please wait until some are resolved."],
    [429, "rate", { limit: "votesPerMinute", retryAfter: 1 }, "You are voting very fast. Please wait 1 second."],
  ] as const)("maps %i %s to a typed error with an English message", async (status, code, detail, message) => {
    const { client, sent } = setup();
    const p = client.create({ kind: "feature", title: "Hello" });
    (await sent()).reply(status, { error: { code, message: "server text", ...(detail ? { detail } : {}) } });
    const r = await p;
    expect(r).toEqual({ ok: false, error: { code, message, ...(detail ? { detail } : {}) } });
  });

  it("maps a rejected fetch to network and a non-JSON or unknown answer to server", async () => {
    const { client, sent } = setup();
    let p = client.create({ kind: "feature", title: "Hello" });
    (await sent()).fail();
    expect(await p).toMatchObject({ ok: false, error: { code: "network" } });
    p = client.create({ kind: "feature", title: "Hello" });
    (await sent()).reply(502, "Bad gateway");
    expect(await p).toMatchObject({ ok: false, error: { code: "server" } });
    p = client.create({ kind: "feature", title: "Hello" });
    (await sent()).reply(200, "not json");
    expect(await p).toMatchObject({ ok: false, error: { code: "server" } });
    expect(client.getSnapshot().lists.feature.creating).toBe(false);
  });

  it("a non-JSON answer keeps its code and catalogue message, and warns the developer with the status and likely causes", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { client, sent } = setup();
    const causes = "not JSON: a login redirect or middleware on the board's base URL, a wrong base-url, or a server crash";
    // A login page that middleware served instead of the route (after a followed redirect).
    let p = client.create({ kind: "feature", title: "Hello" });
    (await sent()).reply(200, "<!doctype html><title>Sign in</title>", { "content-type": "text/html" });
    expect(await p).toEqual({ ok: false, error: { code: "server", message: "Something went wrong. Please try again." } });
    expect(warn).toHaveBeenLastCalledWith(`feedback-board: /api/feedback/cards: HTTP 200, ${causes}`);
    p = client.create({ kind: "feature", title: "Hello" });
    (await sent()).reply(401, "<html>Unauthorized</html>");
    expect(await p).toEqual({ ok: false, error: { code: "unauthorized", message: "Please sign in to use the board." } });
    expect(warn).toHaveBeenLastCalledWith(`feedback-board: /api/feedback/cards: HTTP 401, ${causes}`);
    // A JSON answer without a known code is the plain server message, without a warning.
    p = client.create({ kind: "feature", title: "Hello" });
    (await sent()).reply(500, { error: { code: "weird" } });
    expect(await p).toEqual({ ok: false, error: { code: "server", message: "Something went wrong. Please try again." } });
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it("localises errors with a locale module, partial overrides and setLocale", async () => {
    const { client, sent } = setup({ locale: "pt", messages: pt });
    const p = client.create({ kind: "feature", title: "Olá" });
    (await sent()).reply(422, { error: { code: "limit", detail: { limit: "cardsPerDay" } } });
    const r = await p;
    expect(!r.ok && r.error.message).toBe("Adicionou muitos cartões hoje. Tente novamente amanhã.");
    expect(client.stageName("feature", "done")).toBe("Lançado");
    expect(client.stageName("bug", "done")).toBe("Corrigido");

    const partial = setup({ messages: { errors: { forbidden: "Nope." }, stages: { bug: { done: "Squashed" } } } }).client;
    expect(partial.describe({ code: "forbidden" })).toBe("Nope.");
    expect(partial.describe({ code: "not_found" })).toBe("This card no longer exists.");
    expect(partial.stageName("bug", "done")).toBe("Squashed");
    expect(partial.stageName("bug", "planned")).toBe("Planned");

    const listener = vi.fn();
    partial.subscribe(listener);
    partial.setLocale("pt", pt);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(partial.locale).toBe("pt");
    expect(partial.describe({ code: "forbidden" })).toBe("Não pode fazer isto.");
    expect(partial.intl.plural(1, { one: "# voto", other: "# votos" })).toBe("1 voto");
  });
});

describe("client store: create, edit, remove, operator", () => {
  it("creates with locale, context and fill time, inserts the card and reloads its list", async () => {
    const { client, sent, calls } = await loaded([], { locale: "pt-PT", context: () => ({ url: "/settings" }) });
    client.setHintText("feature", "ab");
    const p = client.create({ kind: "feature", title: "New idea", body: "Details", context: { plan: "pro" } });
    expect(client.getSnapshot().lists.feature.creating).toBe(true);
    const call = await sent();
    expect(call.method).toBe("POST");
    expect(call.url).toBe("/api/feedback/cards");
    expect(call.headers["content-type"]).toBe("application/json");
    expect(call.body).toMatchObject({ kind: "feature", title: "New idea", body: "Details", locale: "pt-PT", context: { url: "/settings", plan: "pro" } });
    expect(call.body.fillMs).toBeGreaterThanOrEqual(0);
    const created = card({ title: "New idea", mine: true, editable: true });
    call.reply(201, { card: created });
    expect(await p).toEqual({ ok: true, value: created });
    expect(client.getSnapshot().lists.feature).toMatchObject({ creating: false, reloading: true, cards: [created] });
    expect(calls.at(-1)).toMatchObject({ method: "GET", url: "/api/feedback/cards?kind=feature" });

    // no fill time without typing since the last create; context: false sends none
    const off = setup({ context: false });
    const q = off.client.create({ kind: "bug", title: "Broken" });
    expect((await off.sent()).body).toEqual({ kind: "bug", title: "Broken", locale: "en" });
    off.calls[0]!.reply(201, { card: card({ kind: "bug" }) });
    await q;
  });

  it("edits, removes and runs operator actions with busy flags and a reload", async () => {
    const mine = card({ mine: true, editable: true });
    const other = card();
    const { client, next, calls } = await loaded([mine, other]);

    const e = client.edit(mine.id, { title: "Better" });
    expect(client.getSnapshot().lists.feature.busy[mine.id]).toBe("edit");
    expect(next()).toMatchObject({ method: "PATCH", url: `/api/feedback/cards/${mine.id}`, body: { title: "Better" } });
    calls.at(-1)!.reply(200, { card: { ...mine, title: "Better" } });
    expect(await e).toMatchObject({ ok: true, value: { title: "Better" } });
    expect(client.getSnapshot().lists.feature.cards[0]!.title).toBe("Better");
    expect(client.getSnapshot().lists.feature.busy).toEqual({});
    next().reply(200, { cards: [{ ...mine, title: "Better" }, other], info });

    const d = client.remove(mine.id);
    const del = next();
    expect(del).toMatchObject({ method: "DELETE", body: undefined });
    del.reply(204);
    expect(await d).toEqual({ ok: true, value: undefined });
    expect(client.getSnapshot().lists.feature.cards).toEqual([other]);
    next().reply(200, { cards: [other], info });

    for (const [run, path, body] of [
      [() => client.operator.hide(other.id), "hide", { on: true }],
      [() => client.operator.publish(other.id, { title: "Clean" }), "publish", { title: "Clean" }],
      [() => client.operator.setStage(other.id, "planned"), "stage", { stage: "planned" }],
      [() => client.operator.merge(other.id, mine.id), "merge", { into: mine.id }],
      [() => client.operator.unmerge(other.id), "unmerge", {}],
    ] as const) {
      const p = (run as () => Promise<unknown>)();
      expect(client.getSnapshot().lists.feature.busy[other.id]).toBe("operator");
      expect(next()).toMatchObject({ method: "POST", url: `/api/feedback/cards/${other.id}/${path}`, body });
      calls.at(-1)!.reply(200, { card: other });
      expect(await p).toMatchObject({ ok: true });
      next().reply(200, { cards: [other], info });
    }
  });

  it("lists operator actions from the board info", () => {
    expect(operatorActions(null)).toEqual([]);
    expect(operatorActions(info)).toEqual([]);
    expect(operatorActions({ ...info, operator: true, tracker: true })).toEqual(["hide", "publish", "merge"]);
    expect(operatorActions({ ...info, operator: true })).toEqual(["hide", "publish", "stage", "merge"]);
  });

  it("searches merge targets without the card itself, merged cards and cards other users cannot see, and writes team cards", async () => {
    const a = card({ title: "Dark theme" });
    // Other users' cards come without `shareable`: the search shows them only when others see them.
    const b = card({ title: "Dark mode" });
    const c = card({ title: "Dark UI", shareable: true, mergedInto: { id: b.id, title: b.title, stage: "received" } });
    // The viewer's own cards come back too; the server refuses merges into these (FB-0014).
    const unpublished = card({ title: "Dark menus", shareable: true, published: false });
    const notShared = card({ title: "Dark icons", shareable: false });
    const hidden = card({ title: "Dark spam", shareable: true, hidden: true });
    const byTeam = card({ title: "Dark everything", author: "team" });
    const { client, next, sent, calls } = await loaded([a, b, c], { context: { page: "/x" } });

    const t = client.operator.mergeTargets(a.id, "dark");
    expect(next()).toMatchObject({ method: "GET", url: "/api/feedback/similar?kind=feature&q=dark" });
    calls.at(-1)!.reply(200, { cards: [a, b, c, unpublished, notShared, hidden, byTeam] });
    expect(await t).toEqual({ ok: true, value: [b, byTeam] });
    expect(await client.operator.mergeTargets("unknown", "dark")).toMatchObject({ ok: false, error: { code: "not_found" } });

    const team = client.operator.createTeamCard({ kind: "feature", title: "Offline mode" });
    expect(client.getSnapshot().lists.feature.creating).toBe(true);
    const post = await sent();
    // No context and no fill time: the team writes the card, no user filled a form.
    expect(post).toMatchObject({ method: "POST", url: "/api/feedback/cards", body: { kind: "feature", title: "Offline mode", locale: "en", asTeam: true } });
    expect(Object.keys(post.body).sort()).toEqual(["asTeam", "kind", "locale", "title"]);
    const made = card({ title: "Offline mode", author: "team" });
    post.reply(201, { card: made });
    expect(await team).toEqual({ ok: true, value: made });
    expect(client.getSnapshot().lists.feature.cards[0]).toEqual(made);
    expect(next()).toMatchObject({ method: "GET", url: "/api/feedback/cards?kind=feature" });
  });
});

describe("client store: duplicate hints", () => {
  it("waits for the debounce, skips short text, aborts the previous request and drops late answers", async () => {
    vi.useFakeTimers();
    const { client, calls } = setup();
    client.setHintText("feature", " da ");
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(0);
    expect(client.getSnapshot().hints.feature).toMatchObject({ text: "da", phase: "idle" });

    client.setHintText("feature", "dar");
    client.setHintText("feature", "dark");
    expect(client.getSnapshot().hints.feature.phase).toBe("waiting");
    await vi.advanceTimersByTimeAsync(299);
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/api/feedback/similar?kind=feature&q=dark");

    client.setHintText("feature", "dark mode");
    expect(calls[0]!.signal!.aborted).toBe(true);
    // At most one search a second (the server allows 60 a minute): the next
    // one waits until 1 s after the previous one started, not just the debounce.
    await vi.advanceTimersByTimeAsync(999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    const fresh = card({ title: "Dark mode" });
    calls[1]!.reply(200, { cards: [fresh] });
    calls[0]!.reply(200, { cards: [card({ title: "Old" })] });
    await vi.advanceTimersByTimeAsync(0);
    expect(client.getSnapshot().hints.feature).toMatchObject({ text: "dark mode", phase: "ready", cards: [fresh] });

    // cached: same text again sends nothing
    client.setHintText("feature", "dark");
    client.setHintText("feature", "Dark Mode");
    await vi.advanceTimersByTimeAsync(300);
    expect(calls).toHaveLength(2); // "Dark Mode" hit the cache before the "dark" timer fired
    expect(client.getSnapshot().hints.feature.cards).toEqual([fresh]);

    client.clearHints("feature");
    expect(client.getSnapshot().hints.feature).toEqual({ text: "", phase: "idle", cards: [] });
  });

  it("marks failed hints as error without a message", async () => {
    vi.useFakeTimers();
    const { client, next } = setup();
    client.setHintText("bug", "crash");
    await vi.advanceTimersByTimeAsync(300);
    next().reply(500, {});
    await vi.advanceTimersByTimeAsync(0);
    expect(client.getSnapshot().hints.bug).toEqual({ text: "crash", phase: "error", cards: [] });
  });
});

describe("client store: updates and changelog", () => {
  const update = (cardId: string) => ({ cardId, kind: "feature", title: "T", from: "received", to: "planned", at: "2026-12-01T10:00:00.000Z" });

  it("loads updates and marks them seen at once, restoring them when the request fails", async () => {
    const { client, next } = setup();
    const p = client.loadUpdates();
    expect(next().url).toBe("/api/feedback/updates");
    next().reply(200, { unread: 3, updates: [update("a"), update("b"), update("c")] });
    await p;
    expect(client.getSnapshot().updates).toMatchObject({ phase: "ready", unseen: 3 });

    let seen = client.markSeen(["a"]);
    expect(client.getSnapshot().updates).toMatchObject({ unseen: 2, updates: [{ cardId: "b" }, { cardId: "c" }] });
    const call = next();
    expect(call).toMatchObject({ method: "POST", url: "/api/feedback/updates/seen", body: { cardIds: ["a"] } });
    call.reply(200, { unread: 2 });
    expect(await seen).toEqual({ ok: true, value: undefined });

    seen = client.markSeen();
    expect(client.getSnapshot().updates).toMatchObject({ unseen: 0, updates: [] });
    expect(next().body).toEqual({});
    next().fail();
    expect(await seen).toMatchObject({ ok: false, error: { code: "network" } });
    expect(client.getSnapshot().updates).toMatchObject({ unseen: 2, updates: [{ cardId: "b" }, { cardId: "c" }] });
  });

  it("loads the changelog", async () => {
    const { client, next } = setup();
    const p = client.loadChangelog();
    expect(client.getSnapshot().changelog.phase).toBe("loading");
    expect(next().url).toBe("/api/feedback/changelog");
    next().reply(200, { entries: [{ id: "1", title: "v1", date: "2026-12-01", sections: [] }], fetchedAt: null, stale: true });
    await p;
    expect(client.getSnapshot().changelog).toMatchObject({ phase: "ready", stale: true, entries: [{ id: "1" }] });
  });
});

describe("client store: hydration", () => {
  const at = "2026-12-01T12:00:00.000Z";

  it("hydrates from server data without fetching", async () => {
    const c = card();
    const { client, calls } = setup({
      initial: {
        at,
        feature: { cards: [c], info },
        updates: { unread: 1, updates: [] },
        changelog: { entries: [], fetchedAt: at, stale: false },
      },
    });
    const s = client.getSnapshot();
    expect(s.lists.feature).toMatchObject({ phase: "ready", cards: [c], loadedAt: Date.parse(at) });
    expect(s.lists.bug.phase).toBe("idle");
    expect(s.info).toEqual(info);
    expect(s.updates).toMatchObject({ phase: "ready", unseen: 1 });
    expect(s.changelog.phase).toBe("ready");
    await client.load("feature");
    expect(calls).toHaveLength(0);
  });

  it("keeps data loaded later than the hydration and fills only idle slices when quiet", async () => {
    const newer = card();
    const { client } = await loaded([newer]);
    const listener = vi.fn();
    client.subscribe(listener);
    client.hydrate({ at: "2020-01-01T00:00:00.000Z", feature: { cards: [card()], info } });
    expect(client.getSnapshot().lists.feature.cards).toEqual([newer]);
    expect(listener).not.toHaveBeenCalled();

    const old = card({ kind: "bug" });
    client.hydrate({ at, bug: { cards: [old], info }, feature: { cards: [], info } }, { quiet: true });
    expect(client.getSnapshot().lists.bug.cards).toEqual([old]);
    expect(client.getSnapshot().lists.feature.cards).toEqual([newer]);
    expect(listener).not.toHaveBeenCalled();
    client.hydrate({ at: "2020-01-01T00:00:00.000Z" });
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe("client store: bug context", () => {
  /** A browser page at `/editor?token=x#y`. */
  function browser() {
    vi.stubGlobal("location", { pathname: "/editor", search: "?token=x", hash: "#y", href: "https://app.test/editor?token=x#y" });
    vi.stubGlobal("window", { innerWidth: 1024, innerHeight: 768 });
    vi.stubGlobal("navigator", { userAgent: "Safari/18", language: "fr-CH" });
  }
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** The context the client sends for one new card. */
  async function sent(extra: Partial<BoardClientOptions>, input: Parameters<ReturnType<typeof setup>["client"]["create"]>[0]) {
    const s = setup(extra);
    const p = s.client.create(input);
    await vi.waitFor(() => expect(s.calls).toHaveLength(1));
    const body = s.calls[0]!.body;
    s.calls[0]!.reply(201, { card: card({ kind: input.kind }) });
    await p;
    return body.context;
  }

  it("adds page (path only), app version, browser, viewport and language to bug reports, page and version to features", async () => {
    browser();
    expect(await sent({ appVersion: "3.1.0" }, { kind: "bug", title: "Broken" })).toEqual({
      page: "/editor", appVersion: "3.1.0", browser: "Safari/18", viewport: "1024x768", language: "fr-CH",
    });
    expect(await sent({ appVersion: "3.1.0" }, { kind: "feature", title: "Idea" })).toEqual({ page: "/editor", appVersion: "3.1.0" });
    // The user agent is sent as `browser` now, never as `userAgent`.
    expect(await sent({}, { kind: "bug", title: "Broken" })).not.toHaveProperty("userAgent");
  });

  it("lets host values override automatic ones and the card's own values override both", async () => {
    browser();
    expect(
      await sent({ appVersion: "1", context: () => ({ page: "/host", plan: "pro" }) }, { kind: "bug", title: "Broken", context: { plan: "team" } }),
    ).toMatchObject({ page: "/host", appVersion: "1", plan: "team", browser: "Safari/18" });
    // `false` sends no automatic context, only the card's own.
    expect(await sent({ context: false, appVersion: "1" }, { kind: "bug", title: "Broken", context: { a: "b" } })).toEqual({ a: "b" });
  });

  it("sends no automatic context outside a browser", async () => {
    expect(await sent({}, { kind: "bug", title: "Broken" })).toBeUndefined();
  });

  it("awaits an async host hook; skips one that throws or takes over 500 ms and still creates the card", async () => {
    browser();
    expect(await sent({ context: async () => ({ sentryEvent: "abc123" }) }, { kind: "bug", title: "Broken" })).toMatchObject({
      sentryEvent: "abc123", page: "/editor",
    });
    const throwing = await sent({ context: () => { throw new Error("no Sentry"); } }, { kind: "bug", title: "Broken" });
    expect(throwing).toMatchObject({ page: "/editor" });
    expect(await sent({ context: async () => Promise.reject(new Error("x")) }, { kind: "bug", title: "Broken" })).toMatchObject({ page: "/editor" });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const s = setup({ context: () => new Promise((r) => setTimeout(() => r({ late: "yes" }), 2000)) });
    const p = s.client.create({ kind: "bug", title: "Broken" });
    await vi.advanceTimersByTimeAsync(499);
    expect(s.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(s.calls).toHaveLength(1));
    expect(s.calls[0]!.body.context).toEqual({ page: "/editor", browser: "Safari/18", viewport: "1024x768", language: "fr-CH" });
    s.calls[0]!.reply(201, { card: card({ kind: "bug" }) });
    expect(await p).toMatchObject({ ok: true });
  });

  it("leaves out keys the user removed, empty values and keys the server would refuse", async () => {
    browser();
    const hostHook = () => ({ replay: "", "bad key": "x", sentryEvent: "e1", n: 5 as unknown as string });
    expect(
      await sent({ context: hostHook, appVersion: "1" }, { kind: "bug", title: "Broken", omitContext: ["browser", "sentryEvent"] }),
    ).toEqual({ page: "/editor", appVersion: "1", viewport: "1024x768", language: "fr-CH", n: "5" });
  });

  it("reports a hook that throws or times out to onError, default console.error", async () => {
    browser();
    const onError = vi.fn();
    const boom = new Error("no Sentry");
    await sent({ onError, context: () => { throw boom; } }, { kind: "bug", title: "Broken" });
    expect(onError).toHaveBeenCalledWith(boom, { where: "context" });

    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    await sent({ context: async () => Promise.reject(boom) }, { kind: "bug", title: "Broken" });
    expect(spy).toHaveBeenCalledWith("feedback-board: context hook failed", boom);
    spy.mockRestore();

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const late = vi.fn();
    const s = setup({ onError: late, context: () => new Promise(() => {}) });
    const p = s.client.create({ kind: "bug", title: "Broken" });
    await vi.advanceTimersByTimeAsync(500);
    await vi.waitFor(() => expect(s.calls).toHaveLength(1));
    expect(late.mock.calls[0]![0]).toBeInstanceOf(Error);
    expect(String(late.mock.calls[0]![0])).toContain("500 ms");
    s.calls[0]!.reply(201, { card: card({ kind: "bug" }) });
    await p;
    vi.useRealTimers();
  });

  it("sends exactly the shown context minus removed keys, adding nothing new", async () => {
    browser();
    const ctx = await sent(
      { context: () => ({ fresh: "new" }), appVersion: "2" },
      { kind: "bug", title: "Broken", context: { plan: "team" }, shownContext: { page: "/old", error1: "Shown error", error2: "Kept" }, omitContext: ["error1"] },
    );
    expect(ctx).toEqual({ page: "/old", error2: "Kept" });
  });

  it("never sends a lone surrogate half, so Postgres accepts the JSON", async () => {
    browser();
    const ctx = await sent({ context: () => ({ cut: "x".repeat(499) + "\u{1F600}", lone: "a\ud83db", whole: "\u{1F600}" }) }, { kind: "bug", title: "Broken" });
    expect(ctx).toMatchObject({ cut: "x".repeat(499), lone: "ab", whole: "\u{1F600}" });
  });

  it("resolves a network error, not a rejection, when the context module fails to load", async () => {
    browser();
    vi.resetModules();
    vi.doMock("../src/card-context.js", () => {
      throw new Error("chunk gone");
    });
    try {
      const { createBoardClient } = await import("../src/client.js");
      const { fn, calls } = deferredFetch();
      const client = createBoardClient({ baseUrl: "/api/feedback", fetch: fn });
      const r = await client.create({ kind: "bug", title: "Broken thing" });
      expect(r).toMatchObject({ ok: false, error: { code: "network" } });
      expect(client.getSnapshot().lists.bug.creating).toBe(false);
      expect(calls).toHaveLength(0);
    } finally {
      vi.doUnmock("../src/card-context.js");
      vi.resetModules();
    }
  });

  it("fits the context into the server's limits, dropping automatic keys before host keys", async () => {
    browser();
    const many = Object.fromEntries(Array.from({ length: 18 }, (_, i) => [`k${i}`, "v"]));
    const ctx = await sent({ context: () => many, appVersion: "1" }, { kind: "bug", title: "Broken" });
    expect(Object.keys(ctx)).toHaveLength(20);
    expect(ctx).toMatchObject({ page: "/editor", appVersion: "1", ...many });

    const long = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`h${i}`, "é".repeat(600)]));
    const fitted = await sent({ context: () => long }, { kind: "bug", title: "Broken" });
    for (const v of Object.values(fitted)) expect(v.length).toBeLessThanOrEqual(500);
    expect(new TextEncoder().encode(JSON.stringify(fitted)).length).toBeLessThanOrEqual(4096);
    // Every automatic key went first; the host keeps the first ones it gave.
    expect(Object.keys(fitted)).toEqual(["h0", "h1", "h2", "h3"]);
  });

  it("previews the context a card would carry, with the card's own values", async () => {
    browser();
    const { client, calls } = setup({ context: async () => ({ plan: "pro" }) });
    expect(await client.previewContext("bug", { plan: "team" })).toEqual({
      page: "/editor", browser: "Safari/18", viewport: "1024x768", language: "fr-CH", plan: "team",
    });
    expect(await client.previewContext("feature")).toEqual({ page: "/editor", plan: "pro" });
    expect(calls).toHaveLength(0);
  });
});
