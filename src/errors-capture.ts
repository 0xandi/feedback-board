/**
 * The recent-errors ring buffer of bug context (Bug context PRD). One pair of
 * listeners per page (`error`, `unhandledrejection`), however many clients
 * call `captureErrors()`; a no-op where there is no `addEventListener`
 * (Node, server rendering). Keeps message (200 characters), file name and
 * line only: never stack traces, console output or request data. Small on
 * purpose: it counts toward the `/client` size budget. `recentErrors` in
 * `card-context.ts` reads the buffer when a bug report is written.
 */
/** The last 5 errors: "<message> at <file>:<line>" and when it happened (`Date.now()`). */
export const captured: [string, number][] = [];
let listening = false;

/** Starts listening, once per page. */
export function captureErrors(): void {
  if (listening || typeof addEventListener != "function") return;
  listening = true;
  const add = (message: unknown, file?: string, line?: number) => {
    const m = String(message ?? "").replace(/^Uncaught /, "").slice(0, 200);
    // "Script error." is all a browser tells about another origin's script. The file
    // loses its origin, path, query and hash.
    if (m && !/^Script error\.?$/.test(m) && captured.push([file ? `${m} at ${file.split(/[?#]/)[0]!.split("/").pop()}:${line}` : m, Date.now()]) > 5) {
      captured.shift();
    }
  };
  addEventListener("error", (e) => add(e.message, e.filename, e.lineno));
  addEventListener("unhandledrejection", ({ reason: r }) => add(r instanceof Error ? `${r.name}: ${r.message}` : r));
}
