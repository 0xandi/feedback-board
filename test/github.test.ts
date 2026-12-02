import { describe, expect, it } from "vitest";

import { TrackerBusyError, TrackerRejectedError, USER_INPUT_NOTICE, VISIBILITY_LINE, type OutgoingCard, type WeightSnapshot } from "../src/index.js";
import { githubIssues, stageOf, votesComment, type GitHubIssuesOptions } from "../src/trackers/github.js";
import { FakeGitHub } from "./github-fake.js";

const TOKEN = "test-token-not-real";
const card: OutgoingCard = { key: "card-1", kind: "feature", title: "Dark mode", body: "Please", context: null, locale: "en", fillMs: 1000, shareable: false };
const snap = (ref: string, voters: number, extra: Partial<WeightSnapshot> = {}): WeightSnapshot => ({
  ref, source: "nuro", voters, weight: voters, updatedAt: "2026-12-01T00:00:00.000Z", ...extra,
});

function setup(extra: Partial<GitHubIssuesOptions> = {}, base?: string) {
  const gh = new FakeGitHub(base);
  const tracker = githubIssues({ owner: "acme", repo: "app", token: TOKEN, fetch: gh.fetch, ...extra });
  return { gh, tracker };
}

describe("startup check", () => {
  it("refuses a public repo", async () => {
    const { gh, tracker } = setup();
    gh.repo = { private: false, permissions: { push: true } };
    await expect(tracker.statuses(["1"])).rejects.toThrow(/repo is public.*Use a private repo/);
    expect(gh.calls("POST", /graphql/)).toHaveLength(0);
  });

  it("refuses a missing repo and a rejected token", async () => {
    const missing = setup();
    missing.gh.repoStatus = 404;
    await expect(missing.tracker.submit(card)).rejects.toThrow("GitHub Issues integration: repo acme/app not found, or the token cannot see it.");
    const rejected = setup();
    rejected.gh.repoStatus = 401;
    await expect(rejected.tracker.submit(card)).rejects.toThrow(/token was rejected/);
  });

  it("refuses a read-only repo role and a token that cannot write issues", async () => {
    const reader = setup();
    reader.gh.repo = { private: true, permissions: { admin: false, maintain: false, push: false, triage: false, pull: true } };
    await expect(reader.tracker.submit(card)).rejects.toThrow(/cannot write issues/);
    const readOnlyToken = setup();
    readOnlyToken.gh.labelStatus = 403;
    await expect(readOnlyToken.tracker.submit(card)).rejects.toThrow(/cannot write issues/);
  });

  it("creates missing labels once, ignores existing ones, and checks only once", async () => {
    const { gh, tracker } = setup({ labels: { planned: "Planned" } });
    gh.labels.add("public");
    await tracker.statuses([]);
    await tracker.statuses([]);
    expect(gh.calls("GET", "/repos/acme/app")).toHaveLength(1);
    expect(gh.calls("POST", "/repos/acme/app/labels").map((r) => r.body.name)).toEqual([
      "feedback:feature", "feedback:bug", "Planned", "in progress", "public",
    ]);
    expect([...gh.labels].sort()).toEqual(["feedback:bug", "feedback:feature", "in progress", "planned", "public"]);
  });

  it("checks again after a failed check", async () => {
    const { gh, tracker } = setup();
    gh.repoStatus = 404;
    await expect(tracker.statuses([])).rejects.toThrow(/not found/);
    gh.repoStatus = 200;
    await expect(tracker.statuses([])).resolves.toEqual(new Map());
  });

  it("never puts the token or card text into an error", async () => {
    const { gh, tracker } = setup();
    await tracker.statuses([]);
    gh.next.push({ status: 422, json: { message: "Validation Failed" } });
    const error = await tracker.submit({ ...card, title: "Secret plan", body: "Secret body" }).catch((e: Error) => e);
    expect(String(error)).toBe("TrackerRejectedError: github: issue create failed: HTTP 422: Validation Failed");
    expect(String(error)).not.toContain(TOKEN);
  });
});

