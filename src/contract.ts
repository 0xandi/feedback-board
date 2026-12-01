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
