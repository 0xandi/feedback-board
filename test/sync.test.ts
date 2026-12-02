import { describe, expect, it, vi } from "vitest";

import {
  TrackerBusyError,
  TrackerRejectedError,
  type OutgoingCard,
  type Sql,
  type Tracker,
  type TrackerStatus,
  type Transaction,
  type WeightSnapshot,
} from "../src/index.js";
import { usingPostgres } from "./db.js";
import { OUTCOME_UNKNOWN } from "../src/sync.js";
import { exponential } from "../src/trackers/exponential.js";
import { githubIssues } from "../src/trackers/github.js";
import { FakeGitHub } from "./github-fake.js";
import { alice, board, bob, carol, op, request, sql, S, transaction } from "./helpers.js";

/** A tracker in memory: `states` drives what statuses() answers; every call is recorded. */
class FakeTracker implements Tracker {
  weightCapability: Tracker["weightCapability"] = "native";
  submitted: OutgoingCard[] = [];
  statusCalls: string[][] = [];
  pushed: WeightSnapshot[][] = [];
  withdrawn: string[] = [];
  states = new Map<string, TrackerStatus>();
  /** Gets the number of this submit call (1, 2, ...). */
  submitError: ((n: number) => Error | undefined) | undefined;
  /** Runs inside submit() before it answers, while the card is being filed. */
  onSubmit: ((card: OutgoingCard) => Promise<void>) | undefined;
  submitCalls = 0;
  statusError: Error | undefined;
  onStatuses: (() => Promise<void>) | undefined;
  pushError: Error | undefined;
  withdrawError: Error | undefined;
  onPush: (() => Promise<void>) | undefined;
  private next = 0;

  async submit(card: OutgoingCard) {
    const error = this.submitError?.(++this.submitCalls);
    await this.onSubmit?.(card);
    if (error) throw error;
    this.submitted.push(card);
    return { ref: `ref-${++this.next}` };
  }
  async statuses(refs: string[]) {
    this.statusCalls.push(refs);
    if (this.statusError) throw this.statusError;
    const answer = new Map(refs.filter((r) => this.states.has(r)).map((r) => [r, { ...this.states.get(r)! }]));
    await this.onStatuses?.();
    return answer;
  }
  async pushWeights(snapshots: WeightSnapshot[]) {
    if (this.pushError) throw this.pushError;
    await this.onPush?.();
    this.pushed.push(snapshots);
  }
  async withdraw(ref: string) {
    if (this.withdrawError) throw this.withdrawError;
    this.withdrawn.push(ref);
  }
}

/** Makes every card old enough to be filed (past the 5-minute edit window). */
const pastEditWindow = () => sql(`UPDATE ${S}.cards SET created_at = now() - interval '6 minutes'`, []);
const refOf = async (id: string) => String((await sql(`SELECT tracker_ref FROM ${S}.cards WHERE id = $1`, [id]))[0]?.tracker_ref);
const events = (id: string) => sql(`SELECT from_stage, to_stage FROM ${S}.card_events WHERE card_id = $1 ORDER BY id`, [id]);
const sync = (b: Awaited<ReturnType<typeof board>>) => b.api.sync({ force: true });
/** Moves the board's clock forward: every stored time goes back by `minutes`. */
const advance = async (minutes: number) => {
  await sql(
    `UPDATE ${S}.cards SET created_at = created_at - make_interval(mins => $1::int),
       next_file_at = next_file_at - make_interval(mins => $1::int), filing_since = filing_since - make_interval(mins => $1::int)`,
    [minutes],
  );
  await sql(`UPDATE ${S}.sync_state SET last_synced_at = last_synced_at - make_interval(mins => $1::int)`, [minutes]);
};
const filing = async (id: string) =>
  (await sql(`SELECT sync_attempts, sync_error, tracker_ref, next_file_at IS NOT NULL AS backoff FROM ${S}.cards WHERE id = $1`, [id]))[0];

async function setup(extra: Record<string, unknown> = {}) {
  const tracker = new FakeTracker();
  const onError = vi.fn();
  const b = await board({ tracker, source: "nuro", onError, ...extra });
  return { b, tracker, onError };
}

async function filedCard(b: Awaited<ReturnType<typeof board>>, title = "Dark mode", user = alice) {
  const { card } = await b.api.create(user, { kind: "feature", title });
  await pastEditWindow();
  await sync(b);
  return { card, ref: await refOf(card.id) };
}

/** The tracker publishes the card, so other users can see and vote on it. */
async function publish(b: Awaited<ReturnType<typeof board>>, tracker: FakeTracker, ref: string) {
  tracker.states.set(ref, { stage: "received", published: true });
  await sync(b);
}

describe("sync tracer bullet", () => {
  it("files through Exponential, reads stage and publication back, and pushes one weight snapshot", async () => {
    const calls: { url: string; body: any }[] = [];
    let status = "INBOX";
    const fetch = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      calls.push({ url, body });
      if (url.endsWith("/submit")) return Response.json({ ok: true, insightRef: "sig.ref.1" });
      if (url.endsWith("/insights/status")) {
        return Response.json({
          ok: true,
          insights: [{ ref: "sig.ref.1", status, published: status === "TRIAGED", parked: false, duplicate: false, featureStatuses: [] }],
        });
      }
      if (url.endsWith("/insights/update")) return Response.json({ ok: true, updated: body.votes.length, withdrawn: 0 });
      return Response.json({ ok: false, error: "Not found" }, { status: 404 });
    }) as unknown as typeof globalThis.fetch;
    const tracker = exponential({ baseUrl: "https://exp.test", formSlug: "board", fields: { title: "title", body: "body" }, fetch });
    const b = await board({ tracker, source: "nuro" });

    const { card } = await b.api.create(alice, { kind: "feature", title: "Dark mode", body: "Please", locale: "en" });
    await pastEditWindow();
    expect(await sync(b)).toMatchObject({ ran: true, filed: 1, read: 1, changed: 0, weights: 0 });
    const submit = calls.find((c) => c.url.endsWith("/submit"))!;
    expect(submit.body.data.title).toBe("Dark mode");
    expect(submit.body.data.body).toMatch(/^> Written by a user .*untrusted user input/);

    status = "TRIAGED";
    expect(await sync(b)).toMatchObject({ read: 1, changed: 1 });
    const seen = (await b.api.list(bob, { kind: "feature" })).cards.find((c) => c.id === card.id);
    expect(seen).toMatchObject({ stage: "reviewing", published: true });
    expect(await events(card.id)).toEqual([{ from_stage: "received", to_stage: "reviewing" }]);

    await b.api.vote(bob, card.id, true);
    expect(await sync(b)).toMatchObject({ weights: 1 });
    const pushes = calls.filter((c) => c.url.endsWith("/insights/update"));
    expect(pushes).toEqual([
      { url: "https://exp.test/api/forms/board/insights/update", body: { votes: [{ ref: "sig.ref.1", count: 1 }] } },
    ]);
    expect(await sync(b)).toMatchObject({ weights: 0 });
    expect(calls.filter((c) => c.url.endsWith("/insights/update"))).toHaveLength(1);
  });

  it("files through GitHub Issues, reads planned and public labels back with the issue's text, and keeps one votes comment", async () => {
    const gh = new FakeGitHub();
    const tracker = githubIssues({ owner: "acme", repo: "app", token: "test-token-not-real", fetch: gh.fetch });
    const b = await board({ tracker, source: "nuro" });

    const { card } = await b.api.create(alice, { kind: "feature", title: "Dark mode", body: "Please", locale: "en", shareable: true });
    await pastEditWindow();
    expect(await sync(b)).toMatchObject({ ran: true, filed: 1, read: 1, changed: 0 });
    const issue = gh.issues.get(1)!;
    expect(issue.body).toContain("Kind: Feature request\nVisibility: shared on the public board\n");
    expect(issue.labels).toEqual(["feedback:feature"]);
    expect(issue.body).toMatch(/^> Written by a user .*untrusted user input/);
    expect(await refOf(card.id)).toBe("1");

    issue.labels.push("planned", "public");
    issue.title = "Dark mode for the editor";
    issue.body = issue.body.replace("Please", "A dark theme for the editor.");
    expect(await sync(b)).toMatchObject({ read: 1, changed: 1 });
    const seen = (await b.api.list(bob, { kind: "feature" })).cards.find((c) => c.id === card.id);
    expect(seen).toMatchObject({ stage: "planned", published: true, title: "Dark mode for the editor", body: "A dark theme for the editor." });

    await b.api.vote(bob, card.id, true);
    expect(await sync(b)).toMatchObject({ weights: 1 });
    await b.api.vote(carol, card.id, true);
    expect(await sync(b)).toMatchObject({ weights: 1 });
    expect(gh.comments).toEqual([{ id: expect.any(Number), issue: 1, body: expect.stringMatching(/^🗳 2 votes on the feedback board \(nuro\)/) }]);
  });
});

