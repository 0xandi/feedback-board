/**
 * `fromRss(url)`: RSS 2.0 and Atom 1.0 without dependencies (FB-0004).
 *
 * A small tolerant tokenizer, no DOMParser (absent in Node) and no library.
 * It never expands DTD entities (only the five XML entities and numeric
 * references), caps nesting depth, and turns every body into plain text in
 * sections, so a hostile feed can only produce odd text, never markup.
 */
import { deadline, httpUrl } from "./changelog.js";
import type { ChangelogEntry, ChangelogSection, ChangelogSource } from "./types.js";

export interface RssOptions {
  /** Seconds a good read is reused. Default 600. */
  ttl?: number;
  /** Default 5000. */
  timeoutMs?: number;
  /** Default 1_000_000. */
  maxBytes?: number;
  /** Override for tests or custom auth. Default the global fetch. */
  fetch?: typeof fetch;
}

const ACCEPT = "application/rss+xml, application/atom+xml, application/xml, text/xml";
const MAX_DEPTH = 64;

function positive(value: unknown, key: string, min: number): number {
  if (typeof value !== "number" || Number.isNaN(value) || value < min) {
    throw new Error(`feedback-board: fromRss \`${key}\` must be a number of at least ${min}`);
  }
  return value;
}

/** Reads an RSS 2.0 or Atom 1.0 feed, e.g. GitHub's releases.atom. Throws at once for a non-http(s) URL. */
export function fromRss(url: string, options: RssOptions = {}): ChangelogSource {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    throw new Error("feedback-board: fromRss needs an absolute http(s) URL");
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    throw new Error(`feedback-board: fromRss needs an http(s) URL (got ${target.protocol})`);
  }
  const ttl = positive(options.ttl ?? 600, "ttl", 0);
  const timeoutMs = positive(options.timeoutMs ?? 5000, "timeoutMs", 1);
  const maxBytes = positive(options.maxBytes ?? 1_000_000, "maxBytes", 1);
  if (options.fetch !== undefined && typeof options.fetch !== "function") {
    throw new Error("feedback-board: fromRss `fetch` must be a function");
  }
  return {
    name: "rss",
    ttl,
    async read() {
      const xml = await fetchText(target, { timeoutMs, maxBytes, fetch: options.fetch ?? globalThis.fetch });
      return parseFeed(xml);
    },
  };
}

/** GET with a deadline and a byte cap. Errors name the host only, never the full URL (it may carry a token). */
async function fetchText(url: URL, o: { timeoutMs: number; maxBytes: number; fetch: typeof fetch }): Promise<string> {
  const host = url.host;
  const tooBig = () => new Error(`${host} sent more than ${o.maxBytes} bytes`);
  const controller = new AbortController();
  const work = (async () => {
    const res = await o.fetch(url.href, { headers: { accept: ACCEPT }, signal: controller.signal, redirect: "follow" });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`${host} answered ${res.status}`);
    }
    if (Number(res.headers.get("content-length") ?? 0) > o.maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw tooBig();
    }
    if (!res.body) return "";
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > o.maxBytes) {
        await reader.cancel().catch(() => {});
        throw tooBig();
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, at);
      at += chunk.byteLength;
    }
    return new TextDecoder("utf-8").decode(bytes);
  })();
  try {
    return await deadline(work, o.timeoutMs, `${host} took longer than ${o.timeoutMs} ms`);
  } finally {
    controller.abort();
  }
}

// ---------------------------------------------------------------- XML

interface El {
  name: string;
  attrs: Record<string, string>;
  children: (El | string)[];
  /** Source offsets of the element's content, for Atom xhtml bodies. */
  start: number;
  end: number;
}

function codePoint(n: number): string {
  return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : "";
}

const NAMED_XML: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const NAMED_HTML: Record<string, string> = { ...NAMED_XML, nbsp: " " };

