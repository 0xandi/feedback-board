/**
 * `board.handler(request)`: web-standard routing over `api`. Routes match the
 * trailing path segments, so the host mounts it under any base path (Next:
 * `app/api/feedback/[...path]/route.ts` exporting GET, POST, PATCH and DELETE).
 * Errors that are not a BoardError are not caught: the host framework logs
 * them and answers 500, so host error tracking keeps working.
 */
import type { BoardApi } from "./board.js";
import type { ResolvedConfig } from "./config.js";
import { BoardError, STATUS } from "./errors.js";
import type { BoardUser, CardKind, Stage } from "./types.js";

const MAX_BODY = 64 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Method = "GET" | "POST" | "PATCH" | "DELETE";
type Body = Record<string, unknown>;
type Call = (ctx: { user: BoardUser; id: string; url: URL; body: Body }) => Promise<unknown>;

interface Route {
  /** Trailing segments; ":id" is a card id. */
  path: string[];
  methods: Partial<Record<Method, { call: Call; status?: number; cache?: string }>>;
}

/** The route table, exported for the release pipeline's contract snapshot. */
export function routes(api: BoardApi, options: { changelog?: boolean } = {}): Route[] {
  return [
    {
      path: ["cards"],
      methods: {
        GET: { call: ({ user, url }) => api.list(user, { kind: url.searchParams.get("kind") as CardKind }) },
        POST: { call: ({ user, body }) => api.create(user, body as never), status: 201 },
      },
    },
    {
      path: ["cards", ":id"],
      methods: {
        PATCH: { call: ({ user, id, body }) => api.edit(user, id, body) },
        DELETE: { call: ({ user, id }) => api.remove(user, id), status: 204 },
      },
    },
    { path: ["cards", ":id", "vote"], methods: { POST: { call: ({ user, id, body }) => api.vote(user, id, body.on as boolean) } } },
    { path: ["cards", ":id", "hide"], methods: { POST: { call: ({ user, id, body }) => api.hide(user, id, body.on as boolean | undefined) } } },
    { path: ["cards", ":id", "publish"], methods: { POST: { call: ({ user, id, body }) => api.publish(user, id, body) } } },
    { path: ["cards", ":id", "stage"], methods: { POST: { call: ({ user, id, body }) => api.setStage(user, id, body.stage as Stage) } } },
    {
      path: ["cards", ":id", "duplicate"],
      methods: { POST: { call: ({ user, id, body }) => api.markDuplicate(user, id, body.of as string | null) } },
    },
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

/** Public route list (method and path) for documentation and contract snapshots. */
export const ROUTE_TABLE: readonly string[] = [
  "GET /cards",
  "POST /cards",
  "PATCH /cards/:id",
  "DELETE /cards/:id",
  "POST /cards/:id/vote",
  "POST /cards/:id/hide",
  "POST /cards/:id/publish",
  "POST /cards/:id/stage",
  "POST /cards/:id/duplicate",
  "GET /similar",
  "GET /updates",
  "POST /updates/seen",
  "GET /changelog",
  "POST /sync",
];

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
      if (!UUID.test(got)) return null;
      id = got;
    } else if (want !== got) return null;
  }
  return { id };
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

async function readBody(request: Request): Promise<Body> {
  const type = request.headers.get("content-type") ?? "";
  if (!/^application\/json\b/i.test(type)) throw new BoardError("invalid", "Send JSON with content-type: application/json");
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > MAX_BODY) throw new BoardError("invalid", "The request body is too large");
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY) throw new BoardError("invalid", "The request body is too large");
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

export function createHandler({ api, config }: { api: BoardApi; config: ResolvedConfig }) {
  const table = routes(api, { changelog: config.raw.changelog !== undefined });
  const secret = config.raw.syncSecret;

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

    try {
      const raw = await config.raw.getUser(request);
      if (!raw) throw new BoardError("unauthorized", "Sign in to use the board");
      const user: BoardUser = { id: raw.id, ...(raw.space === undefined ? {} : { space: raw.space }) };

      const found = table.map((route) => ({ route, m: match(route, segments) })).find((r) => r.m !== null);
      if (!found) throw new BoardError("not_found", "Not found");
      const entry = found.route.methods[method];
      if (!entry) {
        return json(405, { error: { code: "invalid", message: "Method not allowed" } }, {
          allow: Object.keys(found.route.methods).join(", "),
        });
      }
      const body = method === "POST" || method === "PATCH" ? await readBody(request) : {};
      const result = await entry.call({ user, id: found.m!.id, url, body });
      if (entry.status === 204) return new Response(null, { status: 204, headers: HEADERS });
      return json(entry.status ?? 200, result, entry.cache ? { "cache-control": entry.cache } : {});
    } catch (error) {
      if (error instanceof BoardError) return errorResponse(error);
      throw error;
    }
  };
}
