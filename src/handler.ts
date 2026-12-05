/**
 * `board.handler(request)`: web-standard routing over `api`. Routes match the
 * trailing path segments, so the host mounts it under any base path (Next:
 * `app/api/feedback/[...path]/route.ts` exporting GET, POST, PATCH and DELETE).
 * Errors that are not a BoardError are not caught: the host framework logs
 * them and answers 500, so host error tracking keeps working.
 *
 * Operator keys (FB-0013): `Authorization: Bearer fbk_...` replaces `getUser`
 * and `isOperator` for that request. The request acts as `key:<name>` in the
 * space of the `X-Feedback-Board-Space` header (default "default"), is counted
 * per key per minute. Every `Bearer fbk_` request, also with an unknown key,
 * is reported to `onOperatorRequest`. Read-only keys reach
 * GET routes only; no key reaches a delete route or /sync. Keys do not vote
 * and write only team cards (`asTeam: true`, FB-0014), so an agent cannot
 * raise the voter counts `top` ranks by or add cards that look user-written.
 * Every answer to a valid key carries `x-feedback-board-key-expires`.
 */
import { safeReport } from "./background.js";
import type { BoardApi, KeyAccess } from "./board.js";
import type { ResolvedConfig } from "./config.js";
import { BoardError, STATUS } from "./errors.js";
import { hashKey, isExpired, KEY_FORMAT } from "./keys.js";
import type { BoardUser, CardKind, OperatorKey, Stage } from "./types.js";

const MAX_BODY = 64 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID_PREFIX = /^[0-9a-f-]{8,35}$/i;

type Method = "GET" | "POST" | "PATCH" | "DELETE";
type Body = Record<string, unknown>;
type Call = (ctx: { user: BoardUser; id: string; url: URL; body: Body }) => Promise<unknown>;

interface Route {
  /** Trailing segments; ":id" is a card id. `prefix`: ":id" may also be a unique id prefix (operators). */
  path: string[];
  prefix?: true;
  /** `key: false`: never reachable with an operator key (FB-0013); a function: only for the bodies it accepts. */
  methods: Partial<Record<Method, { call: Call; status?: number; cache?: string; key?: false | ((body: Body) => boolean) }>>;
}

/** The route table. `src/contract.ts` derives contract/routes.txt from it, so the snapshot always matches what the handler serves. */
export function routes(api: BoardApi, options: { changelog?: boolean } = {}): Route[] {
  return [
    {
      path: ["cards"],
      methods: {
        GET: { call: ({ user, url }) => api.list(user, { kind: url.searchParams.get("kind") as CardKind }) },
        // Keys write team cards (`asTeam`, FB-0014), never user cards.
        POST: { call: ({ user, body }) => api.create(user, body as never), status: 201, key: (body) => body.asTeam === true },
      },
    },
    {
      path: ["cards", ":id"],
      prefix: true,
      methods: {
        GET: { call: ({ user, id }) => api.get(user, id) },
        PATCH: { call: ({ user, id, body }) => api.edit(user, id, body) },
        DELETE: { call: ({ user, id }) => api.remove(user, id), status: 204, key: false },
      },
    },
    {
      path: ["triage"],
      methods: {
        GET: {
          call: ({ user, url }) => api.triage(user, { kind: url.searchParams.get("kind") as CardKind | null, limit: limitOf(url) }),
        },
      },
    },
    {
      path: ["cards", ":id", "vote"],
      methods: { POST: { call: ({ user, id, body }) => api.vote(user, id, body.on as boolean), key: false } },
    },
    { path: ["cards", ":id", "hide"], methods: { POST: { call: ({ user, id, body }) => api.hide(user, id, body.on as boolean | undefined) } } },
    { path: ["cards", ":id", "publish"], methods: { POST: { call: ({ user, id, body }) => api.publish(user, id, body) } } },
    { path: ["cards", ":id", "stage"], methods: { POST: { call: ({ user, id, body }) => api.setStage(user, id, body.stage as Stage) } } },
    { path: ["cards", ":id", "merge"], methods: { POST: { call: ({ user, id, body }) => api.merge(user, id, body.into as string) } } },
    { path: ["cards", ":id", "unmerge"], methods: { POST: { call: ({ user, id }) => api.unmerge(user, id) } } },
    { path: ["updates"], methods: { GET: { call: ({ user, url }) => api.updates(user, { limit: limitOf(url) }) } } },
    {
      path: ["updates", "seen"],
      methods: { POST: { call: ({ user, body }) => api.markSeen(user, body.cardIds as string[] | undefined) } },
    },
    {
      path: ["similar"],
      methods: {
        GET: {
          call: ({ user, url }) =>
            api.similar(user, { kind: url.searchParams.get("kind") as CardKind, text: url.searchParams.get("q") ?? "" }),
        },
      },
    },
    {
      path: ["changelog"],
      methods: {
        GET: {
          call: () => {
            if (!options.changelog) throw new BoardError("not_found", "This board has no changelog");
            return api.changelog();
          },
          cache: "private, max-age=60",
        },
      },
    },
  ];
}

