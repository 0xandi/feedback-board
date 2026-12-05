/**
 * Commands that talk to a running board over its HTTP routes with an operator
 * key (FB-0013). Never the database.
 */
import { KEY_EXPIRES_HEADER } from "../handler.js";
import { isCalendarDate } from "../keys.js";
import { STAGES, type Card, type CardKind, type Stage } from "../types.js";
import { cardsOutput, type CliCard, type Merged } from "./output.js";
import { UsageError } from "./keys.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PREFIX = /^[0-9a-f-]{8,35}$/i;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** A refused request: the route's error code and message, or a network failure. */
export class RequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
    /** HTTP status; 0 when the board could not be reached. */
    readonly status: number,
  ) {
    super(message);
  }
}

export interface Connection {
  base: string;
  key: string;
  space?: string;
  fetch: typeof fetch;
  /** Set by each answer: the UTC date the key stops working (`x-feedback-board-key-expires`). */
  keyExpires?: string;
}

/** Checks `--url`/FEEDBACK_BOARD_URL: https, or http on localhost only. */
export function baseUrlOf(value: string | undefined): string {
  if (!value) throw new UsageError("Give the board's URL with --url or FEEDBACK_BOARD_URL (e.g. https://app.example.com/api/feedback)");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new UsageError(`Not a URL: ${value}`);
  }
  const local = url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !local) throw new UsageError("The board URL must use https (http only for localhost)");
  if (url.search || url.hash) throw new UsageError("The board URL must not have a query or fragment");
  return url.href.replace(/\/+$/, "");
}