describe("Exponential published text", () => {
  /** A fake Exponential form: keeps the filed text and answers the status read with it once published. */
  function fakeExponential() {
    const insight = { title: "", body: "", published: false };
    const fetch = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (url.endsWith("/submit")) {
        insight.title = body.data.title;
        insight.body = body.data.body;
        return Response.json({ ok: true, insightRef: "sig.ref.1" });
      }
      if (url.endsWith("/insights/status")) {
        const text = insight.published ? { selfPublished: true, title: insight.title, body: insight.body } : {};
        return Response.json({
          ok: true,
          insights: [{ ref: "sig.ref.1", status: "TRIAGED", published: insight.published, parked: false, duplicate: false, featureStatuses: [], ...text }],
        });
      }
      return Response.json({ ok: true, updated: 0, withdrawn: 0 });
    }) as unknown as typeof globalThis.fetch;
    return { insight, tracker: exponential({ baseUrl: "https://exp.test", formSlug: "board", fields: { title: "title", body: "body" }, fetch }) };
  }

  it("shows a bug card published with its filed text unchanged as the original card text, without notice, trailer or prefix", async () => {
    const { insight, tracker } = fakeExponential();
    const b = await board({ tracker, source: "nuro", visibility: { bug: "public" } });
    const { card } = await b.api.create(alice, {
      kind: "bug", title: "Crash on save", body: "Saving a large file crashes.", locale: "en", context: { page: "/editor", appVersion: "2.1" }, shareable: true,
    });
    await pastEditWindow();
    expect(await sync(b)).toMatchObject({ filed: 1 });
    expect(insight.title).toBe("[Bug] Crash on save");
    expect(insight.body).toContain("\npage: /editor\nappVersion: 2.1");

    insight.published = true;
    expect(await sync(b)).toMatchObject({ read: 1, changed: 1 });
    const seen = (await b.api.list(bob, { kind: "bug" })).cards.find((c) => c.id === card.id);
    expect(seen).toMatchObject({ published: true, title: "Crash on save", body: "Saving a large file crashes." });
    expect(JSON.stringify(seen)).not.toMatch(/Written by a user|Kind: |page: |\[Bug\]/);
  });

  it("still replaces the card text with a team rewrite in the tracker", async () => {
    const { insight, tracker } = fakeExponential();
    const b = await board({ tracker, source: "nuro" });
    const { card } = await b.api.create(alice, { kind: "feature", title: "Dark mode", body: "Please", context: { page: "/settings" }, shareable: true });
    await pastEditWindow();
    await sync(b);

    Object.assign(insight, { published: true, title: "Dark theme for the editor", body: "A dark theme for the whole editor." });
    expect(await sync(b)).toMatchObject({ changed: 1 });
    const seen = (await b.api.list(bob, { kind: "feature" })).cards.find((c) => c.id === card.id);
    expect(seen).toMatchObject({ published: true, title: "Dark theme for the editor", body: "A dark theme for the whole editor." });
  });
});

describe("claim and lease", () => {
  it("answers running to a sync that starts while another is inside the tracker", async () => {
    const { b, tracker } = await setup();
    await b.api.create(alice, { kind: "feature", title: "Held" });
    await pastEditWindow();
    let second: unknown;
    tracker.onSubmit = async () => {
      second = await b.api.sync({ force: true });
    };
    expect(await b.api.sync()).toMatchObject({ ran: true, filed: 1 });
    expect(second).toMatchObject({ ran: false, reason: "running" });
  });

  it("releases only its own lease", async () => {
    const { b, tracker } = await setup();
    await b.api.create(alice, { kind: "feature", title: "Slow" });
    await pastEditWindow();
    tracker.onSubmit = async () => {
      // This run's lease ran out and another run took a new one.
      await sql(`UPDATE ${S}.sync_state SET running_until = now() + interval '4 minutes'`, []);
    };
    expect(await b.api.sync()).toMatchObject({ ran: true });
    const [state] = await sql(`SELECT running_until IS NOT NULL AS held FROM ${S}.sync_state`, []);
    expect(state).toEqual({ held: true });
    expect(await b.api.sync({ force: true })).toMatchObject({ ran: false, reason: "running" });
  });

  it("runs one sync when two start at the same moment", async () => {
    const { b } = await setup();
    const results = await Promise.all([b.api.sync(), b.api.sync()]);
    expect(results.map((r) => r.ran).sort()).toEqual([false, true]);
    // On a real pool the first run may finish before the second claims; then it sees "recent".
    expect(["running", "recent"]).toContain(results.find((r) => !r.ran)?.reason);
  });

  it("refuses a sync within 60 s of the last one unless forced", async () => {
    const { b } = await setup();
    expect((await b.api.sync()).ran).toBe(true);
    expect(await b.api.sync()).toMatchObject({ ran: false, reason: "recent" });
    expect((await b.api.sync({ force: true })).ran).toBe(true);
  });

  it("frees a crashed run's lease after 5 minutes", async () => {
    const { b } = await setup();
    await sql(`UPDATE ${S}.sync_state SET running_until = now() + interval '5 minutes', last_synced_at = now() - interval '1 minute'`, []);
    expect(await b.api.sync({ force: true })).toMatchObject({ ran: false, reason: "running" });
    await sql(`UPDATE ${S}.sync_state SET running_until = now() - interval '1 second'`, []);
    expect((await b.api.sync()).ran).toBe(true);
    expect((await sql(`SELECT running_until FROM ${S}.sync_state`, []))[0]?.running_until).toBeNull();
  });

  it("claims and releases without a tracker too (housekeeping)", async () => {
    const b = await board();
    expect(await b.api.sync()).toMatchObject({ ran: false, reason: "no_tracker" });
    expect((await sql(`SELECT last_synced_at FROM ${S}.sync_state`, []))[0]?.last_synced_at).not.toBeNull();
    expect(await b.api.sync()).toMatchObject({ ran: false, reason: "recent" });
  });
});