function decoder(named: Record<string, string>) {
  return (s: string) =>
    s.indexOf("&") === -1
      ? s
      : s.replace(/&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]+);/g, (whole, ref: string) => {
          if (ref[0] === "#") return codePoint(ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10));
          // Unknown names (including DTD-declared ones) are never expanded.
          return named[ref.toLowerCase()] ?? whole;
        });
}
const decodeXml = decoder(NAMED_XML);
const decodeHtml = decoder(NAMED_HTML);

/** Index of the `>` that ends the tag starting at `from`, skipping quoted attribute values; -1 if none. */
function tagEnd(s: string, from: number): number {
  let quote = "";
  for (let i = from + 1; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === ">") return i;
  }
  return -1;
}

/** XML whitespace: space, tab, CR, LF. */
const isSpace = (c: string | undefined) => c === " " || c === "\t" || c === "\n" || c === "\r";

/**
 * `name="value"` and `name='value'` pairs of a tag's text, in one pass (a
 * regex with backtracking took minutes on a hostile 1 MB tag). Bare
 * attributes and unquoted values are skipped (the scan resumes at an unquoted
 * value, like the old regex did); a later duplicate wins.
 */
function parseAttrs(s: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (isSpace(c) || c === "/" || c === "=") {
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      // Stray quoted text: skip it whole, so nothing inside reads as an attribute.
      const close = s.indexOf(c, i + 1);
      if (close === -1) break;
      i = close + 1;
      continue;
    }
    const nameStart = i;
    while (i < s.length && !isSpace(s[i]) && s[i] !== "=" && s[i] !== "/" && s[i] !== '"' && s[i] !== "'") i++;
    const name = s.slice(nameStart, i);
    let j = i;
    while (isSpace(s[j])) j++;
    if (s[j] !== "=") continue; // a bare attribute: the scan resumes after its name
    j++;
    while (isSpace(s[j])) j++;
    const quote = s[j];
    if (quote === '"' || quote === "'") {
      const close = s.indexOf(quote, j + 1);
      if (close === -1) break;
      attrs[name.toLowerCase()] = decodeXml(s.slice(j + 1, close));
      i = close + 1;
    } else {
      // An unquoted value is ignored. The scan resumes at it, not after it, so
      // in `x= href="a"` the token after the spaces still reads as an attribute.
      i = j;
    }
  }
  return attrs;
}

function parseXml(xml: string): El {
  const root: El = { name: "#root", attrs: {}, children: [], start: 0, end: xml.length };
  const stack: El[] = [root];
  let skipped = 0; // open elements ignored past MAX_DEPTH
  const top = () => stack[stack.length - 1]!;
  let i = 0;
  while (i < xml.length) {
    const lt = xml.indexOf("<", i);
    if (lt === -1) {
      top().children.push(decodeXml(xml.slice(i)));
      break;
    }
    if (lt > i) top().children.push(decodeXml(xml.slice(i, lt)));
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      top().children.push(xml.slice(lt + 9, end === -1 ? xml.length : end));
      i = end === -1 ? xml.length : end + 3;
      continue;
    }
    if (xml.startsWith("<!--", lt) || xml.startsWith("<?", lt)) {
      const close = xml.startsWith("<!--", lt) ? "-->" : "?>";
      const end = xml.indexOf(close, lt + 2);
      i = end === -1 ? xml.length : end + close.length;
      continue;
    }
    if (xml.startsWith("<!", lt)) {
      // DOCTYPE and friends, with an internal subset in [...]: skipped, never expanded.
      // The "[" is looked for only inside the declaration, so many small ones stay linear.
      const gt = xml.indexOf(">", lt);
      const inside = gt === -1 ? -1 : xml.slice(lt, gt).indexOf("[");
      const bracket = gt === -1 ? xml.indexOf("[", lt) : inside === -1 ? -1 : lt + inside;
      if (bracket !== -1 && (gt === -1 || bracket < gt)) {
        const close = xml.indexOf("]", bracket);
        const end = close === -1 ? -1 : xml.indexOf(">", close);
        i = end === -1 ? xml.length : end + 1;
      } else i = gt === -1 ? xml.length : gt + 1;
      continue;
    }
    const end = tagEnd(xml, lt);
    if (end === -1) break;
    const raw = xml.slice(lt + 1, end);
    i = end + 1;
    if (raw[0] === "/") {
      if (skipped > 0) {
        skipped--;
        continue;
      }
      const name = raw.slice(1).trim().toLowerCase();
      for (let d = stack.length - 1; d > 0; d--) {
        if (stack[d]!.name === name) {
          for (let k = stack.length - 1; k >= d; k--) stack[k]!.end = lt;
          stack.length = d;
          break;
        }
      }
      continue;
    }
    const selfClosing = raw.endsWith("/");
    const body = selfClosing ? raw.slice(0, -1) : raw;
    const name = /^[^\s/>]+/.exec(body)?.[0];
    if (!name) continue;
    if (stack.length > MAX_DEPTH) {
      if (!selfClosing) skipped++;
      continue;
    }
    const el: El = { name: name.toLowerCase(), attrs: parseAttrs(body.slice(name.length)), children: [], start: i, end: i };
    top().children.push(el);
    if (!selfClosing) stack.push(el);
  }
  for (let k = stack.length - 1; k > 0; k--) stack[k]!.end = xml.length;
  return root;
}

