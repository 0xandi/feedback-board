import { describe, expect, it } from "vitest";

import { alice, bob, board, op, published, request } from "./helpers.js";

describe("handler", () => {
  it("serves every route with the api's JSON and no-store", async () => {
    const b = await board();
    const created = await request(b, "POST", "/cards", { user: alice, body: { kind: "feature", title: "Route card" } });
    expect(created.status).toBe(201);
    expect(created.headers.get("cache-control")).toBe("no-store");
    expect(created.headers.get("content-type")).toBe("application/json; charset=utf-8");
    const { card } = await created.json();

    const edited = await request(b, "PATCH", `/cards/${card.id}`, { user: alice, body: { title: "Route card 2" } });
    expect((await edited.json()).card.title).toBe("Route card 2");

    for (const [path, body] of [
      ["publish", { on: true }],
      ["stage", { stage: "planned" }],
      ["hide", { on: false }],
    ] as const) {
      const res = await request(b, "POST", `/cards/${card.id}/${path}`, { user: op, body });
      expect(res.status).toBe(200);
    }
    const voted = await request(b, "POST", `/cards/${card.id}/vote`, { user: bob, body: { on: true } });
    const viaApi = await b.api.list(bob, { kind: "feature" });
    expect((await voted.json()).card).toEqual(viaApi.cards[0]);
    const listed = await request(b, "GET", "/cards?kind=feature", { user: bob });
    expect(await listed.json()).toEqual(viaApi);

    const other = await published(b, alice, "Other card");
    const merged = await request(b, "POST", `/cards/${other.id}/merge`, { user: op, body: { into: card.id } });
    expect((await merged.json()).card).toMatchObject({ mergedInto: { id: card.id, title: "Route card 2", stage: "planned" }, stage: "planned" });
    const unmerged = await request(b, "POST", `/cards/${other.id}/unmerge`, { user: op, body: {} });
    expect((await unmerged.json()).card).toMatchObject({ mergedInto: null, stage: "received" });

    const { card: fresh } = await b.api.create(alice, { kind: "bug", title: "Delete me" });
    const deleted = await request(b, "DELETE", `/cards/${fresh.id}`, { user: alice });
    expect(deleted.status).toBe(204);
    expect(deleted.headers.get("cache-control")).toBe("no-store");
    expect(await deleted.text()).toBe("");
  });

  it("returns 401 without a user before any other check", async () => {
    const b = await board();
    for (const [method, path] of [["GET", "/cards?kind=feature"], ["GET", "/nope"], ["POST", "/cards"]] as const) {
      const res = await request(b, method, path, { body: method === "POST" ? "not json" : undefined });
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ error: { code: "unauthorized" } });
    }
  });

  it("a user without an id is 401 saying so, reported once per board through onError", async () => {
    const errors: [unknown, { where: string }][] = [];
    const users: unknown[] = [{ name: "Ada", email: "ada@example.com" }, { id: "" }, { id: 42 }, "ada"];
    let next = 0;
    const b = await board({ getUser: () => users[next++] as never, onError: (error, where) => void errors.push([error, where]) });
    for (let i = 0; i < users.length; i++) {
      const res = await request(b, "GET", "/cards?kind=feature");
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: { code: "unauthorized", message: "getUser returned no user id" } });
    }
    expect(errors).toHaveLength(1);
    expect(errors[0]![1]).toEqual({ where: "getUser" });
    expect(String(errors[0]![0])).toContain(
      "getUser returned a user without an id; with Auth.js, set session.user.id in the session callback",
    );
    // A second board reports again; null stays a plain "sign in", not reported.
    const again: unknown[] = [];
    const other = await board({ getUser: () => ({ id: "" }) as never, onError: (error) => void again.push(error) });
    await request(other, "GET", "/cards?kind=feature");
    expect(again).toHaveLength(1);
    const signedOut = await request(b, "GET", "/cards?kind=feature");
    expect((await signedOut.json()).error.message).toBe("Sign in to use the board");
    expect(errors).toHaveLength(1);
  });

  it("getUser's operator: true makes the user an operator of their own space, OR-ed with isOperator", async () => {
    const asked: unknown[] = [];
    const b = await board({
      getUser: (r) => {
        const id = r.headers.get("x-user");
        if (!id) return null;
        return { id, ...(r.headers.get("x-op") ? { operator: r.headers.get("x-op") === "1" } : {}) };
      },
      isOperator: (user) => {
        asked.push(user);
        return user.id === "op";
      },
    });
    const card = await published(b, alice, "Dark mode");
    const as = (id: string, flag?: "1" | "0") => ({ user: { id }, headers: flag ? { "x-op": flag } : {} });

    const listed = await request(b, "GET", "/cards?kind=feature", as("dana", "1"));
    expect((await listed.json()).info.operator).toBe(true);
    expect((await request(b, "GET", "/triage", as("dana", "1"))).status).toBe(200);
    expect((await request(b, "POST", `/cards/${card.id}/hide`, { ...as("dana", "1"), body: { on: true } })).status).toBe(200);
    // isOperator is not asked when the flag already says yes, and never sees the flag.
    expect(asked.some((u) => (u as { id: string }).id === "dana")).toBe(false);
    expect(asked.every((u) => !("operator" in (u as object)))).toBe(true);

    // false or missing: isOperator decides, as before.
    expect((await request(b, "GET", "/triage", as("dana", "0"))).status).toBe(403);
    expect((await request(b, "GET", "/triage", as("dana"))).status).toBe(403);
    expect((await request(b, "GET", "/triage", as("op", "0"))).status).toBe(200);
  });

  it("a non-boolean operator from getUser is no operator, reported once per board through onError", async () => {
    const errors: [unknown, { where: string }][] = [];
    const flags: unknown[] = ["true", 1, "true", false, true];
    let next = 0;
    const b = await board({
      getUser: () => ({ id: "dana", operator: flags[next++] }) as never,
      isOperator: () => false,
      onError: (error, where) => void errors.push([error, where]),
    });
    const statuses = [];
    for (let i = 0; i < flags.length; i++) statuses.push((await request(b, "GET", "/triage")).status);
    expect(statuses).toEqual([403, 403, 403, 403, 200]);
    expect(errors).toHaveLength(1);
    expect(errors[0]![1]).toEqual({ where: "getUser" });
    expect(String(errors[0]![0])).toContain("getUser returned an operator value that is not a boolean; only operator: true makes the user an operator");
  });

  it("operator: true covers only the user's own space when the api is called with another", async () => {
    const b = await board({ isOperator: () => false });
    const dana = { id: "dana", space: "acme", operator: true };
    expect((await b.api.triage(dana)).cards).toEqual([]);
    await expect(b.api.triage(dana, { space: "other" })).rejects.toMatchObject({ code: "forbidden" });
    const list = await b.api.list(dana, { kind: "feature", space: "other" });
    expect(list.info.operator).toBe(false);
  });

  it("returns 404 for unknown paths and malformed ids, 405 with Allow for wrong methods", async () => {
    const b = await board();
    expect((await request(b, "GET", "/nope", { user: alice })).status).toBe(404);
    expect((await request(b, "PATCH", "/cards/not-a-uuid", { user: alice, body: {} })).status).toBe(404);
    const wrong = await request(b, "PUT", "/cards", { user: alice });
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get("allow")).toBe("GET, POST");
  });

  it("returns 400 for bad bodies and a bad kind", async () => {
    const b = await board();
    const post = (body: string, headers: Record<string, string> = {}) =>
      request(b, "POST", "/cards", { user: alice, body, headers: { "content-type": "application/json", ...headers } });
    expect((await post("{nope")).status).toBe(400);
    expect((await post("[1]")).status).toBe(400);
    expect((await post(JSON.stringify({ kind: "feature", title: "x".repeat(70_000) }))).status).toBe(400);
    expect((await post(JSON.stringify({ kind: "feature", title: "Form post" }), { "content-type": "text/plain" })).status).toBe(400);
    const badKind = await request(b, "GET", "/cards?kind=idea", { user: alice });
    expect(badKind.status).toBe(400);
    expect(await badKind.json()).toMatchObject({ error: { code: "invalid", detail: { field: "kind" } } });
  });

  it("refuses a 1 MB chunked body without reading more than about 64 KB of it", async () => {
    const b = await board();
    const chunk = new TextEncoder().encode(" ".repeat(16 * 1024));
    let pulled = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (pulled >= 1024 * 1024) return controller.close();
          pulled += chunk.byteLength;
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const res = await b.handler(
      new Request("http://host.test/api/feedback/cards", {
        method: "POST",
        headers: { "x-user": alice.id, "content-type": "application/json" },
        body: stream,
        duplex: "half",
      } as RequestInit),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "invalid", message: "The request body is too large" } });
    expect(cancelled).toBe(true);
    // 64 KB plus the chunk that crossed the cap and what the runtime buffers ahead.
    expect(pulled).toBeLessThanOrEqual(64 * 1024 + 4 * chunk.byteLength);
  });

  it("refuses a content-length that is not a number", async () => {
    const b = await board();
    const res = await request(b, "POST", "/cards", {
      user: alice,
      body: { kind: "feature", title: "Odd length" },
      headers: { "content-length": "abc" },
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "invalid" } });
    expect((await b.api.list(alice, { kind: "feature" })).cards).toEqual([]);
  });

  it("reads a chunked body under the cap", async () => {
    const b = await board();
    const bytes = new TextEncoder().encode(JSON.stringify({ kind: "feature", title: "Chunked card" }));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 10));
        controller.enqueue(bytes.slice(10));
        controller.close();
      },
    });
    const res = await b.handler(
      new Request("http://host.test/api/feedback/cards", {
        method: "POST",
        headers: { "x-user": alice.id, "content-type": "application/json" },
        body: stream,
        duplex: "half",
      } as RequestInit),
    );
    expect(res.status).toBe(201);
    expect((await res.json()).card.title).toBe("Chunked card");
  });

  it("maps every BoardError code to its status", async () => {
    const b = await board({ limits: { cardsPerDay: 1, votesPerMinute: 1 } });
    const card = await published(b, bob, "Other's card");
    const { card: own } = await b.api.create(alice, { kind: "feature", title: "Own card" });
    await b.api.publish(op, own.id);

    expect((await request(b, "POST", `/cards/${own.id}/hide`, { user: alice, body: {} })).status).toBe(403);
    expect((await request(b, "PATCH", `/cards/${own.id}`, { user: alice, body: { title: "Too late" } })).status).toBe(409);
    expect((await request(b, "POST", "/cards", { user: alice, body: { kind: "feature", title: "Second" } })).status).toBe(422);
    await request(b, "POST", `/cards/${card.id}/vote`, { user: alice, body: { on: true } });
    const rate = await request(b, "POST", `/cards/${card.id}/vote`, { user: alice, body: { on: false } });
    expect(rate.status).toBe(429);
    expect(Number(rate.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await rate.json()).toMatchObject({ error: { code: "rate", message: expect.any(String), detail: { limit: "votesPerMinute" } } });
  });

  it("lets non-board errors reach the host", async () => {
    const b = await board({ getUser: () => { throw new Error("auth down"); } });
    await expect(request(b, "GET", "/cards?kind=feature")).rejects.toThrow("auth down");
  });

  it("guards /sync with the secret", async () => {
    const closed = await board();
    expect((await request(closed, "POST", "/sync")).status).toBe(404);
    const secret = "s".repeat(20);
    const b = await board({ syncSecret: secret });
    expect((await request(b, "GET", "/sync")).status).toBe(405);
    expect((await request(b, "POST", "/sync", { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    const ok = await request(b, "POST", "/sync", { headers: { authorization: `Bearer ${secret}` } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ran: false, reason: "no_tracker" });
  });
});