describe("submit", () => {
  it("files a private-repo issue with the notice, trailer, card marker and kind label, and returns its number", async () => {
    const { gh, tracker } = setup();
    expect(tracker.weightCapability).toBe("comment");
    expect(await tracker.submit({ ...card, context: { url: "/x" } })).toEqual({ ref: "1" });
    const [post] = gh.calls("POST", "/repos/acme/app/issues");
    expect(post!.body).toEqual({
      title: "Dark mode",
      body: `${USER_INPUT_NOTICE}\n\nPlease\n\n---\nKind: Feature request\n${VISIBILITY_LINE.teamOnly}\nLocale: en\nurl: /x\n\n<!-- feedback-board:card:card-1 -->`,
      labels: ["feedback:feature"],
    });
    expect(post!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(post!.headers["x-github-api-version"]).toBe("2022-11-28");
    expect(post!.signal).toBeInstanceOf(AbortSignal);
  });

  it("passes the author's sharing choice through to the trailer", async () => {
    const { gh, tracker } = setup();
    await tracker.submit({ ...card, shareable: true });
    expect(gh.calls("POST", "/repos/acme/app/issues")[0]!.body.body).toContain(`Kind: Feature request\n${VISIBILITY_LINE.shared}\n`);
  });

  it("prefixes bug titles and labels them as bugs", async () => {
    const { gh, tracker } = setup();
    await tracker.submit({ ...card, kind: "bug" });
    expect(gh.calls("POST", "/repos/acme/app/issues")[0]!.body).toMatchObject({ title: "[Bug] Dark mode", labels: ["feedback:bug"] });
  });

  it("keeps the body within GitHub's limit", async () => {
    const { gh, tracker } = setup();
    const context = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`k${i}`, "c".repeat(300)]));
    await tracker.submit({ ...card, body: "b".repeat(4000), context });
    expect(gh.calls("POST", "/repos/acme/app/issues")[0]!.body.body.length).toBeLessThanOrEqual(65_536);
  });

  it("talks to GitHub Enterprise Server through apiUrl", async () => {
    const { gh, tracker } = setup({ apiUrl: "https://ghe.example/api/v3/" }, "https://ghe.example/api/v3");
    await tracker.submit(card);
    await tracker.statuses(["1"]);
    expect(gh.requests[0]!.url).toBe("https://ghe.example/api/v3/repos/acme/app");
    expect(gh.requests.at(-1)!.url).toBe("https://ghe.example/api/graphql");
  });
});

describe("stage table", () => {
  it.each([
    [{ state: "CLOSED", stateReason: "COMPLETED", labels: [] }, "done"],
    [{ state: "CLOSED", stateReason: null, labels: [] }, "done"],
    [{ state: "CLOSED", stateReason: "NOT_PLANNED", labels: ["planned"] }, "closed"],
    [{ state: "CLOSED", stateReason: "DUPLICATE", labels: [] }, "closed"],
    [{ state: "OPEN", stateReason: null, labels: ["feedback:feature", "planned", "in progress"] }, "in_progress"],
    [{ state: "OPEN", stateReason: "REOPENED", labels: ["feedback:bug", "Planned"] }, "planned"],
    [{ state: "OPEN", stateReason: null, labels: ["feedback:feature", "ux"] }, "reviewing"],
    [{ state: "OPEN", stateReason: null, labels: ["feedback:feature", "public"] }, "reviewing"],
    [{ state: "OPEN", stateReason: null, labels: ["feedback:feature"] }, "received"],
    [{ state: "OPEN", stateReason: null, labels: [] }, "received"],
  ] as const)("%o is %s", (issue, stage) => {
    expect(stageOf({ ...issue, labels: [...issue.labels] })).toBe(stage);
  });

  it("uses the configured label names", () => {
    expect(stageOf({ state: "OPEN", stateReason: null, labels: ["Doing"] }, { inProgress: "doing" })).toBe("in_progress");
    expect(stageOf({ state: "OPEN", stateReason: null, labels: ["idea"] }, { feature: "idea" })).toBe("received");
  });
});

