import { validateOperatorKeys } from "./keys.js";
import { assertSchemaName } from "./migrations.js";
import {
  KINDS,
  STAGES,
  type BoardConfig,
  type CardKind,
  type Limits,
  type OperatorKey,
  type SpaceSettings,
  type Stage,
  type Tab,
  type VisibilityMode,
} from "./types.js";

/** The keys that may differ per space. */
export interface SpaceConfig {
  visibility: Record<CardKind, VisibilityMode>;
  kinds: CardKind[];
  tabs: Tab[];
  showAuthors: boolean;
  updateStages: Stage[];
  cardsPerSpacePerDay: number;
}

export interface ResolvedConfig extends SpaceConfig {
  raw: BoardConfig;
  shareDefault: Record<CardKind, boolean>;
  schema: string;
  limits: Limits;
  onError: NonNullable<BoardConfig["onError"]>;
  operatorKeys: OperatorKey[];
}

export const DEFAULT_LIMITS: Limits = {
  cardsPerDay: 10,
  openCardsPerUser: 20,
  cardsPerSpacePerDay: 500,
  votesPerMinute: 30,
  similarPerMinute: 60,
  titleMax: 120,
  bodyMax: 4000,
  operatorKeyRequestsPerMinute: 120,
};

const MODES: readonly VisibilityMode[] = ["public", "resolved", "private"];
const TABS: readonly Tab[] = ["feature", "bug", "changelog"];
const CAPABILITIES = ["native", "field", "comment", "none"];

const CONFIG_KEYS = new Set([
  "sql", "transaction", "getUser", "isOperator", "schema", "tracker", "changelog",
  "waitUntil", "syncSecret", "source", "resolveNames", "visibility", "shareDefault", "kinds", "tabs",
  "showAuthors", "updateStages", "limits", "onCardCreated", "onUpdate", "onError", "settings",
  "operatorKeys", "onOperatorRequest",
]);
const SETTINGS_KEYS = new Set(["visibility", "kinds", "tabs", "showAuthors", "updateStages", "limits"]);

const V01_HINTS: Record<string, string> = {
  publicKinds: "`publicKinds` was removed; use `visibility` per kind, e.g. { feature: \"public\", bug: \"private\" } (FB-0009)",
  pushPerSync: "`pushPerSync` was removed; the tracker adapter limits filing",
};

function fail(message: string): never {
  throw new Error(`feedback-board: ${message}`);
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function optionalFunction(config: Record<string, unknown>, key: string) {
  if (config[key] !== undefined && typeof config[key] !== "function") fail(`\`${key}\` must be a function`);
}

function list<T extends string>(value: unknown, allowed: readonly T[], key: string, allowEmpty = false): T[] {
  if (!Array.isArray(value) || (value.length === 0 && !allowEmpty)) fail(`\`${key}\` must be a non-empty array`);
  for (const item of value) {
    if (!allowed.includes(item)) fail(`\`${key}\` has an unknown value "${String(item)}" (allowed: ${allowed.join(", ")})`);
  }
  if (new Set(value).size !== value.length) fail(`\`${key}\` has duplicates`);
  return [...value] as T[];
}

function visibilityOf(value: unknown, base: Record<CardKind, VisibilityMode>): Record<CardKind, VisibilityMode> {
  if (value === undefined) return base;
  if (value === "approved" || value === "all") {
    fail(`\`visibility: "${value}"\` was removed; use visibility per kind, e.g. { feature: "public", bug: "private" } (FB-0009)`);
  }
  if (!isObject(value)) fail("`visibility` must be an object like { feature: \"public\", bug: \"private\" }");
  const result = { ...base };
  for (const [kind, mode] of Object.entries(value)) {
    if (!KINDS.includes(kind as CardKind)) fail(`\`visibility\` has an unknown kind "${kind}"`);
    if (!MODES.includes(mode as VisibilityMode)) {
      fail(`\`visibility.${kind}\` must be one of ${MODES.join(", ")} (got "${String(mode)}")`);
    }
    result[kind as CardKind] = mode as VisibilityMode;
  }
  return result;
}

function shareDefaultOf(value: unknown): Record<CardKind, boolean> {
  const result: Record<CardKind, boolean> = { feature: false, bug: false };
  if (value === undefined) return result;
  if (!isObject(value)) fail("`shareDefault` must be an object like { feature: false, bug: false }");
  for (const [kind, on] of Object.entries(value)) {
    if (!KINDS.includes(kind as CardKind)) fail(`\`shareDefault\` has an unknown kind "${kind}"`);
    if (typeof on !== "boolean") fail(`\`shareDefault.${kind}\` must be true or false`);
    result[kind as CardKind] = on;
  }
  return result;
}

function positiveInt(value: unknown, key: string, min = 1): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    fail(`\`${key}\` must be an integer of at least ${min} (got ${String(value)})`);
  }
  return value;
}

function spaceKeys(input: Record<string, unknown>, base: SpaceConfig, hasNames: boolean): SpaceConfig {
  const showAuthors = input.showAuthors ?? base.showAuthors;
  if (typeof showAuthors !== "boolean") fail("`showAuthors` must be a boolean");
  if (showAuthors && !hasNames) fail("`showAuthors` needs `resolveNames`");
  return {
    visibility: visibilityOf(input.visibility, base.visibility),
    kinds: input.kinds === undefined ? base.kinds : list(input.kinds, KINDS, "kinds"),
    tabs: input.tabs === undefined ? base.tabs : list(input.tabs, TABS, "tabs"),
    showAuthors,
    updateStages: input.updateStages === undefined ? base.updateStages : list(input.updateStages, STAGES, "updateStages", true),
    cardsPerSpacePerDay: base.cardsPerSpacePerDay,
  };
}

