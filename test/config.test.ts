import { describe, expect, it } from "vitest";

import { createBoard } from "../src/index.js";
import { board, getUser, sql, transaction } from "./helpers.js";

const base = { sql, transaction, getUser };
const build = (extra: Record<string, unknown>) => () => createBoard({ ...base, ...extra } as never);
const tracker = { submit: async () => ({ ref: "r" }), statuses: async () => new Map() };

describe("config validation", () => {
  it.each([
    ["missing sql", { sql: undefined }, /`sql` is required/],
    ["missing transaction", { transaction: undefined }, /`transaction` is required/],
    ["missing getUser", { getUser: undefined }, /`getUser` is required/],
    ["a bad schema name", { schema: "Bad-Name" }, /schema name/],
    ["an unknown visibility mode", { visibility: { feature: "everyone" } }, /visibility.feature/],
    ["an unknown visibility kind", { visibility: { idea: "public" } }, /unknown kind/],
    ["an unknown kind", { kinds: ["idea"] }, /`kinds` has an unknown value/],
    ["empty kinds", { kinds: [] }, /`kinds` must be a non-empty array/],
    ["a zero limit", { limits: { cardsPerDay: 0 } }, /limits.cardsPerDay/],
    ["a fractional limit", { limits: { votesPerMinute: 1.5 } }, /limits.votesPerMinute/],
    ["a titleMax under 3", { limits: { titleMax: 2 } }, /limits.titleMax/],
    ["an unknown limit", { limits: { cardsPerHour: 1 } }, /unknown limit/],
    ["an unknown stage", { updateStages: ["shipped"] }, /`updateStages` has an unknown value/],
    ["an unknown key", { colour: "red" }, /unknown config key `colour`/],
    ["v0.1 publicKinds", { publicKinds: ["feature"] }, /publicKinds.*visibility.*FB-0009/],
    ["v0.1 visibility approved", { visibility: "approved" }, /visibility: "approved".*FB-0009/],
    ["v0.1 visibility all", { visibility: "all" }, /visibility: "all"/],
    ["v0.1 pushPerSync", { pushPerSync: 4 }, /pushPerSync.*removed/],
    ["a short syncSecret", { syncSecret: "short" }, /syncSecret/],
    ["showAuthors without resolveNames", { showAuthors: true }, /resolveNames/],
    ["a tracker without weightCapability", { tracker }, /weightCapability/],
    ["a weight tracker without pushWeights", { tracker: { ...tracker, weightCapability: "native" }, source: "app" }, /pushWeights/],
    [
      "a weight tracker without source",
      { tracker: { ...tracker, weightCapability: "native", pushWeights: async () => {} } },
      /`source` is required/,
    ],
  ])("rejects %s", (_name, extra, message) => {
    expect(build(extra)).toThrow(message);
    expect(build(extra)).toThrow(/^feedback-board: /);
  });

  it("accepts a full valid config", () => {
    expect(
      build({
        isOperator: () => false,
        schema: "my_board",
        tracker: { ...tracker, weightCapability: "native", pushWeights: async () => {} },
        source: "nuro",
        syncSecret: "x".repeat(16),
        resolveNames: async () => new Map(),
        showAuthors: true,
        visibility: { bug: "private" },
        kinds: ["bug"],
        tabs: ["bug", "changelog"],
        updateStages: ["done"],
        limits: { cardsPerDay: 5, titleMax: 3 },
        onCardCreated: () => {},
        onError: () => {},
        waitUntil: () => {},
        settings: () => ({}),
      }),
    ).not.toThrow();
  });

  it("validates settings(space) results on each call", async () => {
    const b = await board({ settings: (space: string) => (space === "bad" ? ({ schema: "x" } as never) : { limits: { cardsPerSpacePerDay: 1 } }) });
    await expect(b.api.list({ id: "a", space: "bad" }, { kind: "feature" })).rejects.toThrow(/cannot differ per space/);
    await b.api.create({ id: "a", space: "ok" }, { kind: "feature", title: "First card" });
    await expect(b.api.create({ id: "b", space: "ok" }, { kind: "feature", title: "Second card" })).rejects.toMatchObject({
      code: "limit",
      detail: { limit: "cardsPerSpacePerDay", max: 1 },
    });
  });
});
