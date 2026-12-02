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
 * Up to three captured errors younger than 10 minutes, newest first, as
 * `error1`..`error3`: "TypeError: x is undefined at app.js:12, 8s before".
 */
export function recentErrors(now = Date.now()): CardContext {
  const out: CardContext = {};
  captured
    .filter(([, at]) => now - at < 6e5)
    .slice(-3)
    .reverse()
    .forEach(([m, at], i) => (out[`error${i + 1}`] = `${m}, ${Math.round((now - at) / 1e3)}s before`));
  return out;
}

/** The host hook's values; nothing when it throws or takes over 500 ms. */
async function hook(h: BoardClientOptions["context"]): Promise<CardContext | undefined> {
  if (typeof h != "function") return h || undefined;
  let timer;
  try {
    return await Promise.race([h(), new Promise<undefined>((r) => (timer = setTimeout(r, 500)))]);
  } catch {
    // A broken hook never blocks a card.
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Automatic values, then the host hook's, then the card's own (later wins),
 * without the keys in `omit`, fitted into the server's limits: at most 20
 * keys and 500 characters per value, 4 KB as JSON. Drops automatic keys first
 * (the last added first), host keys last; skips empty values and keys or
 * values the server would refuse, so the server never rejects a card for its
 * context.
 */
export async function contextFor(
  options: Pick<BoardClientOptions, "context" | "appVersion" | "captureErrors">,
  kind: CardKind,
  input?: CardContext,
  omit: string[] = [],
): Promise<CardContext> {
  const auto: CardContext = {};
  if (options.context !== false) {
    if (typeof location != "undefined") auto.page = location.pathname;
    if (options.appVersion) auto.appVersion = options.appVersion;
    if (kind == "bug" && typeof window != "undefined") {
      auto.browser = navigator.userAgent;
      auto.viewport = `${window.innerWidth}x${window.innerHeight}`;
      auto.language = navigator.language;
      if (options.captureErrors !== false) Object.assign(auto, recentErrors());
    }
  }
  const host: CardContext = { ...(await hook(options.context)), ...input };
  const out: CardContext = {};
  for (const [k, v] of Object.entries({ ...auto, ...host })) {
    const value = v == null ? "" : String(v).trim().slice(0, 500);
    if (value && /^[a-zA-Z]\w{0,39}$/.test(k) && !omit.includes(k)) out[k] = value;
  }
  const order = Object.keys(out)
    .reverse()
    .sort((a, b) => +(a in host) - +(b in host));
  while (order.length > 20 || new TextEncoder().encode(JSON.stringify(out)).length > 4096) delete out[order.shift()!];
  return out;
}
