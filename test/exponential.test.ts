import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { describe, expect, it } from "vitest";

import { formatCardForTracker, TrackerBusyError, TrackerRejectedError, USER_INPUT_NOTICE, type OutgoingCard } from "../src/index.js";
import { exponential, stageOf } from "../src/trackers/exponential.js";

function fakeFetch(respond: (url: string, body: any) => { status?: number; json: unknown }) {
  const calls: { url: string; body: any; signal: AbortSignal | null | undefined }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url, body, signal: init.signal });
    const { status = 200, json } = respond(url, body);
    return new Response(JSON.stringify(json), { status });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const card: OutgoingCard = { key: "card-1", kind: "feature", title: "Dark mode", body: "Please", context: null, locale: null, fillMs: 1000, shareable: false };
const fields = { title: "title", body: "details" };
const make = (fn: typeof fetch, extra: Partial<Parameters<typeof exponential>[0]> = {}) =>
  exponential({ baseUrl: "https://exp.test/", formSlug: "board", fields, fetch: fn, ...extra });

/** A row in the shape readInsightStatuses returns (exponential-im/exponential b70a6fc8). */
const row = (ref: string, extra: Record<string, unknown> = {}) => ({
  ref, status: "TRIAGED", published: false, parked: false, duplicate: false, featureStatuses: [], ...extra,
});

describe("formatCardForTracker", () => {
  it("starts with the user-input notice and ends with kind, locale and one line per context field", () => {
    const { title, body } = formatCardForTracker(
      { kind: "bug", title: "Crash", body: "It broke\n\nTwice", locale: "de-AT", context: { url: "/a\n/b", appVersion: "1.2" }, shareable: true },
      { maxLength: 5000 },
    );
    expect(title).toBe("Crash");
    expect(body).toBe(
      `${USER_INPUT_NOTICE}\n\nIt broke\n\nTwice\n\n---\nKind: Bug report\nVisibility: shared on the public board\nLocale: de-AT\nurl: /a /b\nappVersion: 1.2`,
    );
  });

  it("caps context values at 300 characters", () => {
    const { body } = formatCardForTracker({ ...card, context: { url: "x".repeat(400) } }, { maxLength: 5000 });
    expect(body).toContain(`url: ${"x".repeat(299)}…\n`.trimEnd());
    expect(body.split("\n").at(-1)!.length).toBe("url: ".length + 300);
  });

  it("fits a long body and context into the limit, cutting context first, never the notice or kind", () => {
    const context = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`key${i}`, "v".repeat(300)]));
    const big = { ...card, body: "b".repeat(4000), context };
    const { body } = formatCardForTracker(big, { maxLength: 5000 });
    expect(body.length).toBe(5000);
    expect(body.startsWith(USER_INPUT_NOTICE)).toBe(true);
    expect(body).toContain("b".repeat(4000));
    expect(body).toContain("Kind: Feature request");
    expect(body).toContain("key0: ");

    const tight = formatCardForTracker(big, { maxLength: 1000 });
    expect(tight.body.length).toBe(1000);
    expect(tight.body).not.toContain("key0");
    expect(tight.body).toMatch(/b…\n\n---\nKind: Feature request\nVisibility: team only \(author did not share\)$/);
  });
});