describe("statuses", () => {
  it("reads every ref in one GraphQL query per 50, omits deleted issues and non-numeric refs", async () => {
    const { gh, tracker } = setup();
    for (let n = 1; n <= 60; n++) if (n !== 7) gh.issue(n, { labels: ["feedback:feature"] });
    const refs = [...Array.from({ length: 60 }, (_, i) => String(i + 1)), "x", "0"];
    const states = await tracker.statuses(refs);
    const queries = gh.calls("POST", /graphql$/);
    expect(queries).toHaveLength(2);
    expect(queries[0]!.body.variables).toEqual({ owner: "acme", name: "app" });
    expect(states.size).toBe(59);
    expect(states.has("7")).toBe(false);
    expect(states.get("1")).toEqual({ stage: "received", published: false });
  });

  it("maps state, labels and duplicates in the same repo", async () => {
    const { gh, tracker } = setup();
    gh.issue(1, { state: "CLOSED", stateReason: "COMPLETED" });
    gh.issue(2, { labels: ["feedback:feature", "in progress"] });
    gh.issue(3, { state: "CLOSED", stateReason: "DUPLICATE", duplicateOf: { number: 2, nameWithOwner: "Acme/App" } });
    gh.issue(4, { state: "CLOSED", stateReason: "DUPLICATE", duplicateOf: { number: 9, nameWithOwner: "acme/other" } });
    gh.issue(5, { state: "CLOSED", stateReason: "DUPLICATE" });
    const states = await tracker.statuses(["1", "2", "3", "4", "5"]);
    expect(Object.fromEntries(states)).toEqual({
      "1": { stage: "done", published: false },
      "2": { stage: "in_progress", published: false },
      "3": { stage: "closed", published: false, duplicateOf: "2" },
      "4": { stage: "closed", published: false },
      "5": { stage: "closed", published: false },
    });
  });

  it("publishes with the public label, with the issue's current text minus prefix, notice, trailer and marker", async () => {
    const { gh, tracker } = setup();
    await tracker.submit({ ...card, kind: "bug", body: "Crashes on save" });
    const issue = gh.issues.get(1)!;
    expect((await tracker.statuses(["1"])).get("1")).toEqual({ stage: "received", published: false });

    issue.labels.push("planned", "public");
    expect((await tracker.statuses(["1"])).get("1")).toEqual({ stage: "planned", published: true, title: "Dark mode", body: "Crashes on save" });

    issue.title = "[Bug] Saving crashes with long names";
    issue.body = issue.body.replace("Crashes on save", "Saving a file with a long name crashes").replace(/\n/g, "\r\n");
    expect((await tracker.statuses(["1"])).get("1")).toMatchObject({
      title: "Saving crashes with long names",
      body: "Saving a file with a long name crashes",
    });
  });

  it("fails on other GraphQL errors, naming no ref", async () => {
    const { gh, tracker } = setup();
    await tracker.statuses([]);
    gh.next.push({ status: 200, json: { errors: [{ type: "INTERNAL", message: "Something went wrong" }] } });
    await expect(tracker.statuses(["42"])).rejects.toThrow(/^github: status read failed: Something went wrong$/);
  });
});

describe("votes comment", () => {
  it("creates one bot comment, then edits it in place, never a second", async () => {
    const { gh, tracker } = setup();
    gh.issue(1);
    gh.comments.push({ id: 5, issue: 1, body: "A team comment" });
    await tracker.pushWeights!([snap("1", 1)]);
    await tracker.pushWeights!([snap("1", 3, { segments: { pro: 2, free: 1 } })]);
    expect(gh.comments.filter((c) => c.issue === 1)).toHaveLength(2);
    expect(gh.comments.at(-1)!.body).toBe(
      "🗳 3 votes on the feedback board (nuro)\nSegments: free 1, pro 2\n\n<!-- feedback-board:votes -->",
    );
    expect(gh.calls("POST", /comments$/)).toHaveLength(1);
    expect(gh.calls("PATCH", /comments\/\d+$/)).toHaveLength(1);
  });

  it("finds the existing comment by its marker after a restart, past the first page", async () => {
    const { gh, tracker } = setup();
    gh.issue(1);
    for (let i = 0; i < 120; i++) gh.comments.push({ id: 1000 + i, issue: 1, body: `chat ${i}` });
    gh.comments.push({ id: 2000, issue: 1, body: votesComment(snap("1", 2)) });
    await tracker.pushWeights!([snap("1", 4)]);
    expect(gh.calls("POST", /comments$/)).toHaveLength(0);
    expect(gh.comments.find((c) => c.id === 2000)!.body).toContain("4 votes");
  });

  it("finds the comment again when the remembered one was deleted, and skips deleted issues", async () => {
    const { gh, tracker } = setup();
    gh.issue(1);
    await tracker.pushWeights!([snap("1", 1)]);
    gh.comments = [];
    await tracker.pushWeights!([snap("1", 2), snap("9", 1)]);
    expect(gh.comments).toEqual([expect.objectContaining({ issue: 1, body: expect.stringMatching(/^🗳 2 votes/) })]);
  });

  it("says vote for one voter", () => {
    expect(votesComment(snap("1", 1))).toBe("🗳 1 vote on the feedback board (nuro)\n\n<!-- feedback-board:votes -->");
  });
});

describe("withdraw", () => {
  it("deletes the issue when the token may", async () => {
    const { gh, tracker } = setup();
    await tracker.submit(card);
    gh.viewerCanDelete = true;
    await tracker.withdraw!("1");
    expect(gh.issues.has(1)).toBe(false);
  });

  it("otherwise closes as not planned and redacts title and body to the card marker", async () => {
    const { gh, tracker } = setup();
    await tracker.submit(card);
    await tracker.withdraw!("1");
    expect(gh.issues.get(1)).toMatchObject({
      title: "[withdrawn]", body: "<!-- feedback-board:card:card-1 -->", state: "CLOSED", stateReason: "NOT_PLANNED",
    });
  });

  it("redacts when the delete is refused, and counts a missing issue as withdrawn", async () => {
    const { gh, tracker } = setup();
    await tracker.submit(card);
    gh.viewerCanDelete = true;
    gh.deleteForbidden = true;
    await tracker.withdraw!("1");
    expect(gh.issues.get(1)).toMatchObject({ title: "[withdrawn]", state: "CLOSED" });
    await expect(tracker.withdraw!("99")).resolves.toBeUndefined();
  });
});

