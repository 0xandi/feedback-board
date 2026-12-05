/**
 * Runs one parameterised SQL statement and returns its rows. Wrap whatever the
 * host already uses:
 *
 *   node-postgres: (text, params) => pool.query(text, params).then((r) => r.rows)
 *   postgres.js:   (text, params) => db.unsafe(text, params as postgres.ParameterOrJSON<never>[])
 *   Prisma 6, 7:   (text, params) => prisma.$queryRawUnsafe<Record<string, unknown>[]>(text, ...params)
 *   PGlite:        (text, params) => pg.query(text, params).then((r) => r.rows)
 *
 * The README has tested recipes for these, `transaction` included.
 *
 * The board only ever passes values as parameters, never inside the text.
 */
export type Sql = (
  text: string,
  params: unknown[],
) => Promise<Record<string, unknown>[]>;

/**
 * Runs `fn` on one connection inside BEGIN ... COMMIT, rolls back when `fn`
 * throws and rethrows. The board never sends BEGIN or COMMIT through `sql`,
 * because a pooled `sql` may use a different connection per call.
 */
export type Transaction = <T>(fn: (sql: Sql) => Promise<T>) => Promise<T>;

/** The signed-in user, as the host knows them. The board stores only the id. */
export interface BoardUser {
  id: string;
  /** The user's space. Default "default". Never read from the request. */
  space?: string;
  /**
   * True makes the user an operator of their own space for this request, as
   * if `isOperator` said so (either one is enough). Never stored; the API
   * shows it only as `info.operator`.
   */
  operator?: boolean;
}

export type CardKind = "feature" | "bug";
export const KINDS: readonly CardKind[] = ["feature", "bug"];

/**
 * Where a card is in its life, independent of the tracker behind it. A tracker
 * adapter maps its own states onto these.
 */
export type Stage =
  | "received"
  | "reviewing"
  | "planned"
  | "in_progress"
  | "done"
  | "closed";

export const STAGES: readonly Stage[] = [
  "received",
  "reviewing",
  "planned",
  "in_progress",
  "done",
  "closed",
];

/** Per kind, which published cards other users see (FB-0009). */
export type VisibilityMode = "public" | "resolved" | "private";
export type Tab = CardKind | "changelog";

/** Facts about where a card was created, shown to operators only. */
export type CardContext = Record<string, string>;

export interface NewCard {
  kind: CardKind;
  title: string;
  body?: string;
  context?: CardContext;
  locale?: string;
  /** How long the user spent filling the form, in ms (some trackers check it). */
  fillMs?: number;
  /** "Share on the public board". Default `shareDefault[kind]` (false unless the host changed it). */
  shareable?: boolean;
  /**
   * Operators only (FB-0014): a card written by the team. It has no user author,
   * is shareable and published at once, and skips the per-user limits.
   */
  asTeam?: boolean;
}

/**
 * Title and body follow the editable rule. `shareable` does not: the author
 * may change it at any time, also after filing and publishing (FB-0009).
 */
export interface CardEdit {
  title?: string;
  body?: string;
  shareable?: boolean;
}

/** What a user or operator sees. JSON-safe. Never carries an author id or a ref. */
export interface Card {
  id: string;
  kind: CardKind;
  title: string;
  body: string;
  locale: string | null;
  stage: Stage;
  stageChangedAt: string;
  published: boolean;
  /**
   * The published card this one was merged into (FB-0014), or null. A merged
   * card shows that card's `stage` and `stageChangedAt`; its own stage goes to
   * operators as `ownStage`.
   */
  mergedInto: { id: string; title: string; stage: Stage } | null;
  /** Who wrote the card: a user, or the team (an operator). */
  author: "user" | "team";
  /**
   * Number of voters. On a card with merges: the distinct people among its own
   * voters, the voters of the cards merged into it and their authors.
   */
  voters: number;
  /** Sum of vote factors; equals `voters` in V1. */
  weight: number;
  votedByMe: boolean;
  mine: boolean;
  /**
   * Own card, received, unpublished, not hidden and not filed with the tracker;
   * for operators also every card written by the team (title and body).
   */
  editable: boolean;
  /** Author and operators only: the author allowed other users to see the card once published. */
  shareable?: boolean;
  /** Only when `showAuthors` is on and `resolveNames` knows the author. */
  authorName?: string;
  createdAt: string;
  updatedAt: string;
  /** Operators only: the card's own stage (differs from `stage` while merged). */
  ownStage?: Stage;
  /** Operators only. */
  context?: CardContext | null;
  /** Operators only. */
  hidden?: boolean;
  /** Operators only: the card has been filed with the tracker. */
  filed?: boolean;
}

