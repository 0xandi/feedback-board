/**
 * The recent-errors ring buffer of bug context (Bug context PRD). One pair of
 * listeners per page (`error`, `unhandledrejection`), however many clients
 * call `captureErrors()`; a no-op where there is no `addEventListener`
 * (Node, server rendering). Keeps message (200 characters), file name and
 * line only: never stack traces, console output or request data. Small on
 * purpose: it counts toward the `/client` size budget.
 */
import type { CardContext } from "./types.js";

/** The last 5 errors: "<message> at <file>:<line>" and when it happened. */
let buffer: [string, number][] | undefined;

/** Starts listening, once per page. */
export function captureErrors(): void {
  if (buffer || typeof addEventListener != "function") return;
  const b: [string, number][] = (buffer = []);
  const add = (message: unknown, file?: string, line?: number) => {
    const m = String(message ?? "").replace(/^Uncaught /, "").slice(0, 200);
    // "Script error." is all a browser tells about another origin's script. The file
    // loses its origin, path, query and hash.
    if (m && !/^Script error\.?$/.test(m) && b.push([file ? `${m} at ${file.split(/[?#]/)[0]!.split("/").pop()}:${line}` : m, Date.now()]) > 5) {
      b.shift();
    }
  };
  addEventListener("error", (e) => add(e.message, e.filename, e.lineno));
  addEventListener("unhandledrejection", ({ reason: r }) => add(r instanceof Error ? `${r.name}: ${r.message}` : r));
}

/**
 * Up to three captured errors younger than 10 minutes, newest first, as
 * `error1`..`error3`: "TypeError: x is undefined at app.js:12, 8s before".
 */
export function recentErrors(now = Date.now()): CardContext {
  const out: CardContext = {};
  buffer
    ?.filter(([, at]) => now - at < 6e5)
    .slice(-3)
    .reverse()
    .forEach(([m, at], i) => (out[`error${i + 1}`] = `${m}, ${Math.round((now - at) / 1e3)}s before`));
  return out;
}
