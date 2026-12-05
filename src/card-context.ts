/**
 * Builds a new card's context (Bug context PRD): automatic values, the host
 * hook, the card's own values, minus what the user removed, fitted into the
 * server's limits. `client.ts` loads this module with `import()` on the first
 * card or preview, so viewers who only read and vote never download it.
 */
import type { BoardClientOptions } from "./client.js";
import { captured } from "./errors-capture.js";
import type { CardContext, CardKind } from "./types.js";

/**
 * An error message without what can identify a person or a session: query
 * strings and a path's hash go, email addresses become [email], and
 * token-like strings become [token]: JWTs (eyJ...), runs of 24+ letters,
 * digits and "+" with a letter after a digit, and 24+ hex characters. "-",
 * "_", "." and "/" end a run, so chunk names such as
 * "framework-2c79e2a64abdb08b" and identifiers stay readable.
 */
export const scrub = (line: string) =>
  line
    .replace(/(\/[^\s?#]*)#[^\s'"`)\]]*|\?[^\s'"`)\]]+/g, "$1")
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)*\.[a-z]{2,}/gi, "[email]")
    .replace(/eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}|(?=[a-z\d+]*\d[a-z\d+]*[a-z])[a-z\d+]{24,}=*|[\da-f]{24,}/gi, "[token]");

/**
 * Up to three captured errors younger than 10 minutes, newest first, as
 * `error1`..`error3`: "TypeError: x is undefined at app.js:12, 8s before".
 * The message is scrubbed before it is cut to 200 characters; the file name
 * is a build tool's, so it is kept as is.
 */
export function recentErrors(now = Date.now()): CardContext {
  const out: CardContext = {};
  captured
    .filter(([, , at]) => now - at < 6e5)
    .slice(-3)
    .reverse()
    .forEach(([m, f, at], i) => (out[`error${i + 1}`] = `${scrub(m).slice(0, 200)}${f}, ${Math.round((now - at) / 1e3)}s before`));
  return out;
}

type Options = Pick<BoardClientOptions, "context" | "appVersion" | "captureErrors" | "onError">;

/**
 * The host hook's values; nothing when it throws or takes over 500 ms. Either
 * goes to `onError` (default `console.error`) and the card is still sent.
 */
async function hook({ context: h, onError }: Options): Promise<CardContext | undefined> {
  if (typeof h != "function") return h || undefined;
  let timer;
  const late = {};
  try {
    const r = await Promise.race([h(), new Promise((r) => (timer = setTimeout(r, 500, late)))]);
    if (r !== late) return r as CardContext;
    throw new Error("The context hook took over 500 ms");
  } catch (error) {
    (onError ?? ((e) => console.error("feedback-board: context hook failed", e)))(error, { where: "context" });
  } finally {
    clearTimeout(timer);
  }
}

/** Drops lone surrogate halves (an emoji cut in two): Postgres refuses them in JSON. */
const wellFormed = (s: string) => s.replace(/[\ud800-\udbff][\udc00-\udfff]|[\ud800-\udfff]/g, (p) => (p.length > 1 ? p : ""));

/**
 * Automatic values, then the host hook's, then the card's own (later wins),
 * without the keys in `omit`, fitted into the server's limits: at most 20
 * keys and 500 characters per value, 4 KB as JSON. Drops automatic keys first
 * (the last added first), host keys last; skips empty values and keys or
 * values the server would refuse, so the server never rejects a card for its
 * context. With `shown` (what a form previewed), sends exactly that minus
 * `omit`: nothing is added or renumbered between preview and send.
 */
export async function contextFor(
  options: Options,
  kind: CardKind,
  input?: CardContext,
  omit: string[] = [],
  shown?: CardContext,
): Promise<CardContext> {
  const auto: CardContext = {};
  if (!shown && options.context !== false) {
    if (typeof location != "undefined") auto.page = location.pathname;
    if (options.appVersion) auto.appVersion = options.appVersion;
    if (kind == "bug" && typeof window != "undefined") {
      auto.browser = navigator.userAgent;
      auto.viewport = `${window.innerWidth}x${window.innerHeight}`;
      auto.language = navigator.language;
      if (options.captureErrors !== false) Object.assign(auto, recentErrors());
    }
  }
  const host: CardContext = shown ?? { ...(await hook(options)), ...input };
  const out: CardContext = {};
  for (const [k, v] of Object.entries({ ...auto, ...host })) {
    const value = v == null ? "" : wellFormed(String(v).trim().slice(0, 500));
    if (value && /^[a-zA-Z]\w{0,39}$/.test(k) && !omit.includes(k)) out[k] = value;
  }
  const order = Object.keys(out)
    .reverse()
    .sort((a, b) => +(a in host) - +(b in host));
  while (order.length > 20 || new TextEncoder().encode(JSON.stringify(out)).length > 4096) delete out[order.shift()!];
  return out;
}