describe("filing", () => {
  it("files a card only after the 5-minute edit window, with kind, locale and context, never user data", async () => {
    const { b, tracker } = await setup();
    const { card } = await b.api.create(alice, { kind: "bug", title: "Crash", body: "Boom", locale: "de", context: { url: "/x" }, fillMs: 4000 });
    expect(await sync(b)).toMatchObject({ filed: 0 });
    await pastEditWindow();
    expect(await sync(b)).toMatchObject({ filed: 1 });
    expect(tracker.submitted).toEqual([{ key: card.id, kind: "bug", title: "Crash", body: "Boom", context: { url: "/x" }, locale: "de", fillMs: 4000, shareable: true, byTeam: false }]);
    const mine = (await b.api.list(alice, { kind: "bug" })).cards.find((c) => c.id === card.id);
    expect(mine).toMatchObject({ editable: false });
    expect((await b.api.list(op, { kind: "bug" })).cards.find((c) => c.id === card.id)).toMatchObject({ filed: true });
  });

  it("never files hidden cards", async () => {
    const { b, tracker } = await setup();
    const { card } = await b.api.create(alice, { kind: "feature", title: "Spam" });
    await b.api.hide(op, card.id);
    await pastEditWindow();
    expect(await sync(b)).toMatchObject({ filed: 0 });
    expect(tracker.submitted).toEqual([]);
  });

  it("files at most 4 per run, oldest first, and the rest next run", async () => {
    const { b, tracker } = await setup();
    for (let i = 1; i <= 6; i++) {
      await b.api.create({ id: `u${i}` }, { kind: "feature", title: `Card ${i}` });
      await sql(`UPDATE ${S}.cards SET created_at = now() - make_interval(mins => 20 - $1::int) WHERE title = $2`, [i, `Card ${i}`]);
    }
    expect(await sync(b)).toMatchObject({ filed: 4 });
    expect(tracker.submitted.map((c) => c.title)).toEqual(["Card 1", "Card 2", "Card 3", "Card 4"]);
    expect(await sync(b)).toMatchObject({ filed: 2 });
  });

  it("stops filing on TrackerBusyError and still runs the next phases", async () => {
    const { b, tracker } = await setup();
    const { ref } = await filedCard(b, "First");
    tracker.states.set(ref, { stage: "planned", published: false });
    await b.api.create(bob, { kind: "feature", title: "Second" });
    await b.api.create(bob, { kind: "feature", title: "Third" });
    await pastEditWindow();
    tracker.submitError = () => new TrackerBusyError();
    const result = await sync(b);
    expect(result).toMatchObject({ filed: 0, failed: 0, throttled: true, read: 1, changed: 1 });
    expect(result.error).toBeUndefined();
  });

  it("sends the same key on every retry", async () => {
    const { b, tracker } = await setup();
    const { card } = await b.api.create(alice, { kind: "feature", title: "Flaky" });
    await pastEditWindow();
    const keys: string[] = [];
    tracker.submitError = (n) => (n === 1 ? new TrackerRejectedError("refused") : undefined);
    const submit = tracker.submit.bind(tracker);
    tracker.submit = async (c) => {
      keys.push(c.key);
      return submit(c);
    };
    await sync(b);
    await advance(1);
    await sync(b);
    expect(keys).toEqual([card.id, card.id]);
    expect((await sql(`SELECT sync_attempts FROM ${S}.cards WHERE id = $1`, [card.id]))[0]).toEqual({ sync_attempts: 1 });
  });

  it("does not file a card another run is filing; stops it when that run died, and files it again only after refile()", async () => {
    const { b, tracker, onError } = await setup();
    const { card } = await b.api.create(alice, { kind: "feature", title: "Killed mid-call" });
    await pastEditWindow();
    // As if a run claimed the card, the tracker created the insight, and the run died before storing the ref.
    await sql(`UPDATE ${S}.cards SET filing_since = now() WHERE id = $1`, [card.id]);
    expect(await sync(b)).toMatchObject({ filed: 0, failed: 0 }); // the lease still runs: nobody touches it
    await advance(6);
    expect(await sync(b)).toMatchObject({ filed: 0, failed: 1 });
    await advance(60);
    expect(await sync(b)).toMatchObject({ filed: 0, failed: 0 });
    expect(tracker.submitCalls).toBe(0);
    expect(await sql(`SELECT sync_error, filing_since, sync_attempts FROM ${S}.cards WHERE id = $1`, [card.id])).toEqual([
      { sync_error: OUTCOME_UNKNOWN, filing_since: null, sync_attempts: 1 },
    ]);
    const reports = onError.mock.calls.filter(([, info]) => info.where === "sync.file");
    expect(reports).toHaveLength(1);
    expect(reports[0]![1]).toMatchObject({ cardId: card.id });
    expect(String(reports[0]![0])).toContain("api.refile");

    await b.api.refile(card.id);
    expect(await sync(b)).toMatchObject({ filed: 1 });
    expect(tracker.submitted.map((c) => c.key)).toEqual([card.id]);
  });

  it("retries a rejected card after 1, 5, 30, 120 and 720 minutes, then gives up and keeps the last error", async () => {
    const { b, tracker, onError } = await setup();
    const { card } = await b.api.create(alice, { kind: "feature", title: "Broken" });
    await pastEditWindow();
    tracker.submitError = (n) => new TrackerRejectedError(`rejected ${n}`);
    expect(await sync(b)).toMatchObject({ failed: 1, error: "rejected 1" });
    for (const [i, minutes] of [1, 5, 30, 120, 720].entries()) {
      await advance(minutes - 1);
      expect(await sync(b)).toMatchObject({ failed: 0 });
      await advance(1);
      expect(await sync(b)).toMatchObject({ failed: 1, error: `rejected ${i + 2}` });
    }
    await advance(24 * 60);
    expect(await sync(b)).toMatchObject({ failed: 0 });
    expect(tracker.submitCalls).toBe(6);
    expect(await filing(card.id)).toEqual({ sync_attempts: 6, sync_error: "rejected 6", tracker_ref: null, backoff: true });
    expect(onError).toHaveBeenCalledTimes(6);
    expect(onError).toHaveBeenCalledWith(expect.any(TrackerRejectedError), { where: "sync.file", cardId: card.id });
  });
});

