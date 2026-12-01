import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

import { fromJson, fromRss, fromTracker, type ChangelogEntry, type ChangelogSource } from "../src/index.js";
import nuro from "./fixtures/nuro-changelog.json";
import { alice, make, request } from "./helpers.js";

const week26 = {
  id: "2025-06-27",
  title: "Week 26 Updates: Change log and Spain",
  date: "2025-06-27",
  sections: [
    {
      kind: "features",
      items: [
        "Ciao Italia: Added Idealista Italy",
        "Hola España: Added Idealista Spain",
        "Hola España: Added Fotocasa Spain Support",
        "Hello World: New change log page that will regularly show progress",
      ],
    },
    {
      kind: "improvements",
      items: ["Address field in the Listing Details modal is clickable and opens Google Maps with the the provided address"],
    },
    { kind: "fixes", items: ["added missing translations in 'manual add' form"] },
  ],
};

describe("changelog on the board", () => {
  it("renders nuro's public entries unchanged", async () => {
    const b = make({ changelog: fromJson(nuro) });
    const result = await b.api.changelog();
    expect(result.entries).toEqual([week26]);
    expect(result.stale).toBe(false);
    expect(Date.parse(result.fetchedAt!)).not.toBeNaN();
  });

  it("serves GET /changelog to signed-in users only, with a short private cache", async () => {
    const b = make({ changelog: fromJson(nuro) });
    const res = await request(b, "GET", "/changelog", { user: alice });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, max-age=60");
    expect(await res.json()).toMatchObject({ entries: [week26], stale: false, fetchedAt: expect.any(String) });
    expect((await request(b, "GET", "/changelog")).status).toBe(401);
    expect((await request(b, "POST", "/changelog", { user: alice, body: {} })).status).toBe(405);
  });

  it("without a source: 404 on the route, an empty api result and no changelog tab", async () => {
    const b = make();
    const res = await request(b, "GET", "/changelog", { user: alice });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "not_found" } });
    expect(await b.api.changelog()).toEqual({ entries: [], fetchedAt: null, stale: false });
    await b.api.migrate();
    expect((await b.api.list(alice, { kind: "feature" })).info.tabs).toEqual(["feature", "bug"]);
    const withSource = make({ changelog: fromJson(nuro) });
    expect((await withSource.api.list(alice, { kind: "feature" })).info.tabs).toEqual(["feature", "bug", "changelog"]);
  });

  it("rejects a changelog value that is not a source", () => {
    for (const bad of [{}, { read: () => [] }, { ttl: 1 }, { read: () => [], ttl: Number.NaN }, "feed.xml"]) {
      expect(() => make({ changelog: bad as never })).toThrow(/`changelog` must be a changelog source/);
    }
  });
});

const entry = (title: string, date = "2026-01-01"): ChangelogEntry => ({ id: title, title, date, sections: [] });

/** A source that counts reads and answers with whatever `next` says. */
function counting(ttl: number, first: () => Promise<ChangelogEntry[]> = async () => [entry("one")]) {
  const source = {
    name: "fake",
    ttl,
    reads: 0,
    next: first,
    read() {
      source.reads++;
      return source.next();
    },
  };
  return source satisfies ChangelogSource;
}

/** A board whose background work we can await. */
function boardWith(source: ChangelogSource, extra: Record<string, unknown> = {}) {
  const background: Promise<unknown>[] = [];
  const errors: unknown[] = [];
  const b = make({
    changelog: source,
    waitUntil: (p: Promise<unknown>) => void background.push(p),
    onError: (error: unknown) => void errors.push(error),
    ...extra,
  });
  return { b, errors, settle: () => Promise.all(background.splice(0)) };
}