/** What `onCardCreated` receives. */
export interface CreatedCard extends Card {
  space: string;
  /** Null for a card written by the team. */
  authorId: string | null;
}

export interface ListInfo {
  operator: boolean;
  tracker: boolean;
  kinds: CardKind[];
  tabs: Tab[];
  visibility: Record<CardKind, VisibilityMode>;
  /** Whether "Share on the public board" starts ticked, per kind. */
  shareDefault: Record<CardKind, boolean>;
  showAuthors: boolean;
  titleMax: number;
  bodyMax: number;
}

export interface ListResult {
  cards: Card[];
  info: ListInfo;
}

export interface Limits {
  /** Per user, across all spaces, rolling 24 h window from the first create. Default 10. */
  cardsPerDay: number;
  /** Per user, across spaces; open = not done or closed, not hidden. Default 20. */
  openCardsPerUser: number;
  /** Default 500. */
  cardsPerSpacePerDay: number;
  /** Vote toggles (on and off) per user. Default 30. */
  votesPerMinute: number;
  /** Similar-card searches (`GET /similar`) per user. Default 60; a backstop, as clients debounce. */
  similarPerMinute: number;
  /** Default 120 (minimum 3). */
  titleMax: number;
  /** Default 4000. */
  bodyMax: number;
  /** Requests per operator key per minute (FB-0013). Default 120. */
  operatorKeyRequestsPerMinute: number;
}

/** Per-space overrides returned by `settings(space)`. */
export interface SpaceSettings {
  visibility?: Partial<Record<CardKind, VisibilityMode>>;
  kinds?: CardKind[];
  tabs?: Tab[];
  showAuthors?: boolean;
  updateStages?: Stage[];
  limits?: { cardsPerSpacePerDay?: number };
}

/** What the board hands a tracker. No user id, name, space or ref. */
export interface OutgoingCard {
  /**
   * Stable per card and the same on every retry (the card id). An adapter whose
   * tracker accepts an idempotency key should send it, so a retry after a lost
   * answer does not file the card twice.
   */
  key: string;
  kind: CardKind;
  title: string;
  body: string;
  context: CardContext | null;
  locale: string | null;
  fillMs: number | null;
  /** The author's choice at filing time. Later changes are enforced by the board only. */
  shareable: boolean;
  /** Written by the team, not by a user (FB-0014): the body gets the team notice. */
  byTeam: boolean;
}

export interface TrackerStatus {
  stage: Stage;
  /** The card's own publication. */
  published: boolean;
  /**
   * Ref of the canonical record, when the tracker knows it. The board shows the
   * card as merged into that card, unless an operator merged it elsewhere.
   */
  duplicateOf?: string;
  /** Published text, when the team rewrote it in the tracker. */
  title?: string;
  body?: string;
}

export interface WeightSnapshot {
  ref: string;
  source: string;
  voters: number;
  segments?: Record<string, number>;
  weight: number;
  updatedAt: string;
}

export interface Tracker {
  /** Files the card. Returns the tracker's reference for later reads and writes. */
  submit(card: OutgoingCard): Promise<{ ref: string }>;
  /** Current status per ref. Refs the tracker does not answer for are omitted. */
  statuses(refs: string[]): Promise<Map<string, TrackerStatus>>;
  /** Removes a filed card from the tracker (author delete, forgetUser). */
  withdraw?(ref: string): Promise<void>;
  pushWeights?(snapshots: WeightSnapshot[]): Promise<void>;
  weightCapability: "native" | "field" | "comment" | "none";
  /** The tracker's own changelog, for `fromTracker()`. No built-in tracker implements it yet. */
  changelog?(): Promise<ChangelogEntry[]>;
}

/** Thrown by a tracker when it asks us to slow down; sync stops for this run. */
export class TrackerBusyError extends Error {
  constructor(message = "tracker is rate limiting") {
    super(message);
    this.name = "TrackerBusyError";
  }
}

/**
 * Thrown by a tracker when it clearly did not file the card: it answered with
 * a refusal (a 4xx such as bad input), or the request never reached it. Sync
 * retries such a card with backoff. Any other error from `submit()` is an
 * unknown outcome (the card may exist in the tracker): sync stops that card
 * and reports it, and the host calls `api.refile(cardId)` after checking.
 */