/** `?limit=` as a number: absent is undefined, anything but digits is NaN (rejected by the api). */
function limitOf(url: URL): number | undefined {
  const raw = url.searchParams.get("limit");
  if (raw === null) return undefined;
  return /^\d{1,3}$/.test(raw) ? Number(raw) : Number.NaN;
}

const HEADERS = { "cache-control": "no-store" };

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...HEADERS, ...extra },
  });
}

function errorResponse(error: BoardError): Response {
  const body: Record<string, unknown> = { code: error.code, message: error.message };
  if (error.detail) body.detail = error.detail;
  const extra: Record<string, string> = {};
  if (error.code === "rate" && error.detail?.retryAfter) extra["retry-after"] = String(error.detail.retryAfter);
  return json(STATUS[error.code], { error: body }, extra);
}

function match(route: Route, segments: string[]): { id: string } | null {
  const tail = segments.slice(-route.path.length);
  if (tail.length !== route.path.length) return null;
  let id = "";
  for (let i = 0; i < tail.length; i++) {
    const want = route.path[i]!;
    const got = tail[i]!;
    if (want === ":id") {
      if (!UUID.test(got) && !(route.prefix && ID_PREFIX.test(got))) return null;
      id = got;
    } else if (want !== got) return null;
  }
  return { id };
}

/** The card id in a `{ card }` result, if any. */
function cardIdOf(result: unknown): string | undefined {
  const card = (result as { card?: { id?: unknown } } | null)?.card;
  return typeof card?.id === "string" ? card.id : undefined;
}