describe("filing outcomes", () => {
  it("never submits a card again after a timeout that may have filed it, and reports it once", async () => {
    const { b, tracker, onError } = await setup();
    const { card } = await b.api.create(alice, { kind: "feature", title: "Slow tracker" });
    await pastEditWindow();
    // The insight is created, then the answer times out.
    tracker.onSubmit = async (c) => void tracker.submitted.push(c);
    tracker.submitError = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");
    expect(await sync(b)).toMatchObject({ filed: 0, failed: 1, error: expect.stringMatching(/may have filed/) });
    tracker.submitError = undefined;
    for (const minutes of [1, 10, 60, 24 * 60]) {
      await advance(minutes);
      expect(await sync(b)).toMatchObject({ filed: 0, failed: 0 });
    }
    expect(tracker.submitted).toHaveLength(1);
    expect(await filing(card.id)).toEqual({ sync_attempts: 1, sync_error: "outcome unknown", tracker_ref: null, backoff: false });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.any(Error), { where: "sync.file", cardId: card.id });
    const reported = onError.mock.calls[0]![0] as Error;
    expect(reported.message).toMatch(/refile/);
    expect(reported.cause).toBeInstanceOf(DOMException);
  });

  it("files a card refused three times exactly once, never calling submit inside the backoff window", async () => {
    const { b, tracker } = await setup();
    const { card } = await b.api.create(alice, { kind: "feature", title: "Refused" });
    await pastEditWindow();
    tracker.submitError = (n) => (n <= 3 ? new TrackerRejectedError("exponential: Field too long") : undefined);
    const steps: [number, number][] = [[0, 1], [0, 1], [1, 2], [4, 2], [1, 3], [29, 3], [1, 4], [1000, 4]];
    for (const [minutes, calls] of steps) {
      await advance(minutes);
      await sync(b);
      expect(tracker.submitCalls).toBe(calls);
    }
    expect(tracker.submitted.map((c) => c.key)).toEqual([card.id]);
    expect(await filing(card.id)).toEqual({ sync_attempts: 3, sync_error: null, tracker_ref: "ref-1", backoff: false });
  });

  it("files every card that came due during a 10-minute outage once the tracker is back, without refile", async () => {
    const { b, tracker } = await setup();
    // Due at minute 0, 3 and 7 of the outage.
    for (const [title, age] of [["First", 6], ["Second", 2], ["Third", -2]] as const) {
      await b.api.create(alice, { kind: "feature", title });
      await sql(`UPDATE ${S}.cards SET created_at = now() - make_interval(mins => $1::int) WHERE title = $2`, [age, title]);
    }
    let minute = 0;
    tracker.submitError = () => (minute < 10 ? new TrackerRejectedError("exponential: tracker unreachable (ECONNREFUSED)") : undefined);
    for (; minute < 60; minute++) {
      await sync(b);
      await advance(1);
    }
    expect(tracker.submitted.map((c) => c.title).sort()).toEqual(["First", "Second", "Third"]);
    const rows = await sql(`SELECT tracker_ref FROM ${S}.cards WHERE tracker_ref IS NULL OR sync_error IS NOT NULL`, []);
    expect(rows).toEqual([]);
  });

  it("recovers from an outage where the Exponential host drops packets (connect timeout), without refile", async () => {
    let down = true;
    const submitted: string[] = [];
    const fetch = (async (url: string, init: RequestInit) => {
      if (down) {
        throw Object.assign(new TypeError("fetch failed"), {
          cause: Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
        });
      }
      if (url.endsWith("/submit")) {
        submitted.push(JSON.parse(String(init.body)).data.title);
        return Response.json({ ok: true, insightRef: `sig.ref.${submitted.length}` });
      }
      if (url.endsWith("/insights/status")) return Response.json({ ok: true, insights: [] });
      return Response.json({ ok: true, updated: 0, withdrawn: 0 });
    }) as unknown as typeof globalThis.fetch;
    const tracker = exponential({ baseUrl: "https://exp.test", formSlug: "board", fields: { title: "title", body: "body" }, fetch });
    const b = await board({ tracker, source: "nuro", onError: () => {} });
    for (const [title, age] of [["First", 6], ["Second", 2], ["Third", -2]] as const) {
      await b.api.create(alice, { kind: "feature", title });
      await sql(`UPDATE ${S}.cards SET created_at = now() - make_interval(mins => $1::int) WHERE title = $2`, [age, title]);
    }
    for (let minute = 0; minute < 40; minute++) {
      down = minute < 10;
      await sync(b);
      await advance(1);
    }
    expect(submitted.sort()).toEqual(["First", "Second", "Third"]);
    expect(await sql(`SELECT title FROM ${S}.cards WHERE tracker_ref IS NULL OR sync_error IS NOT NULL`, [])).toEqual([]);
  });

  it("refile() files a card stopped by an unknown outcome on the next sync", async () => {
    const { b, tracker } = await setup();
    const { card } = await b.api.create(alice, { kind: "feature", title: "Lost answer" });
    await pastEditWindow();
    tracker.submitError = (n) => (n === 1 ? new Error("exponential: HTTP 502") : undefined);
    await sync(b);
    await advance(60);
    expect(await sync(b)).toMatchObject({ filed: 0 });
    expect(tracker.submitCalls).toBe(1);

    await b.api.refile(card.id);
    expect(await filing(card.id)).toEqual({ sync_attempts: 0, sync_error: null, tracker_ref: null, backoff: false });
    expect(await sync(b)).toMatchObject({ filed: 1 });
    expect(tracker.submitted.map((c) => c.key)).toEqual([card.id]);

    await expect(b.api.refile(card.id)).rejects.toMatchObject({ code: "conflict" });
    await expect(b.api.refile("00000000-0000-4000-8000-00000000000f")).rejects.toMatchObject({ code: "not_found" });
    await expect(b.api.refile("nope")).rejects.toMatchObject({ code: "not_found" });
  });

  it("clears the backoff with refile()", async () => {
    const { b, tracker } = await setup();
    const { card } = await b.api.create(alice, { kind: "feature", title: "Fixed form" });
    await pastEditWindow();
    tracker.submitError = (n) => (n === 1 ? new TrackerRejectedError("exponential: Form not found") : undefined);
    await sync(b);
    await b.api.refile(card.id);
    expect(await sync(b)).toMatchObject({ filed: 1 });
  });
});

describe("editing while filing", () => {
  it("refuses edit and delete while the card is being sent, and shows it as not editable", async () => {
    const { b, tracker } = await setup();
    const { card } = await b.api.create(alice, { kind: "feature", title: "Racing" });
    await pastEditWindow();
    const seen: unknown[] = [];
    tracker.onSubmit = async () => {
      seen.push(await b.api.edit(alice, card.id, { title: "Changed" }).catch((e) => e));
      seen.push(await b.api.remove(alice, card.id).catch((e) => e));
      seen.push((await b.api.list(alice, { kind: "feature" })).cards[0]?.editable);
      // Sharing stays changeable (FB-0009).
      seen.push((await b.api.edit(alice, card.id, { shareable: false })).card.shareable);
    };
    expect(await sync(b)).toMatchObject({ filed: 1 });
    const conflict = { code: "conflict", message: "This card is being sent to the team" };
    expect(seen).toEqual([expect.objectContaining(conflict), expect.objectContaining(conflict), false, false]);
    expect((await sql(`SELECT title FROM ${S}.cards WHERE id = $1`, [card.id]))[0]).toEqual({ title: "Racing" });
    await expect(b.api.refile(card.id)).rejects.toMatchObject({ code: "conflict" });
  });

  it("lets the author edit again once a filing marker is stale (the run died)", async () => {
    const { b } = await setup();
    const { card } = await b.api.create(alice, { kind: "feature", title: "Stuck" });
    await sql(`UPDATE ${S}.cards SET filing_since = now() - interval '6 minutes'`, []);
    expect((await b.api.edit(alice, card.id, { title: "Unstuck" })).card).toMatchObject({ title: "Unstuck", editable: true });
  });

  it("queues a withdrawal when the card is deleted while being filed", async () => {
    const { b, tracker } = await setup();
    const { card } = await b.api.create(alice, { kind: "feature", title: "Forget me" });
    await pastEditWindow();
    tracker.onSubmit = async () => void (await b.api.forgetUser(alice.id));
    expect(await sync(b)).toMatchObject({ filed: 0 });
    expect(await sql(`SELECT id FROM ${S}.cards WHERE id = $1`, [card.id])).toEqual([]);
    // Queued in the file phase and withdrawn by the same run's withdraw phase.
    expect(tracker.withdrawn).toEqual(["ref-1"]);
  });
});

