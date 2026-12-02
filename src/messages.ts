/**
 * The typed message catalogue (D9). English is built into `/client` and is the
 * only language the package ships (FB-0015); apps translate with `messages`.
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
  /**
   * Texts of `<feedback-board>`. Every locale module carries all of them; the
   * store's built-in English has none, because the element brings its own
   * English (so `/client` stays small).
   */
  ui?: DeepPartial<UiMessages>;
}

/** A complete catalogue, as every `feedback-board/locales/<code>` module exports it. */
export type FullMessages = Messages & { ui: UiMessages };

type Count = Msg<{ n: number }>;
type PerKind = Record<CardKind, Msg>;

/** The web component's texts (`ui.*` keys are a semver'd contract). */
export interface UiMessages {
  /** Board heading; empty removes it. */
  title: Msg;
  /** Shown under the heading when not empty. */
  intro: Msg;
  tabs: { feature: Msg; bug: Msg; changelog: Msg; updated: Count };
  loading: Msg;
  retry: Msg;
  column: { empty: Msg; count: Count };
  closed: Count;
  new: PerKind;
  form: {
    title: Msg;
    titlePlaceholder: PerKind;
    body: Msg;
    bodyPlaceholder: PerKind;
    context: Msg;
    /** "Share on the public board", in the form and on the author's own cards. */
    share: Msg;
    submit: Msg;
    save: Msg;
    cancel: Msg;
  };
  hints: { heading: Msg; found: Count };
  vote: { feature: Msg; bug: Msg; count: Count };
  card: {
    mine: Msg;
    private: Msg;
    unpublished: Msg;
    hidden: Msg;
    /** On a card written by the team, where authors are shown. */
    byTeam: Msg;
    updated: Msg<{ stage: string }>;
    by: Msg<{ name: string }>;
    details: Msg;
    edit: Msg;
    delete: Msg;
    deleteConfirm: Msg;
    deleteKeep: Msg;
  };
  updates: {
    banner: Count;
    markAll: Msg;
    /** Update tags: the card was merged into `title`, or no longer is (no title when the viewer cannot see that card). */
    merged: Msg<{ title?: string }>;
    unmerged: Msg<{ title?: string }>;
  };
  /** A merged card (FB-0014): the card it was merged into and that card's stage name. */
  merged: { into: Msg<{ title: string; stage: string }> };
  operator: {
    heading: Msg;
    hide: Msg;
    unhide: Msg;
    publish: Msg;
    unpublish: Msg;
    stage: Msg;
    /** "Merge into": the picker over similar cards. */
    merge: Msg;
    mergeFilter: Msg;
    /** The picker's empty choice; choosing it unmerges a merged card. */
    mergeNone: Msg;
    context: Msg;
  };
  /**
   * "Technical details" on the bug form: the context a new bug report carries,
   * one removable line per key (Bug context PRD).
   */
  context: {
    title: Msg;
    /** The button that removes one line; `label` names it. */
    remove: Msg<{ label: string }>;
    /** All lines removed, or nothing attached. */
    empty: Msg;
    /** Names of the automatic keys; other keys show as they are. `error` is `error1`..`error3`. */
    labels: { page: Msg; appVersion: Msg; browser: Msg; viewport: Msg; language: Msg; error: Msg<{ n: number }> };
  };
  changelog: { empty: Msg; readMore: Msg; sections: { features: Msg; improvements: Msg; fixes: Msg } };
  status: { created: Msg; saved: Msg; deleted: Msg };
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