/** Compares in constant time over UTF-8 bytes; no node:crypto, so edge runtimes work. */
function sameSecret(given: string, expected: string): boolean {
  const a = new TextEncoder().encode(given);
  const b = new TextEncoder().encode(expected);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/**
 * The body as text, never holding more than MAX_BODY bytes of it: a declared
 * length over the cap is refused before reading, and a chunked body (no
 * `content-length`) is counted while read and cancelled past the cap.
 */
async function readText(request: Request): Promise<string> {
  const tooLarge = () => new BoardError("invalid", "The request body is too large");
  const declared = request.headers.get("content-length");
  if (declared !== null && !/^\s*\d+\s*$/.test(declared)) throw new BoardError("invalid", "The content-length header is not a number");
  if (declared !== null && Number(declared) > MAX_BODY) throw tooLarge();
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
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
}

async function readBody(request: Request): Promise<Body> {
  const type = request.headers.get("content-type") ?? "";
  if (!/^application\/json\b/i.test(type)) throw new BoardError("invalid", "Send JSON with content-type: application/json");
  const text = await readText(request);
  if (text.trim() === "") return {}; // still JSON content-type, so a cross-site form cannot send it
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new BoardError("invalid", "The request body is not valid JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new BoardError("invalid", "The request body must be a JSON object");
  }
  return body as Body;
}

const KEY_SCHEME = "Bearer fbk_";
const SPACE_HEADER = "x-feedback-board-space";
/** On every answer to a valid key: the UTC date the key stops working, so the CLI can warn before it does. */
export const KEY_EXPIRES_HEADER = "x-feedback-board-key-expires";
const NO_ID = "feedback-board: getUser returned a user without an id; with Auth.js, set session.user.id in the session callback";
const BAD_OPERATOR = "feedback-board: getUser returned an operator value that is not a boolean; only operator: true makes the user an operator";
/** One answer for a missing, unknown, malformed or expired key, so none can be told apart. */
const badKey = () => json(401, { error: { code: "unauthorized", message: "The operator key is not valid" } });

export function createHandler({ api, config, keys }: { api: BoardApi; config: ResolvedConfig; keys: KeyAccess }) {
  const table = routes(api, { changelog: config.raw.changelog !== undefined });
  const secret = config.raw.syncSecret;
  const operatorKeys = config.operatorKeys;
  const onOperatorRequest = config.raw.onOperatorRequest;
  /** `getUser` returned a user without an id, or a non-boolean `operator`: each reported once per board. */
  let reportedNoId = false;
  let reportedOperator = false;

  /** The configured key with this hash, comparing against every key in constant time. */
  async function keyOf(token: string): Promise<OperatorKey | null> {
    if (!KEY_FORMAT.test(token)) return null;
    const hash = await hashKey(token);
    let found: OperatorKey | null = null;
    for (const key of operatorKeys) if (sameSecret(hash, key.sha256) && !found) found = key;
    return found;
  }

  /** Routes the request as `user`; with a key, applies its limits first. */
  async function dispatch(
    request: Request,
    url: URL,
    segments: string[],
    method: Method,
    user: BoardUser | (() => Promise<BoardUser>),
    key?: OperatorKey,
  ): Promise<{ response: Response; cardId?: string }> {
    let cardId: string | undefined;
    try {
      const who = typeof user === "function" ? await user() : user;
      if (key) await keys.countRequest(key.name);
      const found = table.map((route) => ({ route, m: match(route, segments) })).find((r) => r.m !== null);
      if (!found) throw new BoardError("not_found", "Not found");
      if (UUID.test(found.m!.id)) cardId = found.m!.id.toLowerCase();
      const entry = found.route.methods[method];
      if (!entry) {
        const response = json(405, { error: { code: "invalid", message: "Method not allowed" } }, {
          allow: Object.keys(found.route.methods).join(", "),
        });
        return { response, ...(cardId ? { cardId } : {}) };
      }
      if (key?.readOnly && method !== "GET") throw new BoardError("forbidden", "This operator key is read-only");
      if (key && entry.key === false) throw new BoardError("forbidden", "Operator keys cannot do this");
      const body = method === "POST" || method === "PATCH" ? await readBody(request) : {};
      if (key && typeof entry.key === "function" && !entry.key(body)) throw new BoardError("forbidden", "Operator keys cannot do this");
      const result = await entry.call({ user: who, id: found.m!.id, url, body });
      // An id prefix (operators, FB-0013) is resolved inside the call: log the card it named.
      if (!cardId && found.route.prefix) cardId = cardIdOf(result);
      const response =
        entry.status === 204
          ? new Response(null, { status: 204, headers: HEADERS })
          : json(entry.status ?? 200, result, entry.cache ? { "cache-control": entry.cache } : {});
      return { response, ...(cardId ? { cardId } : {}) };
    } catch (error) {
      if (error instanceof BoardError) return { response: errorResponse(error), ...(cardId ? { cardId } : {}) };
      throw error;
    }
  }

  /** A request with `Authorization: Bearer fbk_...`. */
  async function keyed(request: Request, url: URL, segments: string[], method: Method, token: string): Promise<Response> {
    // Unknown, malformed, removed and expired keys are reported too (key: null
    // for the first three), so a leaked or guessed key shows up in the log.
    let key: OperatorKey | null = null;
    let status = 500;
    let cardId: string | undefined;
    try {
      key = operatorKeys.length === 0 ? null : await keyOf(token);
      if (!key || isExpired(key)) {
        status = 401;
        return badKey();
      }
      const space = request.headers.get(SPACE_HEADER) ?? "default";
      const user = keys.asOperator({ id: `key:${key.name}`, space });
      const result = await dispatch(request, url, segments, method, user, key);
      result.response.headers.set(KEY_EXPIRES_HEADER, new Date(Date.parse(key.expires)).toISOString().slice(0, 10));
      status = result.response.status;
      cardId = result.cardId;
      return result.response;
    } finally {
      if (onOperatorRequest) {
        const event = { key: key?.name ?? null, method, path: url.pathname, ...(cardId ? { cardId } : {}), status };
        keys.fire("onOperatorRequest", cardId, () => onOperatorRequest(event));
      }
    }
  }

  return async function handler(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const segments = url.pathname.split("/").filter(Boolean);
    const method = request.method.toUpperCase() as Method;

    // /sync: no user, bearer secret only.
    if (segments[segments.length - 1] === "sync") {
      if (!secret) return errorResponse(new BoardError("not_found", "Not found"));
      if (method !== "POST") return json(405, { error: { code: "invalid", message: "Method not allowed" } }, { allow: "POST" });
      const auth = request.headers.get("authorization") ?? "";
      const given = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      if (!sameSecret(given, secret)) return json(401, { error: { code: "unauthorized", message: "Unauthorized" } });
      return json(200, await api.sync());
    }

    const auth = request.headers.get("authorization") ?? "";
    if (auth.startsWith(KEY_SCHEME)) return keyed(request, url, segments, method, auth.slice(7));

    const signedIn = async (): Promise<BoardUser> => {
      const raw = await config.raw.getUser(request);
      if (!raw) throw new BoardError("unauthorized", "Sign in to use the board");
      // A user without an id is a host bug (an Auth.js session without user.id), not a signed-out user.
      if (typeof raw !== "object" || typeof raw.id !== "string" || raw.id === "") {
        if (!reportedNoId) {
          reportedNoId = true;
          safeReport(config.onError, new Error(NO_ID), "getUser");
        }
        throw new BoardError("unauthorized", "getUser returned no user id");
      }
      // A role claim such as operator: "true" would otherwise fail silently.
      if (raw.operator !== undefined && typeof raw.operator !== "boolean" && !reportedOperator) {
        reportedOperator = true;
        safeReport(config.onError, new Error(BAD_OPERATOR), "getUser");
      }
      return {
        id: raw.id,
        ...(raw.space === undefined ? {} : { space: raw.space }),
        ...(raw.operator === true ? { operator: true } : {}),
      };
    };
    return (await dispatch(request, url, segments, method, signedIn)).response;
  };
}