describe("reading back", () => {
  it("writes one card event per real stage change", async () => {
    const { b, tracker } = await setup();
    const { card, ref } = await filedCard(b);
    tracker.states.set(ref, { stage: "planned", published: false });
    expect(await sync(b)).toMatchObject({ changed: 1 });
    expect(await sync(b)).toMatchObject({ changed: 0 });
    tracker.states.set(ref, { stage: "unknown" as never, published: false });
    expect(await sync(b)).toMatchObject({ changed: 0 });
    expect(await events(card.id)).toEqual([{ from_stage: "received", to_stage: "planned" }]);
  });

  it("sets and clears publication", async () => {
    const { b, tracker } = await setup();
    const { card, ref } = await filedCard(b);
    const visible = async () => (await b.api.list(bob, { kind: "feature" })).cards.some((c) => c.id === card.id);
    tracker.states.set(ref, { stage: "received", published: true });
    await sync(b);
    expect(await visible()).toBe(true);
    tracker.states.set(ref, { stage: "received", published: false });
    await sync(b);
    expect(await visible()).toBe(false);
  });

  it("replaces the card text with the tracker's rewrite once published", async () => {
    const { b, tracker } = await setup();
    const { card, ref } = await filedCard(b, "my email is a@b.c, dark mode");
    tracker.states.set(ref, { stage: "reviewing", published: false, title: "Not yet" });
    await sync(b);
    expect((await b.api.list(alice, { kind: "feature" })).cards[0]?.title).toBe("my email is a@b.c, dark mode");
    tracker.states.set(ref, { stage: "reviewing", published: true, title: "Dark mode", body: "A dark theme" });
    await sync(b);
    expect((await b.api.list(bob, { kind: "feature" })).cards.find((c) => c.id === card.id)).toMatchObject({ title: "Dark mode", body: "A dark theme" });
    expect((await b.api.similar(bob, { kind: "feature", text: "dark theme" })).cards).toHaveLength(1);
  });

  it("never applies a read that started before a newer one was applied", async () => {
    const { b, tracker } = await setup();
    const { card, ref } = await filedCard(b);
    tracker.states.set(ref, { stage: "reviewing", published: false });
    // Run A reads "reviewing", then stalls past its lease; run B reads "planned" and finishes first.
    tracker.onStatuses = async () => {
      tracker.onStatuses = undefined;
      tracker.states.set(ref, { stage: "planned", published: true });
      await sql(`UPDATE ${S}.sync_state SET running_until = now() - interval '1 second'`, []);
      expect(await sync(b)).toMatchObject({ ran: true, changed: 1 });
    };
    expect(await sync(b)).toMatchObject({ read: 1, changed: 0 });
    expect((await b.api.list(alice, { kind: "feature" })).cards[0]).toMatchObject({ stage: "planned", published: true });
    expect(await events(card.id)).toEqual([{ from_stage: "received", to_stage: "planned" }]);
  });

  it("marks omitted refs as read so they rotate", async () => {
    const { b, tracker } = await setup();
    const { card } = await filedCard(b);
    expect(await sync(b)).toMatchObject({ read: 1, changed: 0 });
    expect((await sql(`SELECT status_read_at FROM ${S}.cards WHERE id = $1`, [card.id]))[0]?.status_read_at).not.toBeNull();
    expect(tracker.statusCalls.length).toBeGreaterThan(0);
  });

  it("reads at most 10 calls of 50 refs per run, least recently read first", async () => {
    const { b, tracker } = await setup();
    await sql(
      `INSERT INTO ${S}.cards (author_id, kind, title, tracker_ref, status_read_at)
       SELECT 'u', 'feature', 'Card ' || i, 'ref-x' || i, now() - make_interval(secs => i) FROM generate_series(1, 520) i`,
      [],
    );
    expect(await sync(b)).toMatchObject({ read: 500 });
    expect(tracker.statusCalls.map((c) => c.length)).toEqual(Array(10).fill(50));
    expect(tracker.statusCalls[0]![0]).toBe("ref-x520");
    tracker.statusCalls = [];
    expect(await sync(b)).toMatchObject({ read: 500 });
    expect(tracker.statusCalls[0]!.slice(0, 20).sort()).toEqual(Array.from({ length: 20 }, (_, i) => `ref-x${i + 1}`).sort());
  });

  it("reads cards done or closed for over 30 days at most once a day", async () => {
    const { b, tracker } = await setup();
    const { card, ref } = await filedCard(b);
    tracker.states.set(ref, { stage: "done", published: true });
    await sync(b);
    await sql(`UPDATE ${S}.cards SET stage_changed_at = now() - interval '31 days', status_read_at = NULL WHERE id = $1`, [card.id]);
    tracker.statusCalls = [];
    expect(await sync(b)).toMatchObject({ read: 1 });
    expect(await sync(b)).toMatchObject({ read: 0 });
    await sql(`UPDATE ${S}.cards SET status_read_at = now() - interval '25 hours' WHERE id = $1`, [card.id]);
    expect(await sync(b)).toMatchObject({ read: 1 });
    expect(tracker.statusCalls).toEqual([[ref], [ref]]);
  });

  it("records a statuses error without the ref, and still pushes weights", async () => {
    const { b, tracker, onError } = await setup();
    const { card, ref } = await filedCard(b);
    await publish(b, tracker, ref);
    await b.api.vote(bob, card.id, true);
    tracker.statusError = new Error(`bad ref ${ref}`);
    const result = await sync(b);
    expect(result).toMatchObject({ read: 0, weights: 1, error: "bad ref <ref>" });
    expect((await sql(`SELECT last_error FROM ${S}.sync_state`, []))[0]?.last_error).toBe("bad ref <ref>");
    expect(onError).toHaveBeenCalledWith(expect.any(Error), { where: "sync.read" });
    tracker.statusError = undefined;
    expect((await sync(b)).error).toBeUndefined();
    expect((await sql(`SELECT last_error FROM ${S}.sync_state`, []))[0]?.last_error).toBeNull();
  });
});