describe("changelog cache", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads once within the ttl; concurrent calls share one read", async () => {
    let release!: () => void;
    const source = counting(600, () => new Promise((resolve) => (release = () => resolve([entry("one")]))));
    const { b } = boardWith(source);
    const calls = Promise.all(Array.from({ length: 5 }, () => b.api.changelog()));
    await Promise.resolve();
    release();
    const results = await calls;
    expect(results.every((r) => r.entries[0]?.title === "one" && !r.stale)).toBe(true);
    await b.api.changelog();
    await b.api.changelog();
    expect(source.reads).toBe(1);
  });

  it("after the ttl serves the cached copy at once and refreshes in the background through waitUntil", async () => {
    const source = counting(0);
    const { b, settle } = boardWith(source);
    expect((await b.api.changelog()).entries.map((e) => e.title)).toEqual(["one"]);
    source.next = async () => [entry("two")];
    const second = await b.api.changelog();
    expect(second).toMatchObject({ entries: [{ title: "one" }], stale: false });
    await settle();
    expect(source.reads).toBe(2);
    expect((await b.api.changelog()).entries[0]?.title).toBe("two");
  });

  it("refreshes without waitUntil too", async () => {
    const source = counting(0);
    const b = make({ changelog: source, waitUntil: undefined });
    await b.api.changelog();
    source.next = async () => [entry("two")];
    await b.api.changelog();
    await vi.waitFor(() => expect(source.reads).toBe(2));
  });

  it("serves the last good copy marked stale after a failure and waits 60 s before reading again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const source = counting(0);
    const { b, errors, settle } = boardWith(source);
    const good = await b.api.changelog();
    source.next = async () => {
      throw new Error("feed down");
    };
    await b.api.changelog();
    await settle();
    expect(source.reads).toBe(2);
    for (let i = 0; i < 20; i++) {
      const r = await b.api.changelog();
      expect(r).toEqual({ entries: good.entries, fetchedAt: good.fetchedAt, stale: true });
    }
    vi.advanceTimersByTime(59_000);
    await b.api.changelog();
    expect(source.reads).toBe(2);
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toMatch(/changelog source fake failed: feed down/);

    vi.advanceTimersByTime(2_000);
    source.next = async () => [entry("back")];
    await b.api.changelog();
    await settle();
    expect(source.reads).toBe(3);
    expect(await b.api.changelog()).toMatchObject({ entries: [{ title: "back" }], stale: false });
  });

  it("without an earlier good read answers 200 with no entries, stale", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const source = counting(600, async () => {
      throw new Error("feed down");
    });
    const { b, errors } = boardWith(source);
    const res = await request(b, "GET", "/changelog", { user: alice });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ entries: [], fetchedAt: null, stale: true });
    for (let i = 0; i < 10; i++) await b.api.changelog();
    expect(source.reads).toBe(1);
    expect(errors).toHaveLength(1);
  });

  it("treats a source that returns no array, or throws synchronously, as a failure", async () => {
    for (const read of [async () => "nope", () => { throw new Error("sync"); }]) {
      const { b, errors } = boardWith({ name: "odd", ttl: 600, read } as never);
      expect(await b.api.changelog()).toEqual({ entries: [], fetchedAt: null, stale: true });
      expect(errors).toHaveLength(1);
    }
  });

  it("gives up on a read after 10 s; the board still answers", async () => {
    vi.useFakeTimers();
    const source = counting(600, () => new Promise(() => {}));
    const { b, errors } = boardWith(source);
    const pending = b.api.changelog();
    await vi.advanceTimersByTimeAsync(10_001);
    expect(await pending).toEqual({ entries: [], fetchedAt: null, stale: true });
    expect(String(errors[0])).toMatch(/took longer than 10 s/);
  });

  it("serves a feed through fromRss and reports its failures by host only", async () => {
    const xml = readFileSync(new URL("./fixtures/github-releases.atom.xml", import.meta.url), "utf8");
    let status = 200;
    const fetch = (async () => new Response(xml, { status })) as unknown as typeof globalThis.fetch;
    const { b, errors, settle } = boardWith(fromRss("https://github.test/acme/widget/releases.atom?token=t0k", { fetch, ttl: 0 }));
    const res = await request(b, "GET", "/changelog", { user: alice });
    expect((await res.json()).entries.map((e: ChangelogEntry) => e.title)).toEqual(["v1.2.0", "v1.1.0"]);
    status = 503;
    await b.api.changelog();
    await settle();
    expect(await b.api.changelog()).toMatchObject({ stale: true, entries: [{ title: "v1.2.0" }, { title: "v1.1.0" }] });
    expect(String(errors[0])).toBe("Error: feedback-board: changelog source rss failed: github.test answered 503");
  });

  it("keeps working when onError throws", async () => {
    const { b } = boardWith(counting(600, async () => { throw new Error("x"); }), { onError: () => { throw new Error("hook"); } });
    expect((await b.api.changelog()).stale).toBe(true);
  });
});

describe("fromTracker", () => {
  const base = { submit: async () => ({ ref: "r" }), statuses: async () => new Map(), weightCapability: "none" as const };

  it("serves the tracker's changelog through the route", async () => {
    const tracker = { ...base, changelog: async () => [entry("From the tracker", "2026-02-01"), { title: "", date: "x" } as never] };
    const b = make({ tracker, changelog: fromTracker() });
    expect(fromTracker()).toMatchObject({ name: "tracker", ttl: 600 });
    const res = await request(b, "GET", "/changelog", { user: alice });
    expect((await res.json()).entries).toEqual([entry("From the tracker", "2026-02-01")]);
  });

  it("throws at startup without a tracker or without tracker.changelog", () => {
    expect(() => make({ changelog: fromTracker() })).toThrow(/fromTracker\(\)` needs a `tracker` with a `changelog\(\)`/);
    expect(() => make({ tracker: base, changelog: fromTracker() })).toThrow(/fromTracker/);
  });
});

describe("fromJson loader", () => {
  it("reads the loader again after its ttl (default 600 s)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      let version = 1;
      const loader = async () => ({ entries: [{ title: `v${version}`, date: "2026-01-01" }] });
      const source = fromJson(loader);
      expect(source.ttl).toBe(600);
      const { b, settle } = boardWith(source);
      expect((await b.api.changelog()).entries[0]?.title).toBe("v1");
      version = 2;
      vi.advanceTimersByTime(599_000);
      expect((await b.api.changelog()).entries[0]?.title).toBe("v1");
      vi.advanceTimersByTime(2_000);
      await b.api.changelog();
      await settle();
      expect((await b.api.changelog()).entries[0]?.title).toBe("v2");
      expect(fromJson(() => [], { ttl: 5 }).ttl).toBe(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs the README example as written", async () => {
    // README "Changelog": createBoard({ ..., changelog: fromJson(changelog) }) with an imported JSON file.
    const b = make({ changelog: fromJson(nuro) });
    const { entries, stale } = await b.api.changelog();
    expect(stale).toBe(false);
    expect(entries.map((e) => [e.title, e.sections.map((s) => s.kind)])).toEqual([
      ["Week 26 Updates: Change log and Spain", ["features", "improvements", "fixes"]],
    ]);
  });
});