const local = (name: string) => name.slice(name.lastIndexOf(":") + 1);
const elements = (el: El) => el.children.filter((c): c is El => typeof c !== "string");

function textOf(el: El | undefined): string {
  if (!el) return "";
  let out = "";
  for (const c of el.children) out += typeof c === "string" ? c : textOf(c);
  return out;
}

// ---------------------------------------------------------------- HTML to sections

type Block = { type: "heading" | "para" | "item"; text: string };

const BLOCKS = new Set([
  "p", "div", "ul", "ol", "blockquote", "pre", "table", "tr", "section", "article", "header", "footer",
  "dl", "dd", "dt", "figure", "figcaption", "hr", "details", "summary",
]);

const collapse = (s: string) => s.replace(/\s+/g, " ").trim();

/** Tags are `<` followed by a letter, `/` or `!`; script and style go with their content; text is decoded. */
function htmlBlocks(html: string): Block[] {
  const lower = html.toLowerCase();
  const blocks: Block[] = [];
  let buf = "";
  let heading = false;
  let kind: "para" | "item" = "para";
  const flush = () => {
    const text = collapse(buf);
    buf = "";
    if (text) blocks.push({ type: heading ? "heading" : kind, text });
  };
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      buf += decodeHtml(html.slice(i));
      break;
    }
    buf += decodeHtml(html.slice(i, lt));
    if (!/[a-zA-Z/!]/.test(html[lt + 1] ?? "")) {
      buf += "<";
      i = lt + 1;
      continue;
    }
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    const end = tagEnd(html, lt);
    if (end === -1) break; // an unterminated tag: the rest is dropped
    const raw = html.slice(lt + 1, end);
    i = end + 1;
    const closing = raw[0] === "/";
    const name = (/^\/?\s*([a-zA-Z][a-zA-Z0-9-]*)/.exec(raw)?.[1] ?? "").toLowerCase();
    if (!closing && (name === "script" || name === "style")) {
      const close = lower.indexOf(`</${name}`, i);
      const closeEnd = close === -1 ? -1 : tagEnd(html, close);
      i = closeEnd === -1 ? html.length : closeEnd + 1;
      continue;
    }
    if (name === "br") buf += " ";
    else if (/^h[1-6]$/.test(name)) {
      flush();
      heading = !closing;
      kind = "para";
    } else if (name === "li") {
      flush();
      kind = closing ? "para" : "item";
    } else if (BLOCKS.has(name)) flush();
  }
  flush();
  return blocks;
}

/**
 * A first heading that repeats the entry title is dropped (Exponential and
 * many blogs open the body with it). Paragraphs before the first heading or
 * list form the summary; a heading opens
 * an "other" section with that heading; list items and later paragraphs are
 * items of the current section (an unheaded one before the first heading).
 */