describe("tracker mode merging (FB-0014)", () => {
  const cardOf = async (b: Awaited<ReturnType<typeof board>>, id: string) =>
    (await b.api.list(op, { kind: "feature" })).cards.find((c) => c.id === id);

  it("shows a tracker duplicate link as merged with the canonical's stage, and a missing link unmerges", async () => {
    const { b, tracker } = await setup();
    const canonical = await filedCard(b, "Dark mode");
    const dup = await filedCard(b, "Night theme", bob);
    tracker.states.set(canonical.ref, { stage: "planned", published: true });
    tracker.states.set(dup.ref, { stage: "planned", published: false, duplicateOf: canonical.ref });
    // Published in the same run as the link: duplicate links apply last in a read batch, so one run links it.
    await sync(b);
    const merged = (await b.api.list(bob, { kind: "feature" })).cards.find((c) => c.id === dup.card.id);
    expect(merged).toMatchObject({ mergedInto: { id: canonical.card.id, title: "Dark mode", stage: "planned" }, stage: "planned", published: false });
    expect((await sql(`SELECT merged_by FROM ${S}.cards WHERE id = $1`, [dup.card.id]))[0]?.merged_by).toBe("tracker");
    expect((await b.api.list(alice, { kind: "feature" })).cards.find((c) => c.id === canonical.card.id)?.voters).toBe(1);
    tracker.states.set(dup.ref, { stage: "planned", published: false });
    expect(await sync(b)).toMatchObject({ changed: 1 });
    expect((await cardOf(b, dup.card.id))?.mergedInto).toBeNull();
    expect((await cardOf(b, canonical.card.id))?.voters).toBe(0);
  });

  it("never links a canonical in another space, of another kind or not published", async () => {
    const { b, tracker } = await setup();
    const other = await filedCard(b, "Dark mode", { id: "zed", space: "acme" });
    const hidden = await filedCard(b, "Unpublished one");
    const dup = await filedCard(b, "Night theme", bob);
    tracker.states.set(other.ref, { stage: "received", published: true });
    await sync(b);
    for (const target of [other.ref, hidden.ref]) {
      tracker.states.set(dup.ref, { stage: "planned", published: false, duplicateOf: target });
      await sync(b);
      expect((await cardOf(b, dup.card.id))?.mergedInto).toBeNull();
    }
    const { card: bug } = await b.api.create(alice, { kind: "bug", title: "A bug" });
    await pastEditWindow();
    await sync(b);
    const bugRef = await refOf(bug.id);
    tracker.states.set(bugRef, { stage: "received", published: true });
    tracker.states.set(dup.ref, { stage: "planned", published: false, duplicateOf: bugRef });
    await sync(b);
    await sync(b);
    expect((await cardOf(b, dup.card.id))?.mergedInto).toBeNull();
  });

  it("lets operators merge and unmerge; the next sync pushes the distinct count and 0 for the merged card", async () => {
    const { b, tracker } = await setup();
    const target = await filedCard(b, "Dark mode");
    const dup = await filedCard(b, "Night theme", bob);
    await publish(b, tracker, target.ref);
    await publish(b, tracker, dup.ref);
    await b.api.vote(carol, target.card.id, true);
    await b.api.vote(carol, dup.card.id, true);
    await sync(b);
    tracker.pushed.length = 0;

    expect((await b.api.merge(op, dup.card.id, target.card.id)).card.mergedInto?.id).toBe(target.card.id);
    await sync(b);
    const pushed = new Map(tracker.pushed.flat().map((x) => [x.ref, [x.voters, x.weight]]));
    expect(pushed).toEqual(new Map([[target.ref, [2, 2]], [dup.ref, [0, 0]]])); // carol once, bob as author

    tracker.pushed.length = 0;
    await b.api.unmerge(op, dup.card.id);
    await sync(b);
    const after = new Map(tracker.pushed.flat().map((x) => [x.ref, [x.voters, x.weight]]));
    expect(after).toEqual(new Map([[target.ref, [1, 1]], [dup.ref, [1, 1]]]));
  });

  it("keeps an operator's merge whatever the tracker links", async () => {
    const { b, tracker } = await setup();
    const one = await filedCard(b, "Dark mode");
    const two = await filedCard(b, "Dark theme");
    const dup = await filedCard(b, "Night theme", bob);
    await publish(b, tracker, one.ref);
    await publish(b, tracker, two.ref);
    await b.api.merge(op, dup.card.id, two.card.id);
    tracker.states.set(dup.ref, { stage: "received", published: false, duplicateOf: one.ref });
    await sync(b);
    expect((await cardOf(b, dup.card.id))?.mergedInto?.id).toBe(two.card.id);
    tracker.states.set(dup.ref, { stage: "received", published: false });
    await sync(b);
    expect((await cardOf(b, dup.card.id))?.mergedInto?.id).toBe(two.card.id);
  });

  it("keeps an operator's unmerge of a tracker merge: the next syncs do not merge it again", async () => {
    const { b, tracker } = await setup();
    const canonical = await filedCard(b, "Dark mode");
    const dup = await filedCard(b, "Night theme", bob);
    tracker.states.set(canonical.ref, { stage: "planned", published: true });
    tracker.states.set(dup.ref, { stage: "planned", published: false, duplicateOf: canonical.ref });
    await sync(b);
    await sync(b);
    expect((await cardOf(b, dup.card.id))?.mergedInto?.id).toBe(canonical.card.id);

    await b.api.unmerge(op, dup.card.id);
    await sync(b);
    await sync(b);
    expect((await cardOf(b, dup.card.id))?.mergedInto).toBeNull();
    expect((await cardOf(b, canonical.card.id))?.voters).toBe(0);
    const types = await sql(`SELECT type FROM ${S}.card_events WHERE card_id = $1 AND type <> 'stage' ORDER BY id`, [dup.card.id]);
    expect(types.map((r) => r.type)).toEqual(["merged", "unmerged"]);

    // An operator's merge undoes the override: the card is the team's to place again.
    await b.api.merge(op, dup.card.id, canonical.card.id);
    await b.api.unmerge(op, dup.card.id);
    await sync(b);
    expect((await cardOf(b, dup.card.id))?.mergedInto).toBeNull();
  });

  it("releases the merged cards when the tracker unpublishes the receiving card", async () => {
    const { b, tracker } = await setup();
    const target = await filedCard(b, "Dark mode");
    const dup = await filedCard(b, "Night theme", bob);
    await publish(b, tracker, target.ref);
    await b.api.merge(op, dup.card.id, target.card.id);
    tracker.states.set(target.ref, { stage: "received", published: false });
    await sync(b);
    expect((await cardOf(b, dup.card.id))?.mergedInto).toBeNull();
    const types = await sql(`SELECT type FROM ${S}.card_events WHERE card_id = $1 ORDER BY id`, [dup.card.id]);
    expect(types.map((r) => r.type)).toEqual(["merged", "unmerged"]);
  });
});

describe("tracker mode merging and visibility modes (FB-0009, FB-0014)", () => {
  const featureOf = async (b: Awaited<ReturnType<typeof board>>, user: typeof alice, id: string) =>
    (await b.api.list(user, { kind: "feature" })).cards.find((c) => c.id === id);

  it("never links to a card the merged card's people cannot see, and releases merges when a resolved card leaves done", async () => {
    const { b, tracker } = await setup({ visibility: { feature: "resolved" } });
    const canonical = await filedCard(b, "Dark mode");
    const dup = await filedCard(b, "Night theme", bob);
    tracker.states.set(canonical.ref, { stage: "planned", published: true });
    tracker.states.set(dup.ref, { stage: "received", published: false, duplicateOf: canonical.ref });
    await sync(b);
    await sync(b);
    // Published but not done: bob cannot see alice's card, so it is no link.
    expect(await featureOf(b, bob, canonical.card.id)).toBeUndefined();
    expect((await featureOf(b, bob, dup.card.id))?.mergedInto).toBeNull();

    tracker.states.set(canonical.ref, { stage: "done", published: true });
    await sync(b);
    await sync(b);
    expect((await featureOf(b, bob, dup.card.id))?.mergedInto).toMatchObject({ id: canonical.card.id, stage: "done" });

    // Back out of done in the tracker: hidden from bob again, so his card stands alone.
    tracker.states.set(canonical.ref, { stage: "in_progress", published: true });
    tracker.states.delete(dup.ref);
    await sync(b);
    expect((await featureOf(b, bob, dup.card.id))?.mergedInto).toBeNull();
    const types = await sql(`SELECT type FROM ${S}.card_events WHERE card_id = $1 ORDER BY id`, [dup.card.id]);
    expect(types.map((r) => r.type)).toEqual(["merged", "unmerged"]);
  });

  it("locks the card and the linked card in the one lock order before checking the link", async () => {
    const statements: string[] = [];
    const { b, tracker } = await setup({
      transaction: (fn: (q: Sql) => Promise<unknown>) =>
        transaction((q) => fn((text, params) => (statements.push(text), q(text, params)))),
    });
    const canonical = await filedCard(b, "Dark mode");
    const dup = await filedCard(b, "Night theme", bob);
    await publish(b, tracker, canonical.ref);
    tracker.states.set(dup.ref, { stage: "received", published: false, duplicateOf: canonical.ref });
    statements.length = 0;
    await sync(b);
    expect((await featureOf(b, op, dup.card.id))?.mergedInto?.id).toBe(canonical.card.id);
    const group = statements.findIndex((x) => x.includes("OR merged_into = ANY($1::uuid[])"));
    const check = statements.findIndex((x) => /FROM \S+\.cards WHERE id = ANY\(\$1::uuid\[\]\) AND space = \$2 ORDER BY id FOR UPDATE/.test(x));
    const firstLock = statements.findIndex((x) => /FOR UPDATE|UPDATE \S+\.cards\b/.test(x));
    expect(group).toBeGreaterThanOrEqual(0);
    expect(firstLock).toBe(group);
    expect(check).toBeGreaterThan(group);
  });

  it("pushes segments that count the receiving card's distinct people, like its voters", async () => {
    const { b, tracker } = await setup();
    const target = await filedCard(b, "Dark mode");
    const dup = await filedCard(b, "Night theme", bob);
    await publish(b, tracker, target.ref);
    await publish(b, tracker, dup.ref);
    await b.api.vote(carol, target.card.id, true);
    await b.api.vote(carol, dup.card.id, true); // carol on both: once
    await b.api.vote({ id: "dave" }, dup.card.id, true);
    await sql(`UPDATE ${S}.votes SET segment = CASE WHEN user_id = 'carol' THEN 'pro' ELSE 'free' END`, []);
    await b.api.merge(op, dup.card.id, target.card.id);
    tracker.pushed.length = 0;
    await sync(b);
    const snapshot = tracker.pushed.flat().find((x) => x.ref === target.ref);
    expect(snapshot).toMatchObject({ voters: 3, segments: { pro: 1, free: 1 } }); // carol, dave, bob (author, no segment)
    expect(tracker.pushed.flat().find((x) => x.ref === dup.ref)).toEqual(expect.not.objectContaining({ segments: expect.anything() }));
  });
});

