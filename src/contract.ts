/**
 * Internal contract lists for the release pipeline's snapshot (scripts/contract.mjs).
 * Never in package.json exports.
 */
export { migrateTo } from "./migrations.js";
/** English messages: their key paths are a semver'd contract (contract/messages.txt). */
export { default as messages } from "./locales/en.js";
import type { BoardApi } from "./board.js";
import { routes as handlerRoutes } from "./handler.js";

/**
 * Every route the handler serves, derived from `routes()` so the snapshot cannot
 * drift from it, plus `POST /sync`, which the handler answers before routing.
 * `routes()` only closes over the api, so an empty object is enough here.
 */
export const routes: { method: string; path: string }[] = [
  ...handlerRoutes({} as BoardApi).flatMap((route) =>
    Object.keys(route.methods).map((method) => ({ method, path: `/${route.path.join("/")}` })),
  ),
  { method: "POST", path: "/sync" },
];

/** `--fb-*` tokens of `<feedback-board>` (semver'd; a test checks the stylesheet uses each). */
export const themeTokens: string[] = [
  "--fb-font",
  "--fb-font-size",
  "--fb-fg",
  "--fb-bg",
  "--fb-muted",
  "--fb-surface",
  "--fb-column-bg",
  "--fb-border",
  "--fb-accent",
  "--fb-accent-fg",
  "--fb-danger",
  "--fb-focus",
  "--fb-radius",
  "--fb-gap",
  "--fb-column-min",
];

/** `::part()` names of `<feedback-board>` (semver'd; a test checks the rendered tree has each). */
export const themeParts: string[] = [
  "header",
  "heading",
  "tabs",
  "tab",
  "tab-selected",
  "tab-badge",
  "updates",
  "column",
  "column-heading",
  "card",
  "card-mine",
  "card-updated",
  "card-private",
  "card-merged",
  "card-title",
  "card-body",
  "tag",
  "vote",
  "vote-pressed",
  "vote-count",
  "button",
  "button-primary",
  "button-danger",
  "form",
  "input",
  "hints",
  "changelog",
  "changelog-entry",
  "empty",
  "error",
];