function bodyOf(blocks: Block[], title: string): { summary?: string; sections: ChangelogSection[] } {
  const first = blocks[0];
  if (first?.type === "heading" && first.text.toLowerCase() === collapse(title).toLowerCase()) blocks = blocks.slice(1);
  const summary: string[] = [];
  const sections: ChangelogSection[] = [];
  let current: ChangelogSection | null = null;
  for (const block of blocks) {
    if (block.type === "heading") {
      current = { kind: "other", heading: block.text, items: [] };
      sections.push(current);
    } else if (block.type === "para" && current === null) summary.push(block.text);
    else {
      if (current === null) {
        current = { kind: "other", items: [] };
        sections.push(current);
      }
      current.items.push(block.text);
    }
  }
  const out: { summary?: string; sections: ChangelogSection[] } = { sections: sections.filter((s) => s.items.length > 0) };
  if (summary.length > 0) out.summary = summary.join(" ");
  return out;
}

const htmlBody = (html: string, title: string) => bodyOf(htmlBlocks(html), title);
const htmlText = (html: string) => htmlBlocks(html).map((b) => b.text).join(" ");
const plainBody = (text: string, title: string) =>
  bodyOf(
    text
      .split(/\n\s*\n/)
      .map(collapse)
      .filter(Boolean)
      .map((t) => ({ type: "para" as const, text: t })),
    title,
  );

// ---------------------------------------------------------------- feeds

/** Text of an Atom text construct (title, summary, content) by its `type`. */
function atomText(xml: string, el: El | undefined): { kind: "text" | "html"; value: string } {
  if (!el) return { kind: "text", value: "" };
  const type = (el.attrs.type ?? "text").toLowerCase();
  if (type === "xhtml") return { kind: "html", value: xml.slice(el.start, el.end) };
  if (type === "html" || type === "text/html") return { kind: "html", value: textOf(el) };
  return { kind: "text", value: textOf(el) };
}

function rssEntry(item: El): Record<string, unknown> {
  const get = (name: string) => elements(item).find((c) => c.name === name);
  const link = textOf(get("link")).trim();
  const guidEl = get("guid");
  const guid = textOf(guidEl).trim();
  const body = get("content:encoded") ?? get("description");
  const title = textOf(get("title"));
  return {
    id: guid || link,
    title,
    date: textOf(get("pubdate")),
    url: httpUrl(link) ?? (guidEl?.attrs.ispermalink === "false" ? undefined : httpUrl(guid)),
    ...(body ? htmlBody(textOf(body), title) : { sections: [] }),
  };
}

function atomEntry(xml: string, entry: El): Record<string, unknown> {
  const all = elements(entry);
  const get = (name: string) => all.find((c) => local(c.name) === name);
  const links = all.filter((c) => local(c.name) === "link" && c.attrs.href);
  const link = links.find((l) => (l.attrs.rel ?? "alternate") === "alternate") ?? links[0];
  const rawTitle = atomText(xml, get("title"));
  const title = rawTitle.kind === "html" ? htmlText(rawTitle.value) : rawTitle.value;
  const body = atomText(xml, get("content") ?? get("summary"));
  return {
    id: textOf(get("id")).trim(),
    title,
    date: textOf(get("published") ?? get("updated")).trim(),
    url: httpUrl(link?.attrs.href),
    ...(body.kind === "html" ? htmlBody(body.value, title) : plainBody(body.value, title)),
  };
}

/** Entries of an RSS 2.0 or Atom 1.0 document, before the board's normaliser. */
export function parseFeed(xml: string): ChangelogEntry[] {
  const root = parseXml(xml);
  const doc = elements(root)[0];
  if (doc && doc.name === "rss") {
    const channel = elements(doc).find((c) => c.name === "channel");
    return (channel ? elements(channel).filter((c) => c.name === "item") : []).map(rssEntry) as unknown as ChangelogEntry[];
  }
  if (doc && local(doc.name) === "feed") {
    return elements(doc)
      .filter((c) => local(c.name) === "entry")
      .map((e) => atomEntry(xml, e)) as unknown as ChangelogEntry[];
  }
  throw new Error("not an RSS 2.0 or Atom 1.0 feed");
}