export class TrackerRejectedError extends Error {
  constructor(message = "tracker rejected the card") {
    super(message);
    this.name = "TrackerRejectedError";
  }
}

export interface SyncResult {
  ran: boolean;
  reason?: "no_tracker" | "running" | "recent";
  filed: number;
  failed: number;
  read: number;
  changed: number;
  weights: number;
  throttled: boolean;
  error?: string;
}

/**
 * A change on a followed card that the follower has not seen yet: a stage
 * change (also one of the card it was merged into), or the card being merged
 * or unmerged (FB-0014). `from` and `to` are the stages the card showed
 * before and after.
 */
export interface Update {
  type: "stage" | "merged" | "unmerged";
  cardId: string;
  kind: CardKind;
  /** The card's current title. */
  title: string;
  from: Stage;
  to: Stage;
  /** Merge events: the card it was merged into (or out of), while the follower can see it. */
  mergedInto?: { id: string; title: string };
  /** When it happened, ISO 8601. */
  at: string;
}

export interface UpdatesResult {
  /** Cards with an unseen update; can exceed `updates.length`. */
  unread: number;
  /** Newest first, one per card (its latest unseen update). */
  updates: Update[];
}

/** What `onUpdate` receives. `eventId` is stable, for hosts that deduplicate. */
export interface UpdatedCard extends Update {
  eventId: string;
  space: string;
}

/** One changelog entry. Every string is plain text: set it with `textContent`, never as HTML. */
export interface ChangelogEntry {
  /** Stable: the JSON id, RSS guid or link, Atom id; else `${date}:${title}`. */
  id: string;
  /** At most 300 characters. */
  title: string;
  /** "YYYY-MM-DD" when the source gives a date only, else ISO 8601 UTC. */
  date: string;
  /** The full entry ("Read more"); http(s) only. */
  url?: string;
  /** At most 2000 characters. */
  summary?: string;
  sections: ChangelogSection[];
}

export interface ChangelogSection {
  kind: "features" | "improvements" | "fixes" | "other";
  /** Only for "other"; UIs label the known kinds themselves. */
  heading?: string;
  /** Plain text lines, at most 2000 characters each and 100 per section. */
  items: string[];
}

/** Where the changelog is read from: `fromJson`, `fromRss`, `fromTracker` or your own. */
export interface ChangelogSource {
  /** "json" | "rss" | "tracker" | your own; used in errors and config checks. */
  readonly name: string;
  /** Seconds a good read is reused. */
  readonly ttl: number;
  /** Entries in any order; the board validates, caps and sorts them. */
  read(ctx: { tracker?: Tracker }): Promise<ChangelogEntry[]>;
}

/** What `api.changelog()` and `GET /changelog` return. */
export interface ChangelogResult {
  /** Newest first, at most 50. */
  entries: ChangelogEntry[];
  /** When the entries were read; null before the first good read. */
  fetchedAt: string | null;
  /** True when the last read failed; the entries are the last good copy (or empty). */
  stale: boolean;
}

