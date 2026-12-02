/**
 * Operator keys (FB-0013): the CLI and agents act as an operator over the
 * board's HTTP routes with `Authorization: Bearer fbk_...`. The host keeps only
 * the SHA-256 of each key, in code or env (FB-0010). Web Crypto only, no
 * node:crypto, so the handler keeps working on edge runtimes.
 */
import type { OperatorKey } from "./types.js";

/** `fbk_` + base64url of 32 random bytes. */
export const KEY_FORMAT = /^fbk_[A-Za-z0-9_-]{43}$/;
const NAME = /^[a-z0-9-]{1,40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const DATE = /^\d{4}-\d{2}-\d{2}(T[0-9:.]+(Z|[+-]\d{2}:\d{2}))?$/;
const DAY = 86_400_000;
/** One year, with a day of slack for date-only expiries and leap years. */
const MAX_AHEAD = 366 * DAY;

/** Hex SHA-256 of a key, as `key create` prints it and `operatorKeys` stores it. */
export async function hashKey(key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A new random key. Shown once by `feedback-board key create`, never stored. */
export function createKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const base64 = btoa(String.fromCharCode(...bytes));
  return `fbk_${base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

/**
 * Reads `FEEDBACK_BOARD_KEYS`: entries `name:sha256:expires[:ro]` separated by
 * commas, e.g. `agent:9f86...:2027-03-01:ro`. Empty or unset gives no keys
 * (operator routes stay cookie-only). Values are checked by `createBoard`.
 */
export function parseOperatorKeys(text: string | undefined | null): OperatorKey[] {
  if (typeof text !== "string" || text.trim() === "") return [];
  return text
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry, i) => {
      const [name, sha256, ...rest] = entry.split(":");
      const readOnly = rest[rest.length - 1] === "ro";
      if (readOnly) rest.pop();
      const expires = rest.join(":");
      if (!name || !sha256 || !expires) {
        throw new Error(`feedback-board: operator key entry ${i + 1} must look like name:sha256:expires[:ro]`);
      }
      return { name, sha256, expires, ...(readOnly ? { readOnly: true } : {}) };
    });
}

function fail(message: string): never {
  throw new Error(`feedback-board: ${message}`);
}

/** Validates `operatorKeys` at startup and normalises the hashes to lower case. */
export function validateOperatorKeys(value: unknown, now = Date.now()): OperatorKey[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail("`operatorKeys` must be an array; use parseOperatorKeys(process.env.FEEDBACK_BOARD_KEYS)");
  const names = new Set<string>();
  return value.map((key: unknown, i) => {
    const where = `operatorKeys[${i}]`;
    if (typeof key !== "object" || key === null) fail(`${where} must be { name, sha256, expires, readOnly? }`);
    const { name, sha256, expires, readOnly } = key as Record<string, unknown>;
    if (typeof name !== "string" || !NAME.test(name)) fail(`${where}.name must match [a-z0-9-]{1,40}`);
    if (names.has(name)) fail(`operator key name "${name}" is used twice`);
    names.add(name);
    const hash = typeof sha256 === "string" ? sha256.toLowerCase() : "";
    if (!SHA256.test(hash)) fail(`operator key "${name}": sha256 must be 64 hex characters (from feedback-board key create)`);
    const at = typeof expires === "string" && DATE.test(expires) && isCalendarDate(expires.slice(0, 10)) ? Date.parse(expires) : Number.NaN;
    if (!Number.isFinite(at)) fail(`operator key "${name}": expires must be an ISO date like 2027-03-01`);
    if (at - now > MAX_AHEAD) fail(`operator key "${name}": expires is more than one year ahead`);
    if (readOnly !== undefined && typeof readOnly !== "boolean") fail(`operator key "${name}": readOnly must be true or false`);
    return { name, sha256: hash, expires: expires as string, ...(readOnly ? { readOnly: true } : {}) };
  });
}

/** A real `YYYY-MM-DD` date: Date.parse would turn 2027-02-30 into 2027-03-02. */
export function isCalendarDate(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const at = Date.parse(`${text}T00:00:00Z`);
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === text;
}

/** Whether the key no longer works: `expires` is the instant it stops (a date alone is 00:00 UTC). */
export const isExpired = (key: OperatorKey, now = Date.now()) => now >= Date.parse(key.expires);
