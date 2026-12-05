import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { parseOperatorKeys, type OperatorRequest } from "../src/index.js";
import { createKey, hashKey, KEY_FORMAT } from "../src/keys.js";
import { alice, board, inDays, make, op, operatorKey as newKey, published, request, S, sql } from "./helpers.js";

const bearer = (key: string, extra: Record<string, string> = {}) => ({ headers: { authorization: `Bearer ${key}`, ...extra } });

describe("operator keys", () => {
  it("are fbk_ plus 43 base64url characters and hash to hex SHA-256", async () => {
    const key = createKey();
    expect(key).toMatch(KEY_FORMAT);
    expect(key).toMatch(/^fbk_[A-Za-z0-9_-]{43}$/);
    expect(createKey()).not.toBe(key);
    expect(await hashKey(key)).toBe(createHash("sha256").update(key).digest("hex"));
  });

  it("parseOperatorKeys reads name:sha256:expires[:ro] entries separated by commas", () => {
    const sha = "a".repeat(64);
    expect(parseOperatorKeys(undefined)).toEqual([]);
    expect(parseOperatorKeys(" ")).toEqual([]);
    expect(parseOperatorKeys(`agent:${sha}:2027-03-01:ro, ci:${sha}:2027-03-01T12:00:00Z,`)).toEqual([
      { name: "agent", sha256: sha, expires: "2027-03-01", readOnly: true },
      { name: "ci", sha256: sha, expires: "2027-03-01T12:00:00Z" },
    ]);
    expect(() => parseOperatorKeys(`agent:${sha}`)).toThrow(/entry 1 must look like name:sha256:expires/);
  });

  it("createBoard validates names, hashes and expiry", async () => {
    const sha = "b".repeat(64);
    const ok = { name: "agent", sha256: sha.toUpperCase(), expires: inDays(10) };
    expect(() => make({ operatorKeys: [ok] })).not.toThrow();
    const bad: [unknown, RegExp][] = [
      ["nope", /must be an array/],
      [[{ ...ok, name: "Agent" }], /name must match/],
      [[ok, ok], /used twice/],
      [[{ ...ok, sha256: "abc" }], /64 hex/],
      [[{ ...ok, expires: "soon" }], /ISO date/],
      [[{ ...ok, expires: "2027-02-30" }], /ISO date/],
      [[{ ...ok, expires: "2027-02-30T10:00:00Z" }], /ISO date/],
      [[{ ...ok, expires: inDays(400) }], /more than one year ahead/],
      [[{ ...ok, readOnly: "yes" }], /readOnly must be true or false/],
    ];
    for (const [operatorKeys, error] of bad) expect(() => make({ operatorKeys } as never)).toThrow(error);
    expect(() => make({ onOperatorRequest: "log" } as never)).toThrow(/onOperatorRequest/);
    expect(() => make({ limits: { operatorKeyRequestsPerMinute: 0 } })).toThrow(/operatorKeyRequestsPerMinute/);
  });
});