export interface BoardConfig {
  sql: Sql;
  transaction: Transaction;
  getUser: (request: Request) => BoardUser | null | Promise<BoardUser | null>;
  /**
   * Default: nobody is an operator, unless `getUser` returns `operator: true`.
   * Gets the user with the space being read or changed (no `operator` flag).
   */
  isOperator?: (user: BoardUser) => boolean | Promise<boolean>;
  /** Postgres schema for the board's tables. Default "feedback_board". */
  schema?: string;
  tracker?: Tracker;
  changelog?: ChangelogSource;
  /** e.g. Next's `after` or a platform `waitUntil`, for work after the response. */
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Enables POST /sync with `Authorization: Bearer <syncSecret>`. At least 16 characters. */
  syncSecret?: string;
  /** Label for weight snapshots. Required when the tracker pushes weight. */
  source?: string;
  /** Host lookup from user ids to display names, used only when `showAuthors` is on. */
  resolveNames?: (ids: string[]) => Promise<Map<string, string>>;
  /** Default { feature: "public", bug: "public" }. Only shareable, published cards are ever shown to others. */
  visibility?: Partial<Record<CardKind, VisibilityMode>>;
  /**
   * Whether "Share on the public board" starts ticked, per kind. Default
   * { feature: false, bug: false }: a pre-ticked box is not valid consent (FB-0009).
   */
  shareDefault?: Partial<Record<CardKind, boolean>>;
  /** Kinds users may create. Default ["feature", "bug"]. */
  kinds?: CardKind[];
  /** Tabs the client shows. Default ["feature", "bug", "changelog"]. */
  tabs?: Tab[];
  /** Show author names. Needs `resolveNames`. Default false. */
  showAuthors?: boolean;
  /** Stages that count as updates. Default ["planned", "done", "closed"]. */
  updateStages?: Stage[];
  limits?: Partial<Limits>;
  /** Runs after a card is created (after commit). Never fails the request. */
  onCardCreated?: (card: CreatedCard) => void | Promise<void>;
  /**
   * Runs once per stage change into `updateStages` and once per merge or
   * unmerge, after commit and off the
   * sync path, with the ids of the followers who can see the card. At most
   * once: a crash between commit and call loses the call. Never fails or
   * delays sync; failures go to `onError`.
   */
  onUpdate?: (card: UpdatedCard, followers: string[]) => void | Promise<void>;
  /** Hook, sync and source failures. Default console.error. */
  onError?: (error: unknown, where: { where: string; cardId?: string }) => void;
  /** Per-space overrides of display and visibility keys. */
  settings?: (space: string) => SpaceSettings | Promise<SpaceSettings>;
  /**
   * Hashed operator keys for the `feedback-board` CLI (FB-0013). Without keys,
   * `Authorization: Bearer fbk_...` is refused and operator routes need a
   * signed-in operator. Usually `parseOperatorKeys(process.env.FEEDBACK_BOARD_KEYS)`.
   */
  operatorKeys?: OperatorKey[];
  /** Runs after every request made with `Bearer fbk_...`, valid or not (a log). Never fails the request. */
  onOperatorRequest?: (request: OperatorRequest) => void | Promise<void>;
}

/** An operator key as the host stores it: the SHA-256 of the key, never the key (FB-0013). */
export interface OperatorKey {
  /** `[a-z0-9-]{1,40}`, unique. Requests made with the key act as user `key:<name>`. */
  name: string;
  /** Hex SHA-256 of the key, as `feedback-board key create` prints it. */
  sha256: string;
  /** ISO date or date-time when the key stops working (a date alone is 00:00 UTC). At most one year ahead. */
  expires: string;
  /** Only GET routes. Default false (full operator rights). */
  readOnly?: boolean;
}

/** What `onOperatorRequest` receives for each request made with `Authorization: Bearer fbk_...`. */
export interface OperatorRequest {
  /** The key's name; null when the token matches no configured key (unknown, malformed or removed). Such requests get 401. */
  key: string | null;
  method: string;
  /** The request path as received (without the query). */
  path: string;
  cardId?: string;
  /** The response status. */
  status: number;
}

/** What `api.triage()` and `GET /triage` return: user cards waiting for the team, oldest first. */
export interface TriageResult {
  cards: Card[];
}

/** What `api.get()` and `GET /cards/:id` return to an operator. */
export interface CardDetail {
  /** With operator fields (context, hidden, filed, shareable). */
  card: Card;
  /** The cards merged into this one, oldest first. */
  merged: { id: string; title: string; author: "user" | "team" }[];
}

export interface UserExport {
  userId: string;
  exportedAt: string;
  cards: {
    id: string;
    space: string;
    kind: CardKind;
    title: string;
    body: string;
    locale: string | null;
    context: CardContext | null;
    stage: Stage;
    shareable: boolean;
    published: boolean;
    hidden: boolean;
    createdAt: string;
    updatedAt: string;
  }[];
  votes: { cardId: string; cardTitle?: string; segment: string | null; factor: number; createdAt: string }[];
  follows: { cardId: string; since: string; seenAt: string }[];
}

export interface ForgetResult {
  votes: number;
  follows: number;
  cardsDeleted: number;
  cardsAnonymised: number;
}

/** One row for `importCards`: imported cards are unpublished, not shareable and skip limits. */
export interface ImportCard {
  authorId: string;
  space?: string;
  kind: CardKind;
  title: string;
  body?: string;
  locale?: string;
  context?: CardContext;
  /** ISO 8601 date and time with `Z` or an offset, e.g. `2023-01-01T00:00:00Z`; default now. */
  createdAt?: string;
}
