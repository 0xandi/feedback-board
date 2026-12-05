// @vitest-environment happy-dom
/**
 * The recent-errors ring buffer of bug context: what a bug report carries
 * after errors on the page. Each test loads a fresh module (one buffer per page).
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { card, deferredFetch } from "./client-fakes.js";

async function fresh() {
  vi.resetModules();
  const { captureErrors } = await import("../src/errors-capture.js");
  const { recentErrors } = await import("../src/card-context.js");
  const { createBoardClient } = await import("../src/client.js");
  return { captureErrors, recentErrors, createBoardClient };
}

const fire = (message: string, filename = "https://app.test/assets/app.js?v=3#x", lineno = 12) =>
  window.dispatchEvent(new ErrorEvent("error", { message, filename, lineno }));
const reject = (reason: unknown) => {
  const e = new Event("unhandledrejection") as Event & { reason: unknown };
  e.reason = reason;
  window.dispatchEvent(e);
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("recent errors", () => {
  it("keeps the newest three as error1..error3 with file, line and age, newest first", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-02T10:00:00Z"), toFake: ["Date"] });
    const { captureErrors, recentErrors } = await fresh();
    captureErrors();
    fire("Uncaught TypeError: x is undefined");
    vi.setSystemTime(Date.now() + 2000);
    fire("RangeError: too deep", "/main.js", 40);
    vi.setSystemTime(Date.now() + 1000);
    reject(new TypeError("fetch failed"));
    vi.setSystemTime(Date.now() + 5000);
    expect(recentErrors()).toEqual({
      error1: "TypeError: fetch failed, 5s before",
      error2: "RangeError: too deep at main.js:40, 6s before",
      error3: "TypeError: x is undefined at app.js:12, 8s before",
    });
    reject("plain reason");
    expect(recentErrors().error1).toBe("plain reason, 0s before");
  });

  it("keeps at most 5 entries, cuts messages at 200 characters and skips other origins' script errors and empty ones", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-02T10:00:00Z"), toFake: ["Date"] });
    const { captureErrors, recentErrors } = await fresh();
    captureErrors();
    for (let i = 1; i <= 6; i++) fire(`Error ${i}`);
    fire("Script error.", "", 0);
    fire("", "", 0);
    reject(undefined);
    expect(Object.values(recentErrors())).toEqual(["Error 6 at app.js:12, 0s before", "Error 5 at app.js:12, 0s before", "Error 4 at app.js:12, 0s before"]);
    fire("y".repeat(300), "", 0);
    expect(recentErrors().error1).toBe(`${"y".repeat(200)}, 0s before`);
  });

  it("scrubs emails, URL queries and hashes and token-like strings before a line leaves the buffer", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-02T10:00:00Z"), toFake: ["Date"] });
    const { captureErrors, recentErrors } = await fresh();
    captureErrors();
    const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    fire("TypeError: Failed to fetch https://api.example.com/users?email=jane.doe@example.com&token=abc#settings", "https://app.test/assets/app.js?v=3#x");
    fire(`Error: request with Bearer ${jwt} was refused`, "/main.js", 7);
    fire("Error: No account for jane.doe+test@Example.co.uk", "/main.js", 9);
    expect(recentErrors()).toEqual({
      error1: "Error: No account for [email] at main.js:9, 0s before",
      error2: "Error: request with Bearer [token] was refused at main.js:7, 0s before",
      error3: "TypeError: Failed to fetch https://api.example.com/users at app.js:12, 0s before",
    });
    fire("Error: session 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08 expired", "", 0);
    fire("Error: key tok_9fQ2xLmZ7cVb3NpK8rTy4WdH1sJe rejected (GET /api/feedback/cards?kind=bug)", "", 0);
    fire("ChunkLoadError: Loading chunk 123 failed. (missing: https://app.test/_next/static/chunks/page-3d1e2f4a.js?dpl=x)", "https://app.test/_next/static/chunks/aGVsbG8gd29ybGQgdGhpcyBpcyBsb25n1.js", 3);
    expect(Object.values(recentErrors())).toEqual([
      "ChunkLoadError: Loading chunk 123 failed. (missing: https://app.test/_next/static/chunks/page-3d1e2f4a.js) at [token].js:3, 0s before",
      "Error: key [token] rejected (GET /api/feedback/cards), 0s before",
      "Error: session [token] expired, 0s before",
    ]);
  });

  it("scrub leaves ordinary messages alone", async () => {
    const { scrub } = await import("../src/card-context.js");
    for (const line of [
      "TypeError: Cannot read properties of undefined (reading 'getBoundingClientRect') at app.js:12",
      "Error: net::ERR_INTERNET_DISCONNECTED",
      "Error: react-dom@18.3.1 failed to hydrate. What now?",
      "RangeError: Maximum call stack size exceeded at chunk-3f2a1b4c.js:1",
    ]) {
      expect(scrub(line)).toBe(line);
    }
  });

  it("leaves out errors older than 10 minutes", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-02T10:00:00Z"), toFake: ["Date"] });
    const { captureErrors, recentErrors } = await fresh();
    captureErrors();
    fire("Old error");
    vi.setSystemTime(Date.now() + 9 * 60_000);
    fire("New error");
    vi.setSystemTime(Date.now() + 61_000 + 1);
    expect(recentErrors()).toEqual({ error1: "New error at app.js:12, 61s before" });
  });

  it("installs one pair of listeners for several clients", async () => {
    const { createBoardClient } = await fresh();
    const spy = vi.spyOn(window, "addEventListener");
    const before = spy.mock.calls.length;
    createBoardClient({ baseUrl: "/a" });
    createBoardClient({ baseUrl: "/b" });
    createBoardClient({ baseUrl: "/c", captureErrors: false });
    expect(spy.mock.calls.slice(before).map((c) => c[0])).toEqual(["error", "unhandledrejection"]);
  });

  it("sends errors with bug reports only, and none with captureErrors: false", async () => {
    const { createBoardClient } = await fresh();
    const send = async (kind: "feature" | "bug", captureErrors?: boolean) => {
      const f = deferredFetch();
      const client = createBoardClient({ baseUrl: "/api", fetch: f.fn, ...(captureErrors === undefined ? {} : { captureErrors }) });
      fire("TypeError: x is undefined");
      const p = client.create({ kind, title: "Something broke" });
      await vi.waitFor(() => expect(f.calls).toHaveLength(1));
      f.calls[0]!.reply(201, { card: card({ kind }) });
      await p;
      return f.calls[0]!.body.context as Record<string, string>;
    };
    expect((await send("bug")).error1).toMatch(/^TypeError: x is undefined at app\.js:12, \d+s before$/);
    expect(Object.keys(await send("feature")).some((k) => k.startsWith("error"))).toBe(false);
    expect(Object.keys(await send("bug", false)).some((k) => k.startsWith("error"))).toBe(false);
  });
});
