/**
 * `feedback-board key create`: offline. Prints a new key once with the line the
 * host adds to its config; the key itself is never written anywhere (FB-0013).
 */
import { createKey, hashKey, isCalendarDate } from "../keys.js";

const NAME = /^[a-z0-9-]{1,40}$/;
const DAY = 86_400_000;
const MAX_DAYS = 365;

export class UsageError extends Error {}

/**
 * `90d` or `2027-03-01` -> "YYYY-MM-DD", at most one year from `now`. A key
 * stops working at 00:00 UTC of that date, so `Nd` rounds up to the next UTC
 * midnight: the key works at least N full days.
 */
export function expiryOf(value: string | undefined, now: Date): string {
  const text = value ?? "90d";
  let at: number;
  const days = /^(\d{1,3})d$/.exec(text);
  if (days) {
    at = Math.ceil((now.getTime() + Number(days[1]) * DAY) / DAY) * DAY;
  } else if (isCalendarDate(text)) {
    at = Date.parse(text);
  } else {
    throw new UsageError("--expires must be a number of days like 90d or a date like 2027-03-01");
  }
  if (at <= now.getTime() || (days && Number(days[1]) === 0)) throw new UsageError("--expires must be in the future");
  if ((days ? Number(days[1]) * DAY : at - now.getTime()) > MAX_DAYS * DAY) throw new UsageError(`--expires can be at most ${MAX_DAYS}d (one year)`);
  return new Date(at).toISOString().slice(0, 10);
}

export interface CreatedKey {
  key: string;
  name: string;
  sha256: string;
  expires: string;
  readOnly: boolean;
  /** The entry for FEEDBACK_BOARD_KEYS. */
  env: string;
  /** The entry for `operatorKeys` in createBoard. */
  config: string;
}

export async function createOperatorKey(options: { name?: string; readOnly: boolean; expires?: string; now: Date }): Promise<CreatedKey> {
  const { name, readOnly } = options;
  if (name === undefined) throw new UsageError("key create needs --name, e.g. --name agent");
  if (!NAME.test(name)) throw new UsageError("--name must be 1 to 40 characters of a-z, 0-9 and -");
  const expires = expiryOf(options.expires, options.now);
  const key = createKey();
  const sha256 = await hashKey(key);
  return {
    key,
    name,
    sha256,
    expires,
    readOnly,
    env: `${name}:${sha256}:${expires}${readOnly ? ":ro" : ""}`,
    config: `{ name: "${name}", sha256: "${sha256}", expires: "${expires}"${readOnly ? ", readOnly: true" : ""} }`,
  };
}

export function keyOutput(created: CreatedKey, json: boolean): string {
  if (json) return `${JSON.stringify(created, null, 2)}\n`;
  return [
    `Operator key "${created.name}"${created.readOnly ? " (read-only)" : ""}, expires ${created.expires}.`,
    "",
    "The key, shown only this once and stored nowhere. Give it to the CLI as FEEDBACK_BOARD_KEY:",
    `  ${created.key}`,
    "",
    "Add this entry to the host's FEEDBACK_BOARD_KEYS (entries separated by commas):",
    `  ${created.env}`,
    "",
    "or to operatorKeys in createBoard:",
    `  ${created.config}`,
    "",
  ].join("\n");
}