async function call<T>(conn: Connection, method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { authorization: `Bearer ${conn.key}`, accept: "application/json" };
  if (conn.space !== undefined) headers["x-feedback-board-space"] = conn.space;
  if (body !== undefined) headers["content-type"] = "application/json";
  let response: Response;
  try {
    response = await conn.fetch(`${conn.base}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
    });
  } catch (error) {
    throw new RequestError("network", `Could not reach the board: ${error instanceof Error ? error.message : String(error)}`, 0);
  }
  const expires = response.headers.get(KEY_EXPIRES_HEADER);
  if (expires && isCalendarDate(expires)) conn.keyExpires = expires;
  const text = await response.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!response.ok) {
    const error = (data as { error?: { code?: unknown; message?: unknown } } | null)?.error;
    const code = typeof error?.code === "string" ? error.code : "server";
    const message = typeof error?.message === "string" ? error.message : `The board answered HTTP ${response.status}`;
    const retry = response.headers.get("retry-after");
    throw new RequestError(code, retry ? `${message} (retry after ${retry} s)` : message, response.status);
  }
  if (data === null || typeof data !== "object") throw new RequestError("server", "The board did not answer with JSON", response.status);
  return data as T;
}

/** Warn this many days before the key stops working. */
export const KEY_WARN_DAYS = 14;

/** A warning when the key stops working within KEY_WARN_DAYS of `now`, else undefined. */
export function keyWarning(expires: string | undefined, now: Date): string | undefined {
  if (!expires) return undefined;
  const days = Math.ceil((Date.parse(`${expires}T00:00:00Z`) - now.getTime()) / 86_400_000);
  if (days > KEY_WARN_DAYS) return undefined;
  const when = days <= 1 ? "within a day" : `in ${days} days`;
  return `The operator key expires on ${expires} (${when}). Create a new one with feedback-board key create and add its hash to the board's keys.`;
}

export function kindOf(value: string | undefined): CardKind | undefined {
  if (value === undefined) return undefined;
  if (value !== "feature" && value !== "bug") throw new UsageError("--kind must be feature or bug");
  return value;
}

export function limitOf(value: string | undefined): number {
  if (value === undefined) return 20;
  if (!/^\d{1,3}$/.test(value) || Number(value) < 1 || Number(value) > 100) throw new UsageError("--limit must be from 1 to 100");
  return Number(value);
}

export function stageOf(value: string | undefined): Stage {
  const stage = value?.replace(/-/g, "_") as Stage | undefined;
  if (!stage || !STAGES.includes(stage)) throw new UsageError(`Give a stage: ${STAGES.join(", ")}`);
  return stage;
}

const query = (params: Record<string, string | number | undefined>) => {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) search.set(k, String(v));
  const text = search.toString();
  return text ? `?${text}` : "";
};

const triage = (conn: Connection, kind: CardKind | undefined, limit: number) =>
  call<{ cards: CliCard[] }>(conn, "GET", `/triage${query({ kind, limit })}`);

const list = (conn: Connection, kind: CardKind) => call<{ cards: CliCard[] }>(conn, "GET", `/cards${query({ kind })}`);

/**
 * One card by its full id or a unique prefix of at least 8 characters. The
 * board resolves the prefix over all cards of the space (GET /cards/:id).
 */
async function getCard(conn: Connection, input: string | undefined): Promise<{ card: CliCard; merged: Merged[] }> {
  if (input === undefined) throw new UsageError("Give a card id");
  if (!UUID.test(input) && !PREFIX.test(input)) throw new UsageError("Give a card id or a unique prefix of at least 8 characters");
  const id = input.toLowerCase();
  try {
    return await call<{ card: CliCard; merged: Merged[] }>(conn, "GET", `/cards/${id}`);
  } catch (error) {
    if (error instanceof RequestError && error.status === 404 && !UUID.test(id)) {
      throw new RequestError("not_found", `No card id starts with ${id}`, 404);
    }
    throw error;
  }
}

/** The full id for a full id or a unique prefix. */
export async function resolveId(conn: Connection, input: string | undefined): Promise<string> {
  if (input !== undefined && UUID.test(input)) return input.toLowerCase();
  return (await getCard(conn, input)).card.id;
}

export interface Options {
  json: boolean;
  kind?: string;
  limit?: string;
  title?: string;
  body?: string;
  into?: string;
}

/** Board commands by name: each gets its positionals and options, returns the text to print. */
export const BOARD_COMMANDS: Record<string, (conn: Connection, args: string[], o: Options) => Promise<string>> = {
  async new(conn, args, o) {
    noArgs(args);
    const { cards } = await triage(conn, kindOf(o.kind), limitOf(o.limit));
    return cardsOutput(cards, o);
  },

  async top(conn, args, o) {
    noArgs(args);
    const kind = kindOf(o.kind);
    const limit = limitOf(o.limit);
    const lists = await Promise.all((kind ? [kind] : (["feature", "bug"] as const)).map((k) => list(conn, k)));
    // Most wanted: not hidden and not merged (their voters count on the card they were merged into).
    const cards = lists
      .flatMap((l) => l.cards)
      .filter((c) => !c.hidden && !c.mergedInto)
      .sort((a, b) => b.voters - a.voters || b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
    return cardsOutput(cards, o);
  },

  async show(conn, args, o) {
    const { card, merged } = await getCard(conn, single(args));
    return cardsOutput([card], { ...o, merged });
  },

  async similar(conn, args, o) {
    const text = args.join(" ").trim();
    if (!text) throw new UsageError("Give the text to match, e.g. feedback-board similar \"dark mode\"");
    const kind = kindOf(o.kind);
    const lists = await Promise.all(
      (kind ? [kind] : (["feature", "bug"] as const)).map((k) => call<{ cards: CliCard[] }>(conn, "GET", `/similar${query({ kind: k, q: text })}`)),
    );
    return cardsOutput(lists.flatMap((l) => l.cards), o);
  },

  hide: (conn, args, o) => action(conn, args, o, "hide", { on: true }),
  unhide: (conn, args, o) => action(conn, args, o, "hide", { on: false }),
  publish: (conn, args, o) =>
    action(conn, args, o, "publish", {
      on: true,
      ...(o.title === undefined ? {} : { title: o.title }),
      ...(o.body === undefined ? {} : { body: o.body }),
    }),
  unpublish: (conn, args, o) => action(conn, args, o, "publish", { on: false }),

  async stage(conn, args, o) {
    if (args.length !== 2) throw new UsageError("Usage: feedback-board stage <id> <stage>");
    const stage = stageOf(args[1]);
    return action(conn, [args[0]!], o, "stage", { stage });
  },

  // Team cards and merging (FB-0014). Keys write team cards only (`asTeam`).
  async "card create"(conn, args, o) {
    noArgs(args);
    const kind = kindOf(o.kind);
    if (!kind) throw new UsageError("Give --kind feature or --kind bug");
    if (o.title === undefined) throw new UsageError("Give the card's --title");
    const { card } = await call<{ card: Card }>(conn, "POST", "/cards", {
      kind, title: o.title, ...(o.body === undefined ? {} : { body: o.body }), asTeam: true,
    });
    return cardsOutput([card], o);
  },

  async "card edit"(conn, args, o) {
    const input = single(args);
    if (o.title === undefined && o.body === undefined) throw new UsageError("Give --title, --body or both");
    const id = await resolveId(conn, input);
    const { card } = await call<{ card: Card }>(conn, "PATCH", `/cards/${id}`, {
      ...(o.title === undefined ? {} : { title: o.title }), ...(o.body === undefined ? {} : { body: o.body }),
    });
    return cardsOutput([card], o);
  },

  async merge(conn, args, o) {
    const input = single(args);
    if (input === undefined || o.into === undefined) throw new UsageError("Usage: feedback-board merge <id> --into <id>");
    const into = await resolveId(conn, o.into);
    return action(conn, [input], o, "merge", { into });
  },

  unmerge: (conn, args, o) => action(conn, args, o, "unmerge", {}),
};

async function action(conn: Connection, args: string[], o: Options, route: string, body: Record<string, unknown>): Promise<string> {
  const id = await resolveId(conn, single(args));
  const { card } = await call<{ card: Card }>(conn, "POST", `/cards/${id}/${route}`, body);
  return cardsOutput([card], o);
}

function noArgs(args: string[]) {
  if (args.length > 0) throw new UsageError(`Unexpected argument: ${args[0]}`);
}

function single(args: string[]): string | undefined {
  if (args.length > 1) throw new UsageError(`Unexpected argument: ${args[1]}`);
  return args[0];
}
