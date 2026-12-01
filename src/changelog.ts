/**
 * Changelog sources (FB-0008): the board reads the team's changelog, never
 * writes it. Every source's output goes through `normaliseEntries`, so the
 * board only ever hands out plain text in the `ChangelogEntry` shape.
 */
import type { ChangelogEntry, ChangelogResult, ChangelogSection, ChangelogSource, Tracker } from "./types.js";

export const MAX_ENTRIES = 50;
const TITLE_MAX = 300;
const TEXT_MAX = 2000;
const ITEMS_MAX = 100;
const SECTIONS_MAX = 50;
const KINDS: readonly ChangelogSection["kind"][] = ["features", "improvements", "fixes", "other"];
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Plain text: control characters out, whitespace collapsed, cut to `max` characters. */
function text(value: unknown, max: number): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  const clean = String(value)
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b\u2028\u2029\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(clean);
  return chars.length > max ? chars.slice(0, max).join("").trimEnd() : clean;
}

/** "YYYY-MM-DD" stays as it is (no time zone shift); anything else parsable becomes ISO 8601 UTC. */
function dateOf(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value !== "string") return null;
  const v = value.trim();
  const m = DATE_ONLY.exec(v);
  if (m) {
    const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    return d.toISOString().startsWith(v) ? v : null;
  }
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/** http(s) URLs only; anything else (javascript:, data:, relative) is dropped. */
export function httpUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function sectionOf(value: unknown): ChangelogSection | null {
  if (!isObject(value) || !Array.isArray(value.items)) return null;
  const kind = KINDS.includes(value.kind as ChangelogSection["kind"]) ? (value.kind as ChangelogSection["kind"]) : "other";
  const items = value.items.map((item) => text(item, TEXT_MAX)).filter(Boolean).slice(0, ITEMS_MAX);
  if (items.length === 0) return null;
  const heading = kind === "other" ? text(value.heading, TITLE_MAX) : "";
  return heading ? { kind, heading, items } : { kind, items };
}

function entryOf(value: unknown): ChangelogEntry | null {
  if (!isObject(value)) return null;
  const title = text(value.title, TITLE_MAX);
  const date = dateOf(value.date);
  if (!title || !date) return null;
  const entry: ChangelogEntry = { id: text(value.id, TITLE_MAX) || `${date}:${title}`, title, date, sections: [] };
  const url = httpUrl(value.url);
  if (url) entry.url = url;
  const summary = text(value.summary, TEXT_MAX);
  if (summary) entry.summary = summary;
  if (Array.isArray(value.sections)) {
    for (const s of value.sections) {
      const section = sectionOf(s);
      if (section && entry.sections.length < SECTIONS_MAX) entry.sections.push(section);
    }
  }
  return entry;
}

/**
 * What every source's output goes through: drops entries without a title or a
 * valid date, makes all text plain and capped, drops non-http(s) urls,
 * de-duplicates by id (first wins), sorts newest first and keeps 50.
 */
export function normaliseEntries(input: unknown): ChangelogEntry[] {
  if (!Array.isArray(input)) throw new Error("the changelog source did not return an array");
  const seen = new Set<string>();
  const entries: ChangelogEntry[] = [];
  for (const value of input) {
    const entry = entryOf(value);
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    entries.push(entry);
  }
  entries.sort((a, b) => (a.date === b.date ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.date < b.date ? 1 : -1));
  return entries.slice(0, MAX_ENTRIES);
}

/** The parsed changelog, or a loader that returns it (read again after `ttl`). */
export type JsonChangelog = unknown | (() => unknown | Promise<unknown>);

/**
 * Reads a changelog you already keep as JSON, unchanged: `{ entries: [...] }`
 * or a bare array of `{ id?, title, date, public?, url?, summary?, features?,
 * improvements?, fixes?, sections? }`. `public: false` hides an entry.
 * Pass the parsed data (`import changelog from "./changelog.json"`, read once)
 * or a loader (`() => db.changelog()`, read again after `ttl`, default 600 s).
 */
