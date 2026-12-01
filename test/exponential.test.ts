import { describe, expect, it } from "vitest";

import { TrackerBusyError } from "../src/index.js";
import { exponential, stageOf } from "../src/trackers/exponential.js";

function fakeFetch(respond: (url: string, body: any) => { status?: number; json: unknown }) {
  const calls: { url: string; body: any }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url, body });
    const { status = 200, json } = respond(url, body);
    return new Response(JSON.stringify(json), { status });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const card = { kind: "feature" as const, title: "Dark mode", body: "Please", fillMs: 1000 };

describe("exponential tracker", () => {
  it("submits mapped fields to the form intake and returns the insight ref", async () => {
    const { fn, calls } = fakeFetch(() => ({ json: { ok: true, insightRef: "ins1.sig" } }));
    const tracker = exponential({
      baseUrl: "https://exp.test/",
      formSlug: "board",
      fields: { title: "title", body: "details" },
      fetch: fn,
    });

    expect(await tracker.submit(card)).toEqual({ ref: "ins1.sig" });
    expect(calls[0]).toEqual({
      url: "https://exp.test/api/forms/board/submit",
      body: { data: { title: "Dark mode", details: "Please" }, honeypot: "", elapsedMs: 3000 },
    });
  });

  it("prefixes bug titles when the form has no kind field, and fills it when it has", async () => {
    const { fn, calls } = fakeFetch(() => ({ json: { ok: true, insightRef: "r" } }));
    const bug = { ...card, kind: "bug" as const };
    await exponential({ baseUrl: "https://e", formSlug: "f", fields: { title: "t" }, fetch: fn }).submit(bug);
    await exponential({ baseUrl: "https://e", formSlug: "f", fields: { title: "t", kind: "k" }, fetch: fn }).submit(bug);

    expect(calls[0]!.body.data).toEqual({ t: "[Bug] Dark mode" });
    expect(calls[1]!.body.data).toEqual({ t: "Dark mode", k: "bug" });
  });

  it("fails clearly when the form has not opted in to status", async () => {
    const { fn } = fakeFetch(() => ({ json: { ok: true, confirmationMessage: null } }));
    const tracker = exponential({ baseUrl: "https://e", formSlug: "f", fields: { title: "t" }, fetch: fn });
    await expect(tracker.submit(card)).rejects.toThrow(/insightRef/);
  });

  it("turns HTTP 429 into TrackerBusyError", async () => {
    const { fn } = fakeFetch(() => ({ status: 429, json: { ok: false } }));
    const tracker = exponential({ baseUrl: "https://e", formSlug: "f", fields: { title: "t" }, fetch: fn });
    await expect(tracker.submit(card)).rejects.toBeInstanceOf(TrackerBusyError);
  });

  it("reads statuses and maps them to stages", async () => {
    const { fn, calls } = fakeFetch(() => ({
      json: {
        ok: true,
        insights: [
          { ref: "a", status: "LINKED", published: true, parked: false, duplicate: false, featureStatuses: ["IN_PROGRESS"] },
        ],
      },
    }));
    const tracker = exponential({ baseUrl: "https://e", formSlug: "f", fields: { title: "t" }, fetch: fn });
    const states = await tracker.statuses(["a", "b"]);

    expect(calls[0]).toEqual({ url: "https://e/api/forms/f/insights/status", body: { refs: ["a", "b"] } });
    expect(states).toEqual(new Map([["a", { stage: "in_progress", published: true }]]));
  });

  it.each([
    [{ status: "INBOX", featureStatuses: [] }, "received"],
    [{ status: "TRIAGED", featureStatuses: [] }, "reviewing"],
    [{ status: "LINKED", featureStatuses: ["IDEA"] }, "planned"],
    [{ status: "LINKED", featureStatuses: ["IDEA", "IN_PROGRESS"] }, "in_progress"],
    [{ status: "LINKED", featureStatuses: ["SHIPPED", "IDEA"] }, "done"],
    [{ status: "DISMISSED", featureStatuses: ["SHIPPED"] }, "closed"],
  ])("maps %o to %s", (insight, stage) => {
    expect(stageOf({ ref: "r", published: false, parked: false, duplicate: false, ...insight })).toBe(stage);
  });
});
