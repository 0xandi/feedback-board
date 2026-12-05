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
 * An error line without what can identify a person or a session: URLs lose
 * their query string and hash, email addresses become [email], and
 * token-like strings (JWT-like a.b.c, 24+ base64 characters with a digit and
 * a letter, or 24+ hex characters) become [token]. `recentErrors` runs it on
 * every line it reads from the buffer, so the bug form, the card and the
 * tracker only ever see the scrubbed line.
 */
export const scrub = (line: string) =>
  line
    .replace(/(\/[^\s?#]*)[?#][^\s'"`)\]]*/g, "$1")
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)*\.[a-z]{2,}/gi, "[email]")
    .replace(/[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}|(?=[\w+-]*\d)(?=[\w+-]*[a-z])[\w+-]{24,}=*|[\da-f]{24,}/gi, "[token]");

/**
 * Up to three captured errors younger than 10 minutes, newest first, as
 * `error1`..`error3`: "TypeError: x is undefined at app.js:12, 8s before".
 */
export function recentErrors(now = Date.now()): CardContext {
  const out: CardContext = {};
  captured
    .filter(([, at]) => now - at < 6e5)
    .slice(-3)
    .reverse()
    .forEach(([m, at], i) => (out[`error${i + 1}`] = `${scrub(m)}, ${Math.round((now - at) / 1e3)}s before`));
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
