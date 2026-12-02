import { vi } from "vitest";

import type { Card, ListInfo } from "../src/types.js";

export interface FakeCall {
  method: string;
  url: string;
  body: any;
  headers: Record<string, string>;
  credentials: RequestCredentials | undefined;
  signal: AbortSignal | undefined;
  /** Answers this call. */
  reply(status: number, json?: unknown, headers?: Record<string, string>): void;
  /** Rejects this call like a network failure. */
  fail(): void;
  done: boolean;
}

/**
 * A fetch whose calls stay pending until the test answers them, so tests can
 * look at the optimistic snapshot before the server responds.
 */
export function deferredFetch() {
  const calls: FakeCall[] = [];
  const fn = ((url: string, init: RequestInit = {}) =>
    new Promise<Response>((resolve, reject) => {
      const call: FakeCall = {
        method: init.method ?? "GET",
        url,
        body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
        headers: { ...(init.headers as Record<string, string> | undefined) },
        credentials: init.credentials,
        signal: init.signal ?? undefined,
        done: false,
        reply(status, json, headers = {}) {
          call.done = true;
          const text = json === undefined ? null : typeof json === "string" ? json : JSON.stringify(json);
          resolve(new Response(status === 204 ? null : text, { status, headers }));
        },
        fail() {
          call.done = true;
          reject(new TypeError("fetch failed"));
        },
      };
      init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      calls.push(call);
    })) as unknown as typeof fetch;
  /** The oldest call not yet answered. */
  const next = () => {
    const call = calls.find((c) => !c.done);
    if (!call) throw new Error("no pending call");
    return call;
  };
  /** Like `next`, but waits for the call: `create` sends after building the card's context. */
  const sent = () => vi.waitFor(next);
  return { fn, calls, next, sent };
}

/** Lets resolved promises run (fetch answers, then `.json()`). */
export const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

let n = 0;
export function card(extra: Partial<Card> = {}): Card {
  n++;
  const id = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  return {
    id,
    kind: "feature",
    title: `Card ${n}`,
    body: "",
    locale: "en",
    stage: "received",
    stageChangedAt: "2026-12-01T10:00:00.000Z",
    published: true,
    mergedInto: null,
    author: "user",
    voters: 0,
    weight: 0,
    votedByMe: false,
    mine: false,
    editable: false,
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    ...extra,
  };
}

export const info: ListInfo = {
  operator: false,
  tracker: false,
  kinds: ["feature", "bug"],
  tabs: ["feature", "bug", "changelog"],
  visibility: { feature: "public", bug: "public" },
  showAuthors: false,
  titleMax: 120,
  bodyMax: 4000,
};