export function fromJson(input: JsonChangelog, options: { ttl?: number } = {}): ChangelogSource {
  const loader = typeof input === "function";
  if (!loader && !isObject(input) && !Array.isArray(input)) {
    throw new Error("feedback-board: fromJson needs the parsed changelog data or a loader function");
  }
  return {
    name: "json",
    ttl: options.ttl ?? (loader ? 600 : Infinity),
    async read() {
      return jsonEntries(loader ? await (input as () => unknown)() : input);
    },
  };
}

/** The tracker's own changelog (`tracker.changelog()`). No built-in tracker has one yet. */
export function fromTracker(options: { ttl?: number } = {}): ChangelogSource {
  return {
    name: "tracker",
    ttl: options.ttl ?? 600,
    async read({ tracker }) {
      if (!tracker?.changelog) throw new Error("the tracker has no changelog()");
      return tracker.changelog();
    },
  };
}

function jsonEntries(data: unknown): ChangelogEntry[] {
  const list = Array.isArray(data) ? data : isObject(data) ? data.entries : undefined;
  if (!Array.isArray(list)) throw new Error("fromJson: expected { entries: [...] } or an array");
  const out: ChangelogEntry[] = [];
  for (const raw of list) {
    if (!isObject(raw) || raw.public === false) continue;
    const sections: unknown[] = [];
    for (const kind of ["features", "improvements", "fixes"] as const) {
      if (Array.isArray(raw[kind])) sections.push({ kind, items: raw[kind] });
    }
    if (Array.isArray(raw.sections)) sections.push(...raw.sections);
    out.push({ ...(raw as unknown as ChangelogEntry), sections: sections as ChangelogSection[] });
  }
  return out;
}

/** Rejects after `ms` when `promise` has not settled; the timer never outlives the race. */
export function deadline<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** After a failed read, no read starts for this long. */
export const RETRY_MS = 60_000;
/** Overall bound on one read, since tracker and custom sources take no signal. */
export const READ_MS = 10_000;

/**
 * The board's in-memory changelog cache, one per board instance. Fresh copies
 * are served as they are; an expired copy is served at once while one
 * background read refreshes it; concurrent callers share one read. A failed
 * read keeps the last good copy, marks it stale and blocks reads for 60 s.
 */
export function createChangelogCache(options: {
  source?: ChangelogSource;
  tracker?: Tracker;
  waitUntil?: (promise: Promise<unknown>) => void;
  onError: (error: unknown, where: { where: string }) => void;
}) {
  const { source, tracker } = options;
  let entries: ChangelogEntry[] | null = null;
  let fetchedAt: string | null = null;
  let expiresAt = 0;
  let retryAfter = 0;
  let stale = false;
  let inFlight: Promise<void> | null = null;

  function report(error: unknown) {
    try {
      options.onError(error, { where: "changelog" });
    } catch {
      // a throwing onError must not surface either
    }
  }

  function refresh(src: ChangelogSource): Promise<void> {
    inFlight ??= (async () => {
      try {
        const read = Promise.resolve().then(() => src.read(tracker ? { tracker } : {}));
        const fresh = normaliseEntries(await deadline(read, READ_MS, `took longer than ${READ_MS / 1000} s`));
        entries = fresh;
        fetchedAt = new Date().toISOString();
        expiresAt = Date.now() + src.ttl * 1000;
        stale = false;
      } catch (error) {
        stale = true;
        retryAfter = Date.now() + RETRY_MS;
        const message = error instanceof Error ? error.message : String(error);
        report(new Error(`feedback-board: changelog source ${src.name} failed: ${message}`, { cause: error }));
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  }

  const result = (): ChangelogResult => ({ entries: entries ?? [], fetchedAt, stale });

  return async function changelog(): Promise<ChangelogResult> {
    if (!source) return { entries: [], fetchedAt: null, stale: false };
    const now = Date.now();
    if (entries !== null && now < expiresAt) return result();
    if (now < retryAfter) return result();
    if (entries === null) {
      await refresh(source);
      return result();
    }
    const background = refresh(source);
    try {
      options.waitUntil?.(background);
    } catch (error) {
      report(error);
    }
    return result();
  };
}
