/**
 * The typed message catalogue (D9). English is built into `/client`; es, fr,
 * pt and it are optional imports from `feedback-board/locales/<code>`.
 * Messages are strings or functions of their params and an `intl` helper, so
 * plurals, numbers and dates come from the browser's `Intl`, not a library.
 * Because messages can be functions, import a locale in client code; never
 * pass one from a server component.
 */
import type { CardKind, Stage } from "./types.js";

/** Formatting helpers handed to function messages, built on `Intl` for one locale. */
export interface MessageIntl {
  locale: string;
  /** Picks the form for `n` by `Intl.PluralRules`; `#` in the form becomes the formatted number. */
  plural(n: number, forms: Partial<Record<Intl.LDMLPluralRule, string>> & { other: string }): string;
  number(n: number): string;
  /** A date ("YYYY-MM-DD" or ISO 8601), medium style. */
  date(iso: string): string;
  /** Time from now, e.g. "3 days ago". */
  relative(iso: string): string;
}

/** A message: plain text or a function of its params. */
export type Msg<P = void> = string | ((params: P, intl: MessageIntl) => string);

/** Message keys are a semver'd contract. */
export interface Messages {
  kinds: Record<CardKind, string>;
  /** `done` reads "Shipped" for features and "Fixed" for bugs. */
  stages: Record<CardKind, Record<Stage, string>>;
  errors: {
    invalid: Msg<{ field?: string; max?: number }>;
    limit: Msg<{ limit?: string }>;
    rate: Msg<{ retryAfter?: number }>;
    conflict: Msg;
    not_found: Msg;
    forbidden: Msg;
    unauthorized: Msg;
    network: Msg;
    server: Msg;
  };
}

/** Every key optional, at any depth; functions and strings are leaves. */
export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends string | ((...args: never[]) => unknown) ? T[K] : DeepPartial<T[K]>;
};

type Tree = Record<string, unknown>;
const isTree = (v: unknown): v is Tree => typeof v === "object" && v !== null && !Array.isArray(v);

/** `over` merged into `base`, key by key; returns a new object. */
export function mergeMessages<T extends object>(base: T, over?: DeepPartial<T>): T {
  const out: Tree = { ...(base as Tree) };
  for (const [key, value] of Object.entries(over ?? {})) {
    if (value === undefined) continue;
    out[key] = isTree(value) && isTree(out[key]) ? mergeMessages(out[key] as Tree, value as DeepPartial<Tree>) : value;
  }
  return out as T;
}

/** Renders a message with its params. */
export function format<P>(msg: Msg<P>, params: P, intl: MessageIntl): string {
  return typeof msg === "function" ? msg(params, intl) : msg;
}

const intls = new Map<string, MessageIntl>();
const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 31536000],
  ["month", 2592000],
  ["week", 604800],
  ["day", 86400],
  ["hour", 3600],
  ["minute", 60],
  ["second", 1],
];

/** The `intl` helper for a BCP 47 locale (cached; unknown locales fall back to the runtime's default). */
export function createIntl(locale: string): MessageIntl {
  let intl = intls.get(locale);
  if (intl) return intl;
  const rules = new Intl.PluralRules(locale);
  const numbers = new Intl.NumberFormat(locale);
  const dates = new Intl.DateTimeFormat(locale, { dateStyle: "medium" });
  const rel = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  intl = {
    locale,
    plural: (n, forms) => (forms[rules.select(n)] ?? forms.other).replace("#", numbers.format(n)),
    number: (n) => numbers.format(n),
    // A date-only value is a calendar day: format it in UTC so it never shifts a day.
    date: (iso) => dates.format(new Date(iso.length === 10 ? `${iso}T12:00:00Z` : iso)),
    relative(iso) {
      const s = (Date.parse(iso) - Date.now()) / 1000;
      const [unit, size] = UNITS.find(([, size]) => Math.abs(s) >= size) ?? UNITS[6]!;
      return rel.format(Math.round(s / size), unit);
    },
  };
  intls.set(locale, intl);
  return intl;
}