function validateTracker(tracker: unknown, source: unknown) {
  if (!isObject(tracker)) fail("`tracker` must be an object");
  if (typeof tracker.submit !== "function" || typeof tracker.statuses !== "function") {
    fail("`tracker` must have `submit` and `statuses` functions");
  }
  if (!CAPABILITIES.includes(tracker.weightCapability as string)) {
    fail(`\`tracker.weightCapability\` must be one of ${CAPABILITIES.join(", ")}`);
  }
  if (tracker.weightCapability !== "none") {
    if (typeof tracker.pushWeights !== "function") fail("a tracker with `weightCapability` other than \"none\" needs `pushWeights`");
    if (source === undefined) fail("`source` is required when the tracker pushes weight, e.g. source: \"my-app\"");
  }
  for (const key of ["withdraw", "pushWeights", "changelog"]) {
    if (tracker[key] !== undefined && typeof tracker[key] !== "function") fail(`\`tracker.${key}\` must be a function`);
  }
}

function validateChangelog(source: unknown, tracker: unknown) {
  if (
    !isObject(source) ||
    typeof source.read !== "function" ||
    typeof source.ttl !== "number" ||
    Number.isNaN(source.ttl) ||
    source.ttl < 0
  ) {
    fail("`changelog` must be a changelog source like fromJson(data), fromRss(url) or fromTracker() (with `read` and a numeric `ttl`)");
  }
  if (source.name === "tracker" && !(isObject(tracker) && typeof tracker.changelog === "function")) {
    fail("`changelog: fromTracker()` needs a `tracker` with a `changelog()` method; use fromJson or fromRss instead");
  }
}

/** Validates the config once and fills in defaults. Throws `Error("feedback-board: ...")`. */
export function resolveConfig(input: BoardConfig): ResolvedConfig {
  if (!isObject(input)) fail("createBoard needs a config object");
  const config = input as unknown as Record<string, unknown>;
  for (const key of Object.keys(config)) {
    if (V01_HINTS[key]) fail(V01_HINTS[key]);
    if (!CONFIG_KEYS.has(key)) fail(`unknown config key \`${key}\``);
  }
  for (const key of ["sql", "transaction", "getUser"]) {
    if (typeof config[key] !== "function") fail(`\`${key}\` is required and must be a function`);
  }
  for (const key of ["isOperator", "waitUntil", "resolveNames", "onCardCreated", "onUpdate", "onError", "settings", "onOperatorRequest"]) {
    optionalFunction(config, key);
  }
  const schema = config.schema === undefined ? "feedback_board" : config.schema;
  if (typeof schema !== "string") fail("`schema` must be a string");
  assertSchemaName(schema);

  if (config.syncSecret !== undefined && (typeof config.syncSecret !== "string" || config.syncSecret.length < 16)) {
    fail("`syncSecret` must be a string of at least 16 characters");
  }
  if (config.source !== undefined && (typeof config.source !== "string" || config.source.length === 0 || config.source.length > 100)) {
    fail("`source` must be a string of 1 to 100 characters");
  }
  if (config.tracker !== undefined) validateTracker(config.tracker, config.source);
  if (config.changelog !== undefined) validateChangelog(config.changelog, config.tracker);

  const limitsInput = config.limits ?? {};
  if (!isObject(limitsInput)) fail("`limits` must be an object");
  const limits = { ...DEFAULT_LIMITS };
  for (const [key, value] of Object.entries(limitsInput)) {
    if (!(key in DEFAULT_LIMITS)) fail(`unknown limit \`limits.${key}\``);
    limits[key as keyof Limits] = positiveInt(value, `limits.${key}`, key === "titleMax" ? 3 : 1);
  }

  const base: SpaceConfig = {
    visibility: { feature: "public", bug: "public" },
    kinds: ["feature", "bug"],
    tabs: ["feature", "bug", "changelog"],
    showAuthors: false,
    updateStages: ["planned", "done", "closed"],
    cardsPerSpacePerDay: limits.cardsPerSpacePerDay,
  };
  const space = spaceKeys(config, base, typeof config.resolveNames === "function");

  const onError =
    input.onError ??
    ((error: unknown, where: { where: string; cardId?: string }) => console.error(`feedback-board: ${where.where} failed`, error));

  const operatorKeys = validateOperatorKeys(config.operatorKeys);

  return { ...space, raw: input, schema, limits, onError, shareDefault: shareDefaultOf(config.shareDefault), operatorKeys };
}

/** The config for one space: the board config merged with `settings(space)`. */
export async function configFor(config: ResolvedConfig, space: string): Promise<SpaceConfig> {
  if (!config.raw.settings) return config;
  const settings: unknown = await config.raw.settings(space);
  if (settings === undefined || settings === null) return config;
  if (!isObject(settings)) fail(`settings("${space}") must return an object`);
  for (const key of Object.keys(settings)) {
    if (!SETTINGS_KEYS.has(key)) fail(`settings("${space}") returned \`${key}\`, which cannot differ per space`);
  }
  const result = spaceKeys(settings, config, typeof config.raw.resolveNames === "function");
  const limits = (settings as SpaceSettings).limits;
  if (limits !== undefined) {
    if (!isObject(limits)) fail(`settings("${space}").limits must be an object`);
    for (const [key, value] of Object.entries(limits)) {
      if (key !== "cardsPerSpacePerDay") fail(`settings("${space}").limits.${key} cannot differ per space (only cardsPerSpacePerDay)`);
      result.cardsPerSpacePerDay = positiveInt(value, "limits.cardsPerSpacePerDay");
    }
  }
  return result;
}