describe("tracker mode team cards (FB-0014)", () => {
  it("files a team card with the team notice; it stays published with its own text, and its stage syncs", async () => {
    const { b, tracker } = await setup();
    const { card } = await b.api.create(op, { kind: "feature", title: "Export to CSV", body: "Download your data", asTeam: true });
    await pastEditWindow();
    await sync(b);
    expect(tracker.submitted).toEqual([expect.objectContaining({ key: card.id, byTeam: true, shareable: true })]);
    const ref = await refOf(card.id);
    tracker.states.set(ref, { stage: "planned", published: false, title: "Tracker title", body: "Tracker body" });
    await sync(b);
    expect((await b.api.list(bob, { kind: "feature" })).cards).toEqual([
      expect.objectContaining({ id: card.id, title: "Export to CSV", body: "Download your data", stage: "planned", published: true, author: "team" }),
    ]);
  });

  it("deletes a team card without merges and withdraws it from the tracker", async () => {
    const { b, tracker } = await setup();
    const { card } = await b.api.create(op, { kind: "feature", title: "Team card", asTeam: true });
    await pastEditWindow();
    await sync(b);
    const ref = await refOf(card.id);
    const user = await filedCard(b, "User card", bob);
    await b.api.merge(op, user.card.id, card.id);
    await expect(b.api.remove(op, card.id)).rejects.toMatchObject({ code: "conflict" });
    await b.api.unmerge(op, user.card.id);
    await b.api.remove(op, card.id);
    await vi.waitFor(() => expect(tracker.withdrawn).toEqual([ref]));
    expect(await sql(`SELECT count(*)::int AS n FROM ${S}.cards WHERE id = $1`, [card.id])).toEqual([{ n: 0 }]);
  });
});

describe("weight snapshots", () => {
  it("pushes absolute snapshots only after a change", async () => {
    const { b, tracker } = await setup();
    const { card, ref } = await filedCard(b);
    await publish(b, tracker, ref);
    expect(tracker.pushed).toEqual([]);
    await b.api.vote(bob, card.id, true);
    await b.api.vote({ id: "carol" }, card.id, true);
    expect(await sync(b)).toMatchObject({ weights: 1 });
    expect(tracker.pushed).toEqual([[{ ref, source: "nuro", voters: 2, weight: 2, updatedAt: expect.any(String) }]]);
    expect(await sync(b)).toMatchObject({ weights: 0 });
    expect(tracker.pushed).toHaveLength(1);
  });

  it("pushes again when a vote lands during the push", async () => {
    const { b, tracker } = await setup();
    const { card, ref } = await filedCard(b);
    await publish(b, tracker, ref);
    await b.api.vote(bob, card.id, true);
    tracker.onPush = async () => {
      tracker.onPush = undefined;
      await b.api.vote({ id: "carol" }, card.id, true);
    };
    await sync(b);
    expect(await sync(b)).toMatchObject({ weights: 1 });
    expect(tracker.pushed.map((p) => p[0]!.voters)).toEqual([1, 2]);
  });

  it("keeps snapshots unpushed when the push fails, and stops on busy", async () => {
    const { b, tracker } = await setup();
    const { card, ref } = await filedCard(b);
    await publish(b, tracker, ref);
    await b.api.vote(bob, card.id, true);
    tracker.pushError = new TrackerBusyError();
    expect(await sync(b)).toMatchObject({ weights: 0, throttled: true });
    tracker.pushError = new Error("exponential: weight push failed: Not found");
    expect(await sync(b)).toMatchObject({ weights: 0, error: "exponential: weight push failed: Not found" });
    tracker.pushError = undefined;
    expect(await sync(b)).toMatchObject({ weights: 1 });
  });

  it("pushes a lower snapshot after forgetUser", async () => {
    const { b, tracker } = await setup();
    const { card, ref } = await filedCard(b, "Dark mode", bob);
    await publish(b, tracker, ref);
    await b.api.vote(alice, card.id, true);
    await b.api.vote({ id: "carol" }, card.id, true);
    await sync(b);
    await b.api.forgetUser("alice");
    await sync(b);
    expect(tracker.pushed.map((p) => p[0]!.voters)).toEqual([2, 1]);
  });

  it("pushes a vote whose transaction began before a push of a later change", async () => {
    // Inside the next transaction, before the vote: a later change is pushed meanwhile.
    let pushMeanwhile = false;
    const held: Transaction = (fn) =>
      transaction(async (q) => {
        if (pushMeanwhile) {
          pushMeanwhile = false;
          await q(`SELECT pg_sleep(0.02)`, []);
          await q(`UPDATE ${S}.cards SET weight_pushed_at = clock_timestamp() WHERE weight_pushed_at IS NOT NULL`, []);
        }
        return fn(q);
      });
    const { b, tracker } = await setup({ transaction: held });
    const { card, ref } = await filedCard(b);
    await publish(b, tracker, ref);
    await b.api.vote(bob, card.id, true);
    expect(await sync(b)).toMatchObject({ weights: 1 });
    pushMeanwhile = true;
    await b.api.vote(carol, card.id, true);
    expect(await sync(b)).toMatchObject({ weights: 1 });
    expect(tracker.pushed.map((p) => p[0]!.voters)).toEqual([1, 2]);
  });

  it.skipIf(!usingPostgres)("pushes the later commit of two overlapping votes on the next run (real Postgres)", async () => {
    let gate: { begun: () => void; release: Promise<void> } | undefined;
    const held: Transaction = (fn) =>
      transaction(async (q) => {
        const g = gate;
        gate = undefined;
        if (g) {
          await q(`SELECT now()`, []);
          g.begun();
          await g.release;
        }
        return fn(q);
      });
    const { b, tracker } = await setup({ transaction: held });
    const { card, ref } = await filedCard(b);
    await publish(b, tracker, ref);
    let begun!: () => void;
    let release!: () => void;
    const started = new Promise<void>((r) => (begun = r));
    gate = { begun, release: new Promise<void>((r) => (release = r)) };
    // Bob's vote transaction begins first and waits; Carol's commits and is pushed meanwhile.
    const late = b.api.vote(bob, card.id, true);
    await started;
    await b.api.vote(carol, card.id, true);
    expect(await sync(b)).toMatchObject({ weights: 1 });
    release();
    await late;
    expect(await sync(b)).toMatchObject({ weights: 1 });
    expect(tracker.pushed.map((p) => p[0]!.voters)).toEqual([1, 2]);
  });

  it("pushes nothing for a tracker without weight capability", async () => {
    const tracker = new FakeTracker();
    tracker.weightCapability = "none";
    const b = await board({ tracker });
    const { card, ref } = await filedCard(b);
    await publish(b, tracker, ref);
    await b.api.vote(bob, card.id, true);
    expect(await sync(b)).toMatchObject({ weights: 0 });
    expect(tracker.pushed).toEqual([]);
  });
});