describe("exponential tracker", () => {
  it("submits title and the marked body to the form intake and returns the insight ref", async () => {
    const { fn, calls } = fakeFetch(() => ({ json: { ok: true, insightRef: "ins1.sig" } }));
    const tracker = make(fn);

    expect(tracker.weightCapability).toBe("native");
    expect(await tracker.submit({ ...card, locale: "en", context: { url: "/x" } })).toEqual({ ref: "ins1.sig" });
    expect(calls[0]!.url).toBe("https://exp.test/api/forms/board/submit");
    expect(calls[0]!.body).toEqual({
      data: { title: "Dark mode", details: `${USER_INPUT_NOTICE}\n\nPlease\n\n---\nKind: Feature request\nVisibility: team only (author did not share)\nLocale: en\nurl: /x` },
      honeypot: "",
      elapsedMs: 3000,
    });
    expect(calls[0]!.signal).toBeInstanceOf(AbortSignal);
  });

  it("keeps the body within 5000 characters for a 4000-character card with long context", async () => {
    const { fn, calls } = fakeFetch(() => ({ json: { ok: true, insightRef: "r" } }));
    const context = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, "c".repeat(500)]));
    await make(fn).submit({ ...card, body: "b".repeat(4000), context, locale: "en" });
    const body: string = calls[0]!.body.data.details;
    expect(body.length).toBeLessThanOrEqual(5000);
    expect(body.startsWith(USER_INPUT_NOTICE)).toBe(true);
    expect(body).toContain("Kind: Feature request\nVisibility: team only (author did not share)\nLocale: en");
  });

  it("always prefixes bug titles, and fills the category field when the form maps one", async () => {
    const { fn, calls } = fakeFetch(() => ({ json: { ok: true, insightRef: "r" } }));
    const bug = { ...card, kind: "bug" as const };
    await make(fn).submit(bug);
    await make(fn, { fields: { ...fields, kind: "category" } }).submit(bug);
    expect(calls[0]!.body.data.title).toBe("[Bug] Dark mode");
    expect(calls[1]!.body.data).toMatchObject({ title: "[Bug] Dark mode", category: "bug" });
  });

  it("fails clearly when the form has not opted in to status", async () => {
    const { fn } = fakeFetch(() => ({ json: { ok: true, confirmationMessage: null } }));
    await expect(make(fn).submit(card)).rejects.toThrow(/insightRef.*exposeStatus/);
  });

  it("names the server's error, never the ref", async () => {
    const { fn } = fakeFetch(() => ({ status: 422, json: { ok: false, error: "Field too long" } }));
    await expect(make(fn).submit(card)).rejects.toThrow("exponential: Field too long");
    const { fn: down } = fakeFetch(() => ({ status: 502, json: null }));
    await expect(make(down).statuses(["secret.ref"])).rejects.toThrow(/^exponential: HTTP 502$/);
  });

  it("tells a refusal (4xx, ok: false, unreachable) from an unknown outcome (5xx, unreadable, no insightRef, timeout)", async () => {
    const rejected = async (status: number, json: unknown) =>
      make(fakeFetch(() => ({ status, json })).fn).submit(card).catch((e: Error) => e);
    for (const [status, json] of [[400, { ok: false, error: "Invalid" }], [404, { ok: false, error: "Form not found" }], [422, null], [200, { ok: false, error: "Closed" }]] as const) {
      expect(await rejected(status, json), `${status}`).toBeInstanceOf(TrackerRejectedError);
    }
    for (const [status, json] of [[500, { ok: false }], [502, null], [408, null], [200, null], [200, { ok: true }]] as const) {
      const error = await rejected(status, json);
      expect(error, `${status}`).toBeInstanceOf(Error);
      expect(error, `${status}`).not.toBeInstanceOf(TrackerRejectedError);
    }
    const unreadable = (async () => new Response("<html>proxy</html>", { status: 200 })) as unknown as typeof fetch;
    expect(await make(unreadable).submit(card).catch((e: Error) => e)).not.toBeInstanceOf(TrackerRejectedError);

    const refused = Object.assign(new TypeError("fetch failed"), {
      cause: new AggregateError([Object.assign(new Error("a"), { code: "ECONNREFUSED" }), Object.assign(new Error("b"), { code: "ECONNREFUSED" })]),
    });
    const down = (async () => { throw refused; }) as unknown as typeof fetch;
    const unreachable = await make(down).submit(card).catch((e: Error) => e);
    expect(unreachable).toBeInstanceOf(TrackerRejectedError);
    expect(String(unreachable)).toBe("TrackerRejectedError: exponential: tracker unreachable (connection failed)");
    // A host that drops packets: undici's connect timeout, or every address of a multi-address connect timing out.
    const connectTimeout = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
    });
    const dropped = await make((async () => { throw connectTimeout; }) as unknown as typeof fetch).submit(card).catch((e: Error) => e);
    expect(String(dropped)).toBe("TrackerRejectedError: exponential: tracker unreachable (UND_ERR_CONNECT_TIMEOUT)");
    const legTimeouts = Object.assign(new TypeError("fetch failed"), {
      cause: new AggregateError([
        Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT", syscall: "connect" }),
        Object.assign(new Error("connect ENETUNREACH"), { code: "ENETUNREACH", syscall: "connect" }),
      ]),
    });
    expect(await make((async () => { throw legTimeouts; }) as unknown as typeof fetch).submit(card).catch((e: Error) => e)).toBeInstanceOf(TrackerRejectedError);
    // ETIMEDOUT on a read (not the connect) may come after the request was sent.
    const readTimeout = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("read ETIMEDOUT"), { code: "ETIMEDOUT", syscall: "read" }) });
    expect(await make((async () => { throw readTimeout; }) as unknown as typeof fetch).submit(card).catch((e: Error) => e)).not.toBeInstanceOf(TrackerRejectedError);
    const reset = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) });
    const lost = (async () => { throw reset; }) as unknown as typeof fetch;
    expect(await make(lost).submit(card).catch((e: Error) => e)).not.toBeInstanceOf(TrackerRejectedError);
    const timeout = (async () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); }) as unknown as typeof fetch;
    expect(await make(timeout).submit(card).catch((e: Error) => e)).not.toBeInstanceOf(TrackerRejectedError);
  });

  it.each([
    ["submit", (t: ReturnType<typeof make>) => t.submit(card)],
    ["statuses", (t: ReturnType<typeof make>) => t.statuses(["a"])],
    ["pushWeights", (t: ReturnType<typeof make>) => t.pushWeights!([{ ref: "a", source: "s", voters: 1, weight: 1, updatedAt: "2026-12-01T00:00:00.000Z" }])],
    ["withdraw", (t: ReturnType<typeof make>) => t.withdraw!("a")],
  ])("turns HTTP 429 into TrackerBusyError on %s", async (_name, call) => {
    const { fn } = fakeFetch(() => ({ status: 429, json: { ok: false } }));
    await expect(call(make(fn))).rejects.toBeInstanceOf(TrackerBusyError);
  });

  it("reads statuses in calls of 50, keeps only asked refs with known statuses, and maps them", async () => {
    const { fn, calls } = fakeFetch((_url, body) => ({
      json: {
        ok: true,
        insights: [
          ...body.refs.map((ref: string) =>
            ref === "r119" ? { ref } : row(ref, { status: "LINKED", published: true, featureStatuses: ["IN_PROGRESS"] }),
          ),
          row("not-asked"),
          { ref: "garbage" },
        ],
      },
    }));
    const refs = Array.from({ length: 120 }, (_, i) => `r${i}`);
    const states = await make(fn).statuses(refs);

    expect(calls.map((c) => [c.url, c.body.refs.length])).toEqual([
      ["https://exp.test/api/forms/board/insights/status", 50],
      ["https://exp.test/api/forms/board/insights/status", 50],
      ["https://exp.test/api/forms/board/insights/status", 20],
    ]);
    expect(states.size).toBe(119);
    expect(states.get("r0")).toEqual({ stage: "in_progress", published: true });
    expect(states.has("not-asked")).toBe(false);
    expect(states.has("garbage")).toBe(false);
    expect(states.has("r119")).toBe(false);
  });

  it("shows a duplicate merged: canonical's stage, own publication only (unpublished without selfPublished), linked only for a duplicate with a canonical ref", async () => {
    const insights = [
      row("old-dup", { published: true, duplicate: true, featureStatuses: ["IDEA"] }),
      row("new-dup", { published: true, duplicate: true, selfPublished: false, canonicalRef: "canon.sig" }),
      row("empty-ref", { duplicate: true, canonicalRef: "" }),
      row("not-dup", { published: true, selfPublished: true, canonicalRef: "stale.sig" }),
      row("own-dup", { published: false, duplicate: true, selfPublished: true, title: "Own text" }),
      row("plain", { published: true, selfPublished: true, title: "Rewritten", body: "Clean" }),
      row("unpublished", { title: "Draft" }),
    ];
    const { fn } = fakeFetch(() => ({ json: { ok: true, insights } }));
    const states = await make(fn).statuses(insights.map((i) => i.ref));
    expect(Object.fromEntries(states)).toEqual({
      "old-dup": { stage: "planned", published: false },
      "new-dup": { stage: "reviewing", published: false, duplicateOf: "canon.sig" },
      "empty-ref": { stage: "reviewing", published: false },
      "not-dup": { stage: "reviewing", published: true },
      "own-dup": { stage: "reviewing", published: true, title: "Own text" },
      plain: { stage: "reviewing", published: true, title: "Rewritten", body: "Clean" },
      unpublished: { stage: "reviewing", published: false },
    });
  });

  it("sends vote counts (voters, not weight) to /insights/update in calls of at most 50 items", async () => {
    let status = 200;
    const { fn, calls } = fakeFetch((_url, body) => ({
      status,
      json: status === 200 ? { ok: true, updated: body.votes.length, withdrawn: 0 } : { ok: false, error: "Form not found" },
    }));
    const snapshots = Array.from({ length: 60 }, (_, i) => ({ ref: `r${i}`, source: "nuro", voters: i, weight: i * 2, updatedAt: "2026-12-01T00:00:00.000Z" }));
    await make(fn).pushWeights!(snapshots);
    expect(calls.map((c) => [c.url, c.body.votes.length, Object.keys(c.body)])).toEqual([
      ["https://exp.test/api/forms/board/insights/update", 50, ["votes"]],
      ["https://exp.test/api/forms/board/insights/update", 10, ["votes"]],
    ]);
    expect(calls[0]!.body.votes[3]).toEqual({ ref: "r3", count: 3 });
    status = 404;
    await expect(make(fn).pushWeights!(snapshots)).rejects.toThrow("exponential: vote update failed: Form not found");
  });

  it("withdraws through /insights/update and counts a published insight that stays as done", async () => {
    let status = 200;
    const { fn, calls } = fakeFetch(() => ({ status, json: status === 200 ? { ok: true, updated: 0, withdrawn: 0 } : { ok: false, error: "Not found" } }));
    await expect(make(fn).withdraw!("sig.ref")).resolves.toBeUndefined();
    expect(calls[0]).toMatchObject({ url: "https://exp.test/api/forms/board/insights/update", body: { withdraw: ["sig.ref"] } });
    status = 404;
    await expect(make(fn).withdraw!("sig.ref")).rejects.toThrow(/^exponential: withdraw failed: Not found$/);
  });

  it.each([
    [{ status: "INBOX", featureStatuses: [] }, "received"],
    [{ status: "TRIAGED", featureStatuses: [] }, "reviewing"],
    [{ status: "LINKED", featureStatuses: [] }, "planned"],
    [{ status: "TRIAGED", featureStatuses: ["IDEA"] }, "planned"],
    [{ status: "TRIAGED", featureStatuses: ["DEFINED", "IN_PROGRESS"] }, "in_progress"],
    [{ status: "TRIAGED", featureStatuses: ["SHIPPED", "IDEA"] }, "done"],
    [{ status: "DISMISSED", featureStatuses: ["SHIPPED"] }, "closed"],
    [{ status: "TRIAGED", parked: true, featureStatuses: ["IDEA"] }, "reviewing"],
    [{ status: "INBOX", parked: true, featureStatuses: [] }, "reviewing"],
    [{ status: "TRIAGED", parked: true, featureStatuses: ["IN_PROGRESS"] }, "in_progress"],
    [{ status: "TRIAGED", featureStatuses: ["ARCHIVED"] }, "reviewing"],
    [{ status: "INBOX", featureStatuses: ["DEPRECATED", "SHIPPED"] }, "done"],
    [{ status: "TRIAGED", featureStatuses: ["SHIPPED", "ARCHIVED"] }, "done"],
    [{ status: "INBOX", featureStatuses: ["DEPRECATED"] }, "received"],
  ])("maps %o to %s", (insight, stage) => {
    expect(stageOf({ parked: false, ...insight })).toBe(stage);
  });

  it("returns a published insight's text as card text: no notice, no trailer, no [Bug] prefix", async () => {
    const bug: OutgoingCard = { ...card, kind: "bug", title: "Crash on save", body: "It crashes.", context: { page: "/editor", appVersion: "2.1" }, locale: "en" };
    const { fn, calls } = fakeFetch((url, body) =>
      url.endsWith("/submit")
        ? { json: { ok: true, insightRef: "sig" } }
        : { json: { ok: true, insights: [row(body.refs[0], { published: true, selfPublished: true, title: filed.title, body: filed.details })] } },
    );
    const tracker = make(fn);
    await tracker.submit(bug);
    const filed = calls[0]!.body.data;
    expect(filed.title).toBe("[Bug] Crash on save");
    expect(filed.details).toContain("page: /editor");
    expect(await tracker.statuses(["sig"])).toEqual(
      new Map([["sig", { stage: "reviewing", published: true, title: "Crash on save", body: "It crashes." }]]),
    );
  });

  it("keeps a team rewrite without trailer as it is", async () => {
    const { fn } = fakeFetch(() => ({
      json: { ok: true, insights: [row("sig", { published: true, title: "[Bug]Not a prefix", body: "Saving a large file crashes the editor.\n\n---\nNot a trailer" })] },
    }));
    expect((await make(fn).statuses(["sig"])).get("sig")).toEqual({
      stage: "reviewing",
      published: true,
      title: "[Bug]Not a prefix",
      body: "Saving a large file crashes the editor.\n\n---\nNot a trailer",
    });
  });

  it.each(["http://example.com", "ftp://exp.test", "not a url", "http://localhost.example.com"])("rejects the base URL %s at startup", (baseUrl) => {
    expect(() => make(fakeFetch(() => ({ json: {} })).fn, { baseUrl })).toThrow(/^exponential: baseUrl must be an https URL/);
  });

  it.each(["http://localhost:3000", "http://127.0.0.1:8080/", "https://exp.test"])("accepts the base URL %s", (baseUrl) => {
    expect(() => make(fakeFetch(() => ({ json: {} })).fn, { baseUrl })).not.toThrow();
  });

  it("does not follow a redirect: a 307 answer to a status call is an error, and nothing is resent", async () => {
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(req.url ?? "");
      if (req.url?.startsWith("/api/")) {
        res.writeHead(307, { location: "/elsewhere" }).end();
      } else {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, insights: [] }));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const tracker = exponential({ baseUrl: `http://127.0.0.1:${port}`, formSlug: "board", fields });
      await expect(tracker.statuses(["sig"])).rejects.toThrow();
      expect(hits).toEqual(["/api/forms/board/insights/status"]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("omits rows with an unknown status, so the card keeps its stage", async () => {
    const { fn } = fakeFetch(() => ({ json: { ok: true, insights: [row("a", { status: "NEW_THING" })] } }));
    expect((await make(fn).statuses(["a"])).size).toBe(0);
  });
});