describe("handler with operator keys", () => {
  it("refuses a key when none are configured; cookie operators work as before", async () => {
    const seen: OperatorRequest[] = [];
    const b = await board({ onOperatorRequest: (event) => void seen.push(event) });
    const card = await published(b, alice, "Dark mode");
    const res = await request(b, "GET", "/cards?kind=feature", bearer(createKey()));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: { code: "unauthorized", message: "The operator key is not valid" } });
    await vi.waitFor(() => expect(seen).toEqual([{ key: null, method: "GET", path: "/api/feedback/cards", status: 401 }]));
    expect((await request(b, "POST", `/cards/${card.id}/hide`, { user: op, body: {} })).status).toBe(200);
    expect((await request(b, "GET", "/triage", { user: alice })).status).toBe(403);
  });

  it("a valid key acts as an operator in the space of its header", async () => {
    const { key, entry } = await newKey("agent");
    const b = await board({ operatorKeys: [entry], isOperator: () => false });
    const { card } = await b.api.create(alice, { kind: "feature", title: "Dark mode" });
    const { card: other } = await b.api.create({ id: "dora", space: "acme" }, { kind: "bug", title: "Login fails" });

    const listed = await request(b, "GET", "/cards?kind=feature", bearer(key));
    expect(listed.status).toBe(200);
    expect((await listed.json()).info.operator).toBe(true);
    const hidden = await request(b, "POST", `/cards/${card.id}/hide`, { ...bearer(key), body: { on: true } });
    expect(hidden.status).toBe(200);
    expect((await hidden.json()).card).toMatchObject({ id: card.id, hidden: true });

    expect((await request(b, "GET", `/cards/${other.id}`, bearer(key))).status).toBe(404);
    const acme = await request(b, "GET", `/cards/${other.id}`, bearer(key, { "x-feedback-board-space": "acme" }));
    expect((await acme.json()).card).toMatchObject({ id: other.id, title: "Login fails" });
  });

  it("an expired, unknown or malformed key gets 401 with the same message", async () => {
    const valid = await newKey("agent");
    const old = await newKey("old", { expires: inDays(-1) });
    const b = await board({ operatorKeys: [valid.entry, old.entry] });
    const answers = [];
    for (const key of [old.key, createKey(), "fbk_short", `${valid.key}x`]) {
      const res = await request(b, "GET", "/triage", bearer(key));
      answers.push([res.status, await res.json()]);
    }
    for (const answer of answers) expect(answer).toEqual(answers[0]);
    expect(answers[0]![0]).toBe(401);
    expect((await request(b, "GET", "/triage", bearer(valid.key))).status).toBe(200);
  });

  it("every answer to a valid key carries its expiry date; invalid keys and cookie users get none", async () => {
    const { key, entry } = await newKey("agent", { readOnly: true });
    const late = await newKey("late", { expires: `${inDays(5)}T22:30:00-02:00` });
    const b = await board({ operatorKeys: [entry, late.entry] });
    const ok = await request(b, "GET", "/triage", bearer(key));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("x-feedback-board-key-expires")).toBe(entry.expires);
    // Errors too: a read-only key writing, an unknown card.
    const refused = await request(b, "POST", "/cards", { ...bearer(key), body: { kind: "feature", title: "Dark mode", asTeam: true } });
    expect(refused.status).toBe(403);
    expect(refused.headers.get("x-feedback-board-key-expires")).toBe(entry.expires);
    const missing = await request(b, "GET", "/cards/00000000-0000-0000-0000-000000000000", bearer(key));
    expect(missing.status).toBe(404);
    expect(missing.headers.get("x-feedback-board-key-expires")).toBe(entry.expires);
    // A date-time expiry gives the UTC date it stops working.
    const res = await request(b, "GET", "/triage", bearer(late.key));
    expect(res.headers.get("x-feedback-board-key-expires")).toBe(inDays(6));

    expect((await request(b, "GET", "/triage", bearer(createKey()))).headers.get("x-feedback-board-key-expires")).toBeNull();
    expect((await request(b, "GET", "/triage", { user: op })).headers.get("x-feedback-board-key-expires")).toBeNull();
  });

  it("a host user whose id looks like a key user is not an operator", async () => {
    const { entry } = await newKey("agent");
    const b = await board({ operatorKeys: [entry] });
    expect((await request(b, "GET", "/triage", { user: { id: "key:agent" } })).status).toBe(403);
  });

  it("a read-only key reads but gets 403 on any write", async () => {
    const { key, entry } = await newKey("reader", { readOnly: true });
    const b = await board({ operatorKeys: [entry] });
    const { card } = await b.api.create(alice, { kind: "feature", title: "Dark mode" });
    expect((await request(b, "GET", "/triage", bearer(key))).status).toBe(200);
    expect((await request(b, "GET", `/cards/${card.id}`, bearer(key))).status).toBe(200);
    for (const [method, path, body] of [
      ["POST", `/cards/${card.id}/hide`, {}],
      ["POST", `/cards/${card.id}/publish`, {}],
      ["POST", "/cards", { kind: "feature", title: "From a key" }],
      ["PATCH", `/cards/${card.id}`, { title: "Changed" }],
    ] as const) {
      const res = await request(b, method, path, { ...bearer(key), body });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: { code: "forbidden", message: "This operator key is read-only" } });
    }
    expect((await b.api.get(op, card.id)).card).toMatchObject({ hidden: false, published: false });
  });

  it("no delete route and not /sync accepts a key", async () => {
    const { key, entry } = await newKey("agent");
    const b = await board({ operatorKeys: [entry], syncSecret: "s".repeat(32) });
    const { card } = await b.api.create(alice, { kind: "feature", title: "Dark mode" });
    const res = await request(b, "DELETE", `/cards/${card.id}`, bearer(key));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: "forbidden", message: "Operator keys cannot do this" } });
    expect((await b.api.get(op, card.id)).card.id).toBe(card.id);
    expect((await request(b, "POST", "/sync", bearer(key))).status).toBe(401);
  });

  it("keys neither vote nor create user cards; a read-only key still gets the read-only answer", async () => {
    const { key, entry } = await newKey("agent");
    const reader = await newKey("reader", { readOnly: true });
    const b = await board({ operatorKeys: [entry, reader.entry] });
    const { card } = await b.api.create(alice, { kind: "feature", title: "Dark mode" });
    for (const [path, body] of [
      [`/cards/${card.id}/vote`, { on: true }],
      ["/cards", { kind: "feature", title: "Made by key" }],
    ] as const) {
      const res = await request(b, "POST", path, { ...bearer(key), body });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: { code: "forbidden", message: "Operator keys cannot do this" } });
      const ro = await request(b, "POST", path, { ...bearer(reader.key), body });
      expect(await ro.json()).toMatchObject({ error: { code: "forbidden", message: "This operator key is read-only" } });
    }
    expect((await b.api.get(op, card.id)).card.voters).toBe(0);
    const triage = await (await request(b, "GET", "/triage", bearer(key))).json();
    expect(triage.cards.map((c: { title: string }) => c.title)).toEqual(["Dark mode"]);
  });

  it("a key writes and edits team cards, merges and unmerges; a read-only key does none of it (FB-0014)", async () => {
    const { key, entry } = await newKey("agent");
    const reader = await newKey("reader", { readOnly: true });
    const b = await board({ operatorKeys: [entry, reader.entry] });
    const { card: dup } = await b.api.create(alice, { kind: "feature", title: "Night theme" });

    const created = await request(b, "POST", "/cards", { ...bearer(key), body: { kind: "feature", title: "Dark mode", asTeam: true } });
    expect(created.status).toBe(201);
    const team = (await created.json()).card;
    expect(team).toMatchObject({ author: "team", published: true });
    const edited = await request(b, "PATCH", `/cards/${team.id}`, { ...bearer(key), body: { title: "Dark mode everywhere" } });
    expect(edited.status).toBe(200);

    const merged = await request(b, "POST", `/cards/${dup.id}/merge`, { ...bearer(key), body: { into: team.id } });
    expect(merged.status).toBe(200);
    expect((await merged.json()).card.mergedInto).toMatchObject({ id: team.id, title: "Dark mode everywhere" });
    for (const [path, body] of [
      [`/cards/${dup.id}/unmerge`, {}],
      [`/cards/${dup.id}/merge`, { into: team.id }],
      ["/cards", { kind: "feature", title: "From a reader", asTeam: true }],
    ] as const) {
      const res = await request(b, "POST", path, { ...bearer(reader.key), body });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: { code: "forbidden", message: "This operator key is read-only" } });
    }
    const unmerged = await request(b, "POST", `/cards/${dup.id}/unmerge`, { ...bearer(key), body: {} });
    expect(unmerged.status).toBe(200);
    expect((await unmerged.json()).card.mergedInto).toBeNull();
  });

  it("logs the card an id prefix named", async () => {
    const { key, entry } = await newKey("agent");
    const seen: OperatorRequest[] = [];
    const b = await board({ operatorKeys: [entry], onOperatorRequest: (event) => void seen.push(event) });
    const { card } = await b.api.create(alice, { kind: "feature", title: "Dark mode" });
    const prefix = card.id.slice(0, 8);
    expect((await request(b, "GET", `/cards/${prefix}`, bearer(key))).status).toBe(200);
    expect((await request(b, "GET", "/cards/00000000", bearer(key))).status).toBe(404);
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen).toEqual([
      { key: "agent", method: "GET", path: `/api/feedback/cards/${prefix}`, cardId: card.id, status: 200 },
      { key: "agent", method: "GET", path: "/api/feedback/cards/00000000", status: 404 },
    ]);
  });

  it("rate-limits each key per minute with 429 and retryAfter", async () => {
    const one = await newKey("one");
    const two = await newKey("two");
    const b = await board({ operatorKeys: [one.entry, two.entry], limits: { operatorKeyRequestsPerMinute: 3 } });
    for (let i = 0; i < 3; i++) expect((await request(b, "GET", "/triage", bearer(one.key))).status).toBe(200);
    const limited = await request(b, "GET", "/triage", bearer(one.key));
    expect(limited.status).toBe(429);
    const body = await limited.json();
    expect(body.error).toMatchObject({ code: "rate", detail: { limit: "operatorKeyRequestsPerMinute", max: 3 } });
    expect(body.error.detail.retryAfter).toBeGreaterThan(0);
    expect(limited.headers.get("retry-after")).toBe(String(body.error.detail.retryAfter));
    expect((await request(b, "GET", "/triage", bearer(two.key))).status).toBe(200);
    const rows = await sql(`SELECT user_id, action, count FROM ${S}.rate_limits ORDER BY user_id`, []);
    expect(rows).toEqual([
      { user_id: "key:one", action: "operator", count: 3 },
      { user_id: "key:two", action: "operator", count: 1 },
    ]);
  });

  it("calls onOperatorRequest for each keyed request, unknown keys too; a throwing hook never breaks the request", async () => {
    const { key, entry } = await newKey("agent");
    const old = await newKey("old", { expires: inDays(-1) });
    const seen: OperatorRequest[] = [];
    const onError = vi.fn();
    const b = await board({
      operatorKeys: [entry, old.entry],
      onError,
      onOperatorRequest: (event) => {
        seen.push(event);
        throw new Error("log down");
      },
    });
    const { card } = await b.api.create(alice, { kind: "feature", title: "Dark mode" });
    expect((await request(b, "POST", `/cards/${card.id}/hide`, { ...bearer(key), body: {} })).status).toBe(200);
    expect((await request(b, "GET", "/triage?kind=bug", bearer(key))).status).toBe(200);
    expect((await request(b, "GET", "/nope", bearer(key))).status).toBe(404);
    expect((await request(b, "GET", "/triage", bearer(old.key))).status).toBe(401);
    expect((await request(b, "GET", "/triage", bearer(createKey()))).status).toBe(401);
    expect((await request(b, "GET", "/triage", bearer("fbk_short"))).status).toBe(401);
    await vi.waitFor(() => expect(seen).toHaveLength(6));
    expect(seen).toEqual([
      { key: "agent", method: "POST", path: `/api/feedback/cards/${card.id}/hide`, cardId: card.id, status: 200 },
      { key: "agent", method: "GET", path: "/api/feedback/triage", status: 200 },
      { key: "agent", method: "GET", path: "/api/feedback/nope", status: 404 },
      { key: "old", method: "GET", path: "/api/feedback/triage", status: 401 },
      { key: null, method: "GET", path: "/api/feedback/triage", status: 401 },
      { key: null, method: "GET", path: "/api/feedback/triage", status: 401 },
    ]);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(6));
    expect(onError.mock.calls[0]![1]).toEqual({ where: "onOperatorRequest", cardId: card.id });
  });
});