describe("withdrawals", () => {
  it("retries a failed withdrawal of a forgotten user's filed card", async () => {
    const waitUntil = vi.fn();
    const { b, tracker, onError } = await setup({ waitUntil });
    const { ref } = await filedCard(b);
    tracker.withdrawError = new Error(`gone ${ref}`);
    await b.api.forgetUser("alice");
    await Promise.all(waitUntil.mock.calls.map((c) => c[0]));
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "gone <ref>" }), { where: "withdraw" });
    expect(await sql(`SELECT attempts, last_error FROM ${S}.withdrawals`, [])).toEqual([{ attempts: 1, last_error: "gone <ref>" }]);

    tracker.withdrawError = undefined;
    await sync(b);
    expect(tracker.withdrawn).toEqual([]); // retried at most once an hour
    await sql(`UPDATE ${S}.withdrawals SET attempted_at = now() - interval '2 hours'`, []);
    await sync(b);
    expect(tracker.withdrawn).toEqual([ref]);
    expect(await sql(`SELECT 1 FROM ${S}.withdrawals`, [])).toEqual([]);
  });
});

describe("refs stay on the server", () => {
  it("never appear in api results, HTTP responses or exports", async () => {
    const secret = "s".repeat(20);
    const { b, tracker } = await setup({ syncSecret: secret });
    const { card, ref } = await filedCard(b);
    tracker.states.set(ref, { stage: "planned", published: true });
    await sync(b);
    await b.api.vote(bob, card.id, true);
    await sql(`UPDATE ${S}.sync_state SET last_synced_at = now() - interval '2 minutes'`, []);
    const res = await request(b, "POST", "/sync", { headers: { authorization: `Bearer ${secret}` } });
    expect(tracker.pushed).toHaveLength(1);
    const outputs = [
      await res.text(),
      await (await request(b, "GET", "/cards?kind=feature", { user: op })).text(),
      JSON.stringify(await b.api.list(alice, { kind: "feature" })),
      JSON.stringify(await b.api.list(op, { kind: "feature" })),
      JSON.stringify(await b.api.exportUser("alice")),
      JSON.stringify(await b.api.vote({ id: "carol" }, card.id, true)),
    ];
    for (const out of outputs) expect(out).not.toContain(ref);
  });
});

describe("triggers", () => {
  it("POST /sync with the right secret runs a tracker sync", async () => {
    const secret = "s".repeat(20);
    const { b } = await setup({ syncSecret: secret });
    await b.api.create(alice, { kind: "feature", title: "Dark mode" });
    await pastEditWindow();
    expect((await request(b, "POST", "/sync", { headers: { authorization: `Bearer ${secret}x` } })).status).toBe(401);
    expect((await request(b, "POST", "/sync", { headers: { authorization: `Basic ${secret}` } })).status).toBe(401);
    expect((await request(b, "POST", `/sync?secret=${secret}`)).status).toBe(401);
    const ok = await request(b, "POST", "/sync", { headers: { authorization: `Bearer ${secret}` } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ran: true, filed: 1 });
  });

  it("starts a stale sync after a list through waitUntil, once a minute, without delaying the read", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const waitUntil = vi.fn();
    const { b, tracker } = await setup({ waitUntil });
    await b.api.create(alice, { kind: "feature", title: "Dark mode" });
    await pastEditWindow();
    const submit = tracker.submit.bind(tracker);
    tracker.submit = async (card) => {
      await gate;
      return submit(card);
    };

    await b.api.list(alice, { kind: "feature" });
    expect(waitUntil).toHaveBeenCalledTimes(1);
    expect(tracker.submitted).toEqual([]);
    await b.api.list(alice, { kind: "feature" });
    expect(waitUntil).toHaveBeenCalledTimes(1);
    release();
    await waitUntil.mock.calls[0]![0];
    expect(tracker.submitted).toHaveLength(1);
  });

  it("does not start a sync when the last one is recent", async () => {
    const waitUntil = vi.fn();
    const { b, tracker } = await setup({ waitUntil });
    await b.api.sync();
    const spy = vi.spyOn(tracker, "statuses");
    await b.api.list(alice, { kind: "feature" });
    await waitUntil.mock.calls[0]![0];
    expect(spy).not.toHaveBeenCalled();
    expect((await sql(`SELECT last_synced_at > now() - interval '1 minute' AS recent FROM ${S}.sync_state`, []))[0]?.recent).toBe(true);
  });

  it("sends lazy sync errors to onError, never to the reader", async () => {
    const waitUntil = vi.fn();
    const { b, onError } = await setup({ waitUntil });
    await sql(`DROP TABLE ${S}.sync_state`, []);
    await expect(b.api.list(alice, { kind: "feature" })).resolves.toBeDefined();
    await Promise.all(waitUntil.mock.calls.map((c) => c[0]));
    expect(onError).toHaveBeenCalledWith(expect.any(Error), { where: "sync" });
  });
});

describe("imported cards", () => {
  const old = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ authorId: "alice", kind: "feature" as const, title: `Old card ${i}`, createdAt: `2023-01-0${(i % 9) + 1}T00:00:00Z` }));

  it("are not filed by default; refile() files one of them", async () => {
    const { b, tracker } = await setup();
    const { ids } = await b.api.importCards(old(10));
    for (let i = 0; i < 3; i++) expect(await sync(b)).toMatchObject({ filed: 0 });
    expect(tracker.submitCalls).toBe(0);

    await b.api.refile(ids[3]!);
    expect(await sync(b)).toMatchObject({ filed: 1 });
    expect(tracker.submitted.map((c) => c.key)).toEqual([ids[3]]);
    expect(await sync(b)).toMatchObject({ filed: 0 });
  });

  it("are filed as created cards with { file: true }", async () => {
    const { b, tracker } = await setup();
    const { ids } = await b.api.importCards(old(6), { file: true });
    expect(await sync(b)).toMatchObject({ filed: 4 });
    expect(await sync(b)).toMatchObject({ filed: 2 });
    expect(tracker.submitted.map((c) => c.key).sort()).toEqual([...ids].sort());
  });

  it("stay out of the unfiled index until refiled", async () => {
    const { b } = await setup();
    const { ids } = await b.api.importCards(old(3));
    await b.api.refile(ids[0]!);
    const [index] = await sql(`SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname = 'cards_unfiled_idx'`, [S]);
    expect(index?.indexdef).toContain("'infinity'");
    // The file-phase candidate filter can use the index (seq scan off so the planner shows it).
    const plan = await transaction(async (q) => {
      await q(`SET LOCAL enable_seqscan = off`, []);
      return q(
        `EXPLAIN SELECT id FROM ${S}.cards
         WHERE tracker_ref IS NULL AND (next_file_at IS NULL OR next_file_at <= now())
           AND next_file_at IS DISTINCT FROM 'infinity'
         ORDER BY created_at, id LIMIT 4`,
        [],
      );
    });
    expect(JSON.stringify(plan)).toContain("cards_unfiled_idx");
  });
});
