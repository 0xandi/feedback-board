/**
 * Runs one parameterised SQL statement and returns its rows. Wrap whatever the
 * host already uses:
 *
 *   node-postgres: (text, params) => pool.query(text, params).then((r) => r.rows)
 *   Prisma:        (text, params) => prisma.$queryRawUnsafe(text, ...params)
 *   PGlite:        (text, params) => pg.query(text, params).then((r) => r.rows)
 *
 * The board only ever passes values as parameters, never inside the text.
 */
export type Sql = (
  text: string,
  params: unknown[],
) => Promise<Record<string, unknown>[]>;

/** The signed-in user, as the host knows them. The board stores only the id. */
export interface BoardUser {
  id: string;
}

export type CardKind = "feature" | "bug";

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

export interface NewCard {
  kind: CardKind;
  title: string;
  body?: string;
  /** How long the user spent filling the form, in ms (some trackers check it). */
  fillMs?: number;
}

/** What a user sees. Never carries another user's id. */
export interface Card {
  id: string;
  kind: CardKind;
  title: string;
  body: string;
  stage: Stage;
  votes: number;
  votedByMe: boolean;
  mine: boolean;
  /** Only when `showAuthors` is on and `resolveNames` knows the author. */
  authorName?: string;
  createdAt: string;
}

/** What the board hands a tracker. No user id, no scope id. */
export interface OutgoingCard {
  kind: CardKind;
  title: string;
  body: string;
  fillMs: number | null;
}

export interface TrackerState {
  stage: Stage;
  /** True when the tracker says the card may be shown to other users. */
  public: boolean;
}

export interface Tracker {
  /** Files the card. Returns the tracker's reference for later status reads. */
  submit(card: OutgoingCard): Promise<{ ref: string }>;
  /** Current state per ref. Refs the tracker does not answer for are omitted. */
  statuses(refs: string[]): Promise<Map<string, TrackerState>>;
}

/** Thrown by a tracker when it asks us to slow down; sync stops pushing for this run. */
export class TrackerBusyError extends Error {
  constructor(message = "tracker is rate limiting") {
    super(message);
    this.name = "TrackerBusyError";
  }
}

export interface BoardConfig {
  sql: Sql;
  /** Leave out to keep cards local (no sync, stages never move). */
  tracker?: Tracker;
  /** Postgres schema for the board's tables. Default "feedback_board". */
  schema?: string;
  /**
   * Which other users' cards a user sees. A user always sees their own.
   * - "approved" (default): only cards the tracker marked public
   * - "all": every card of a public kind in the same scope
   */
  visibility?: "approved" | "all";
  /** Kinds other users may see at all. Default ["feature"]: bugs stay private. */
  publicKinds?: CardKind[];
  /** Show author names on cards. Needs `resolveNames`. Default false. */
  showAuthors?: boolean;
  /** Host lookup from user ids to display names, used only when `showAuthors` is on. */
  resolveNames?: (userIds: string[]) => Promise<Map<string, string>>;
  limits?: {
    /** Cards one user may create per scope per 24 hours. Default 10. */
    cardsPerDay?: number;
    titleMax?: number;
    bodyMax?: number;
  };
  /** Cards pushed to the tracker per `sync()` call. Default 4. */
  pushPerSync?: number;
}

export interface SyncResult {
  pushed: number;
  failed: number;
  updated: number;
  /** True when the tracker asked us to slow down; the rest goes next run. */
  throttled: boolean;
}
