/**
 * Internal contract lists for the release pipeline's snapshot (scripts/contract.mjs).
 * Never in package.json exports.
 */
export { migrateTo } from "./migrations.js";
export { ROUTE_TABLE } from "./handler.js";
/** English messages: their key paths are a semver'd contract (contract/messages.txt). */
export { default as messages } from "./locales/en.js";
import { ROUTE_TABLE } from "./handler.js";

export const routes: { method: string; path: string }[] = ROUTE_TABLE.map((line) => {
  const [method, path] = line.split(" ") as [string, string];
  return { method, path };
});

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