describe("rate limits", () => {
  const ready = async () => {
    const s = setup();
    s.gh.issue(1);
    await s.tracker.statuses([]);
    return s;
  };
  const calls = [
    ["submit", (t: ReturnType<typeof githubIssues>) => t.submit(card)],
    ["statuses", (t: ReturnType<typeof githubIssues>) => t.statuses(["1"])],
    ["pushWeights", (t: ReturnType<typeof githubIssues>) => t.pushWeights!([snap("1", 1)])],
    ["withdraw", (t: ReturnType<typeof githubIssues>) => t.withdraw!("1")],
  ] as const;

  it.each(calls)("turns 429 into TrackerBusyError on %s", async (_n, call) => {
    const { gh, tracker } = await ready();
    gh.next.push({ status: 429 });
    await expect(call(tracker)).rejects.toBeInstanceOf(TrackerBusyError);
  });

  it.each(calls)("turns a 403 secondary rate limit into TrackerBusyError on %s", async (_n, call) => {
    const { gh, tracker } = await ready();
    gh.next.push({ status: 403, headers: { "retry-after": "60" }, json: { message: "You have exceeded a secondary rate limit." } });
    await expect(call(tracker)).rejects.toBeInstanceOf(TrackerBusyError);
  });

  it("turns an exhausted primary limit and GraphQL RATE_LIMITED into TrackerBusyError", async () => {
    const { gh, tracker } = await ready();
    gh.next.push({ status: 403, headers: { "x-ratelimit-remaining": "0" } });
    await expect(tracker.statuses(["1"])).rejects.toBeInstanceOf(TrackerBusyError);
    gh.next.push({ status: 200, json: { errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] } });
    await expect(tracker.statuses(["1"])).rejects.toBeInstanceOf(TrackerBusyError);
  });

  it("keeps a plain 403 an error", async () => {
    const { gh, tracker } = await ready();
    gh.next.push({ status: 403, json: { message: "Resource not accessible by personal access token" } });
    await expect(tracker.submit(card)).rejects.toThrow("github: issue create failed: HTTP 403: Resource not accessible by personal access token");
  });

  it("tells a refusal (4xx, failed startup check, unreachable) from an unknown outcome (5xx, no issue number, timeout)", async () => {
    const { gh, tracker } = await ready();
    gh.next.push({ status: 403, json: { message: "Resource not accessible by personal access token" } });
    await expect(tracker.submit(card)).rejects.toBeInstanceOf(TrackerRejectedError);
    gh.next.push({ status: 502, json: { message: "Bad gateway" } });
    const unknown = await tracker.submit(card).catch((e: Error) => e);
    expect(unknown).not.toBeInstanceOf(TrackerRejectedError);
    expect(String(unknown)).toBe("Error: github: issue create failed: HTTP 502: Bad gateway");
    gh.next.push({ status: 201, json: {} });
    const noNumber = await tracker.submit(card).catch((e: Error) => e);
    expect(String(noNumber)).toBe("Error: github: issue create failed: no issue number");

    const failedCheck = setup();
    failedCheck.gh.repoStatus = 401;
    await expect(failedCheck.tracker.submit(card)).rejects.toBeInstanceOf(TrackerRejectedError);
    failedCheck.gh.repoStatus = 500;
    await expect(failedCheck.tracker.submit(card)).rejects.toBeInstanceOf(TrackerRejectedError);

    const refusedConnection = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
    const down = githubIssues({ owner: "acme", repo: "app", token: TOKEN, fetch: (async () => { throw refusedConnection; }) as unknown as typeof fetch });
    await expect(down.submit(card)).rejects.toThrow(/^github: tracker unreachable \(ECONNREFUSED\)$/);
    const connectTimeout = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" }) });
    const dropped = githubIssues({ owner: "acme", repo: "app", token: TOKEN, fetch: (async () => { throw connectTimeout; }) as unknown as typeof fetch });
    await expect(dropped.submit(card)).rejects.toThrow(/^github: tracker unreachable \(UND_ERR_CONNECT_TIMEOUT\)$/);
    const slow = (async (url: string, init: RequestInit) => {
      if (init.method === "POST" && url.endsWith("/issues")) throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      return gh.fetch(url, init);
    }) as unknown as typeof fetch;
    const late = githubIssues({ owner: "acme", repo: "app", token: TOKEN, fetch: slow });
    const timeout = await late.submit(card).catch((e: Error) => e);
    expect(timeout).toBeInstanceOf(DOMException);
  });

  it("is busy during the startup check too", async () => {
    const { gh, tracker } = setup();
    gh.next.push({ status: 429 });
    await expect(tracker.submit(card)).rejects.toBeInstanceOf(TrackerBusyError);
  });
});
