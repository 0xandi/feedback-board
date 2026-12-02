import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

import { normaliseEntries } from "../src/changelog.js";
import { parseFeed } from "../src/feed.js";
import { fromRss, type RssOptions } from "../src/index.js";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

/** A fetch that answers `body` and records each request. */
function fakeFetch(body: string | (() => Response), status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return typeof body === "function" ? body() : new Response(body, { status, headers: { "content-type": "application/rss+xml" } });
  }) as unknown as typeof fetch;
  return Object.assign(fn, { calls });
}

async function read(xml: string, options: RssOptions = {}) {
  const source = fromRss("https://feeds.test/feed.xml?token=secret", { fetch: fakeFetch(xml), ...options });
  return normaliseEntries(await source.read({}));
}

const rss = (items: string) =>
  `<?xml version="1.0"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>T</title>${items}</channel></rss>`;
const item = (inner: string) => `<item><guid>g</guid><title>Entry</title><pubDate>Fri, 02 Oct 2026 10:00:00 GMT</pubDate>${inner}</item>`;

describe("fromRss", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads Exponential's updates feed (escaped content:encoded) into entries", async () => {
    const fetch = fakeFetch(fixture("exponential-updates.rss.xml"));
    const source = fromRss("https://app.test/updates/acme/feed.xml", { fetch });
    expect(source).toMatchObject({ name: "rss", ttl: 600 });
    const entries = normaliseEntries(await source.read({}));
    expect(fetch.calls[0]!.url).toBe("https://app.test/updates/acme/feed.xml");
    expect(new Headers(fetch.calls[0]!.init.headers).get("accept")).toMatch(/application\/rss\+xml/);
    expect(entries).toEqual([
      {
        id: "https://app.test/updates/acme/u2",
        title: "Week 40: Bulk edit",
        date: "2026-10-02T10:00:00.000Z",
        url: "https://app.test/updates/acme/u2",
        summary: "We shipped bulk editing and faster search.",
        sections: [
          { kind: "other", heading: "Bulk edit lands", items: ["Edit many tickets at once & undo it."] },
          {
            kind: "other",
            heading: "Also shipped",
            items: ["Faster search: results in half the time", "Dark mode", "+3 more changes"],
          },
        ],
      },
      {
        id: "https://app.test/updates/acme/u1",
        title: 'Bulk edit "lands" ]]> <script>',
        date: "2026-09-25T10:00:00.000Z",
        url: "https://app.test/updates/acme/u1",
        summary: "Edit many tickets at once.",
        sections: [],
      },
    ]);
  });

  it("reads a GitHub releases Atom feed into entries", async () => {
    const entries = await read(fixture("github-releases.atom.xml"));
    expect(entries).toEqual([
      {
        id: "tag:github.com,2008:Repository/123456/v1.2.0",
        title: "v1.2.0",
        date: "2026-11-20T09:12:44.000Z",
        url: "https://github.com/acme/widget/releases/tag/v1.2.0",
        summary: "A release with two changes.",
        sections: [
          {
            kind: "other",
            heading: "What's Changed",
            items: ["Add export by @octo in #42", "Fix crash on empty list when offline", "Full Changelog: v1.1.0...v1.2.0"],
          },
        ],
      },
      {
        id: "tag:github.com,2008:Repository/123456/v1.1.0",
        title: "v1.1.0",
        date: "2026-10-01T08:00:00.000Z",
        url: "https://github.com/acme/widget/releases/tag/v1.1.0",
        summary: "No notes.",
        sections: [],
      },
    ]);
  });

  it("handles CDATA bodies, description fallback, Atom text and xhtml content", async () => {
    const [cdata] = await read(rss(item("<content:encoded><![CDATA[<p>Intro</p><ul><li>One</li><li>Two</li></ul>]]></content:encoded>")));
    expect(cdata).toMatchObject({ summary: "Intro", sections: [{ kind: "other", items: ["One", "Two"] }] });
    expect(cdata).not.toHaveProperty("url");

    const [described] = await read(rss(item("<description>&lt;p&gt;Only a description&lt;/p&gt;</description>")));
    expect(described!.summary).toBe("Only a description");

    const atom = `<feed xmlns="http://www.w3.org/2005/Atom">
      <entry><id>a</id><title type="html">&lt;b&gt;Bold&lt;/b&gt; title</title><published>2026-01-02T00:00:00Z</published>
        <link rel="self" href="https://x.test/self"/><link href="https://x.test/a"/>
        <summary>First para.

Second   para.</summary></entry>
      <entry><id>b</id><title>X</title><updated>2026-01-01T00:00:00Z</updated>
        <content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><h3>Fixes</h3><ul><li>Fixed <em>it</em></li></ul></div></content></entry>
    </feed>`;
    const [a, b] = await read(atom);
    expect(a).toMatchObject({ id: "a", title: "Bold title", url: "https://x.test/a", summary: "First para. Second para." });
    expect(b).toMatchObject({ id: "b", sections: [{ kind: "other", heading: "Fixes", items: ["Fixed it"] }] });
  });

  it("turns hostile markup into plain text or drops it", async () => {
    const html = [
      "<p>Safe <script>alert(1)</script>text<style>p{}</style></p>",
      '<ul><li><a href="javascript:alert(1)">click</a></li><li onclick="x()">&lt;img src=x onerror=y&gt;</li>',
      "<li>a < b &amp;&amp; c &#60;tag&#62; &bogus; &#0; &#xD800;</li></ul>",
      "<!-- <script>hidden</script> --><p>after comment</p><p>open <b",
    ].join("");
    const xml = rss(
      `<item><guid isPermaLink="true">data:text/html,x</guid><title><![CDATA[Title ]]>]]&gt;<![CDATA[ <b>x</b>]]></title>` +
        `<link>javascript:alert(1)</link><pubDate>2026-10-02</pubDate><content:encoded><![CDATA[${html}]]></content:encoded></item>`,
    );
    const [entry] = await read(xml);
    expect(entry).not.toHaveProperty("url");
    expect(entry!.title).toBe("Title ]]> <b>x</b>");
    expect(entry!.summary).toBe("Safe text");
    expect(entry!.sections).toEqual([
      { kind: "other", items: ["click", "<img src=x onerror=y>", "a < b && c <tag> &bogus;", "after comment", "open"] },
    ]);
    const text = JSON.stringify(entry);
    expect(text).not.toMatch(/alert|hidden|script|p\{\}/);
  });

  it("never expands DTD entities (no entity bombs)", async () => {
    const bomb = `<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;">]>` +
      rss(item("<description>&b;&b;</description>")).replace(/^<\?xml version="1.0"\?>/, "");
    const [entry] = await read(bomb);
    expect(entry!.summary).toBe("&b;&b;");
  });

  it("parses a feed with one 1 MB tag or a million tiny declarations in under 1 s", () => {
    const mb = 1_000_000;
    const hostile = {
      "a name without =": `<rss ${"a".repeat(mb)}>`,
      "words without =": `<rss ${"a ".repeat(mb / 2)}>`,
      "unquoted values": `<rss ${"a=".repeat(mb / 2)}>`,
      "spaces around =": `<rss a${" ".repeat(mb)}= b="c">`,
      "a long quoted value": `<rss a="${"x".repeat(mb)}">`,
      "an unclosed quote": `<rss a="${"x ".repeat(mb / 2)}`,
      "declarations": `<rss>${"<!x>".repeat(mb / 4)}</rss>`,
    };
    for (const [shape, xml] of Object.entries(hostile)) {
      let best = Infinity;
      for (let run = 0; run < 3; run++) {
        const started = performance.now();
        try {
          parseFeed(xml);
        } catch {
          // Rejecting is fine; only the time counts.
        }
        best = Math.min(best, performance.now() - started);
      }
      // Linear parsing takes a few ms; quadratic parsing of 1 MB takes many
      // seconds. 1 s keeps that proof and survives a busy shared CI runner.
      expect(best, shape).toBeLessThan(1000);
    }
  });

  it("reads attributes with spaces around =, single quotes, and next to unquoted or bare ones", async () => {
    const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>a</id><title>T</title><published>2026-01-02T00:00:00Z</published>
      <link checked foo=bar rel = 'alternate' HREF="https://x.test/a?b=1&amp;c=2" /></entry></feed>`;
    const [a] = await read(atom);
    expect(a).toMatchObject({ id: "a", url: "https://x.test/a?b=1&c=2" });
    for (const link of [`<link x= href="https://x.test/a"/>`, `<link x=y href="https://x.test/a"/>`, `<link x=href="https://x.test/a"/>`]) {
      const [e] = await read(`<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>a</id><title>T</title><published>2026-01-02T00:00:00Z</published>${link}</entry></feed>`);
      expect(e, link).toMatchObject({ url: "https://x.test/a" });
    }
    const [guid] = await read(rss(`<item><guid isPermaLink="false">https://x.test/g</guid><title>Entry</title><pubDate>2026-10-02</pubDate></item>`));
    expect(guid).not.toHaveProperty("url");
  });

  it("survives deep nesting", async () => {
    const deep = "<div>".repeat(5000) + "deep" + "</div>".repeat(5000);
    const [entry] = await read(rss(item(`<description><![CDATA[${deep}]]></description>`)));
    expect(entry!.summary).toBe("deep");
    const nested = rss(item("<x>".repeat(500) + "</x>".repeat(500)));
    expect(await read(nested)).toHaveLength(1);
  });

  it("fails a read on a non-2xx answer or a body that is not a feed, naming only the host", async () => {
    const source = fromRss("https://feeds.test/feed.xml?token=secret", { fetch: fakeFetch("gone", 404) });
    await expect(source.read({})).rejects.toThrow("feeds.test answered 404");
    await expect(read("<html><body>Not a feed</body></html>")).rejects.toThrow(/not an RSS 2.0 or Atom/);
    const error = await source.read({}).catch((e: Error) => e);
    expect(String(error)).not.toMatch(/secret|token/);
  });

  it("fails a read over maxBytes, by header or while streaming", async () => {
    const big = rss(item(`<description>${"x".repeat(5000)}</description>`));
    await expect(read(big, { maxBytes: 1000 })).rejects.toThrow("feeds.test sent more than 1000 bytes");
    let pulled = 0;
    const endless = () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            pulled++;
            controller.enqueue(new TextEncoder().encode("x".repeat(1000)));
          },
        }),
      );
    const source = fromRss("https://feeds.test/f", { fetch: fakeFetch(endless), maxBytes: 10_000 });
    await expect(source.read({})).rejects.toThrow(/more than 10000 bytes/);
    expect(pulled).toBeLessThan(20);
    const declared = () => new Response("small", { headers: { "content-length": "999999999" } });
    await expect(fromRss("https://feeds.test/f", { fetch: fakeFetch(declared), maxBytes: 100 }).read({})).rejects.toThrow(/more than 100/);
  });

  it("fails a read that takes longer than timeoutMs and aborts the fetch", async () => {
    let signal: AbortSignal | undefined;
    const hang = ((_url: string, init: RequestInit) => {
      signal = init.signal ?? undefined;
      return new Promise(() => {});
    }) as unknown as typeof fetch;
    const source = fromRss("https://slow.test/feed", { fetch: hang, timeoutMs: 20 });
    await expect(source.read({})).rejects.toThrow("slow.test took longer than 20 ms");
    expect(signal?.aborted).toBe(true);
  });

  it("throws when called with a URL that is not http(s), or bad options", () => {
    expect(() => fromRss("ftp://example.com/feed")).toThrow(/http\(s\) URL/);
    expect(() => fromRss("not a url")).toThrow(/http\(s\) URL/);
    expect(() => fromRss("javascript:alert(1)")).toThrow(/http\(s\) URL/);
    expect(() => fromRss("https://x.test", { timeoutMs: 0 })).toThrow(/timeoutMs/);
    expect(() => fromRss("https://x.test", { ttl: -1 })).toThrow(/ttl/);
    expect(fromRss("http://x.test", { ttl: 30 }).ttl).toBe(30);
  });
});
