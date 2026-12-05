/**
 * `createBoardClient()`: the framework-free browser store (FB-0004). It talks to
 * `board.handler` under the host's base path and holds every behaviour the UIs
 * share: optimistic votes with rollback, typed errors, duplicate hints,
 * updates, changelog and hydration from server data. The web component and the
 * React hooks render from `subscribe` / `getSnapshot`; nothing here touches
 * the DOM. Create one client per page or per user, never at module level: on a
 * server a shared store would mix users.
 */
import en from "./locales/en-base.js";
import { createIntl, format, mergeMessages, type DeepPartial, type MessageIntl, type Messages, type Msg } from "./messages.js";
import { captureErrors } from "./errors-capture.js";
import type { BoardErrorDetail } from "./errors.js";
import type {
  Card,
  CardContext,
  CardKind,
  ChangelogEntry,
  ChangelogResult,
  ListInfo,
  ListResult,
  Stage,
  Update,
  UpdatesResult,
} from "./types.js";

export type { DeepPartial, FullMessages, MessageIntl, Messages, Msg, UiMessages } from "./messages.js";

export type Phase = "idle" | "loading" | "ready" | "error";

/** Every failure a mutation can resolve: the server's codes plus `network` and `server`. */
export type ClientErrorCode =
  | "invalid"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "limit"
  | "rate"
  | "network"
  | "server";

export interface ClientError {
  code: ClientErrorCode;
  /** The server's detail: which limit, field, max, seconds to wait. */
  detail?: BoardErrorDetail;
  /** From the catalogue, in the client's locale. Hosts with their own i18n translate `code` and `detail`. */
  message: string;
}

/** Mutations never reject on HTTP or network failures; they resolve one of these. */
export type Result<T> = { ok: true; value: T } | { ok: false; error: ClientError };

export type VoteCounts = Pick<Card, "voters" | "weight" | "votedByMe">;
export type Busy = "vote" | "edit" | "remove" | "operator";
/** `merge` covers unmerge too (FB-0014). */
export type OperatorAction = "hide" | "publish" | "stage" | "merge";

export interface ListState {
  phase: Phase;
  /** A reload is running; `cards` still holds the previous list. */
  reloading: boolean;
  cards: Card[];
  error: ClientError | null;
  loadedAt: number | null;
  creating: boolean;
  /** Card ids with a request running, by action. */
  busy: Record<string, Busy>;
}

export interface HintsState {
  text: string;
  phase: Phase | "waiting";
  cards: Card[];
}

export interface UpdatesState {
  phase: Phase;
  updates: Update[];
  /** Cards with an unseen update; can exceed `updates.length`. */
  unseen: number;
  error: ClientError | null;
  loadedAt: number | null;
}

export interface ChangelogState {
  phase: Phase;
  entries: ChangelogEntry[];
  /** The server served its last good copy because the source failed. */
  stale: boolean;
  error: ClientError | null;
  loadedAt: number | null;
}

/**
 * Immutable. `getSnapshot()` returns the same object until something changes;
 * each slice keeps its reference while another slice changes.
 */
export interface BoardSnapshot {
  /** From the last list response; null before one. */
  info: ListInfo | null;
  lists: Record<CardKind, ListState>;
  hints: Record<CardKind, HintsState>;
  updates: UpdatesState;
  changelog: ChangelogState;
}

/** What `board.api.*` returned on the server, passed to the client as props. */
export interface BoardInitialData {
  /** Server time when the data was read, ISO 8601. */
  at: string;
  feature?: ListResult;
  bug?: ListResult;
  updates?: UpdatesResult;
  changelog?: ChangelogResult;
}

export interface BoardClientOptions {
  /** Where `board.handler` is mounted, e.g. "/api/feedback". */
  baseUrl: string;
  /** Default `globalThis.fetch`; wrap it to add headers or tokens. */
  fetch?: typeof fetch;
  /** BCP 47, for messages and `Intl`, and sent as a new card's locale. Default "en". */
  locale?: string;
  /** Merged over English. */
  messages?: DeepPartial<Messages>;
  initial?: BoardInitialData;
  /**
   * Context added to each new card, shown to the team only. In a browser the
   * client adds `page` (path only, no query or hash) and `appVersion` to every
   * card, and `browser`, `viewport` and `language` to bug reports; these
   * values override the automatic ones. A function (the host hook) is called
   * for each card and may be async: one that throws or takes over 500 ms is
   * skipped and the card is still sent. Keep emails and tokens out of keys and
   * values. `false` sends no automatic context.
   */
  context?: CardContext | (() => CardContext | Promise<CardContext>) | false;
  /** Your app's version or build, sent as `appVersion` with every card. */
  appVersion?: string;
  /**
   * Bug reports carry up to three uncaught errors and unhandled rejections of
   * the last 10 minutes (`error1`..`error3`: message, file and line). Default
   * true in a browser; `false` (or `context: false`) sends none.
   */
  captureErrors?: boolean;
  /**
   * Called when the context hook throws or takes over 500 ms (`where:
   * "context"`); the card is still sent without the hook's values. Default
   * `console.error`.
   */
  onError?: (error: unknown, where: { where: "context" }) => void;
  /** Default 300. */
  hintDebounceMs?: number;
  /** Default 3. */
  hintMinLength?: number;
}

export interface NewCardInput {
  kind: CardKind;
  title: string;
  body?: string;
  /** Overrides automatic and host values. */
  context?: CardContext;
  /** Context keys the user removed in the form: left out of the request. */
  omitContext?: string[];
  /**
   * The context the user saw, from `previewContext`. When given, the card
   * carries exactly this minus `omitContext`: no automatic, host or
   * `context` values are added, so nothing the user did not see is sent.
   */
  shownContext?: CardContext;
  /** Passed through to the server as is. */
  shareable?: boolean;
}

/** A card written by the team (operators only, FB-0014): no context, no fill time. */
export interface TeamCardInput {
  kind: CardKind;
  title: string;
  body?: string;
}

/** What the author may change; sent as is. */
export interface CardEditInput {
  title?: string;
  body?: string;
  shareable?: boolean;
}

export interface BoardClient {
  subscribe(listener: () => void): () => void;
  getSnapshot(): BoardSnapshot;
  /** Fetches the list unless it is loaded or loading. */
  load(kind: CardKind): Promise<void>;
  /** Fetches the list again, keeping the old cards visible meanwhile. */
  reload(kind: CardKind): Promise<void>;
  create(input: NewCardInput): Promise<Result<Card>>;
  /**
   * The context a new card of `kind` would carry, with the card's own
   * `context`, after the size guard: what a form shows the user.
   */
  previewContext(kind: CardKind, context?: CardContext): Promise<CardContext>;
  edit(cardId: string, input: CardEditInput): Promise<Result<Card>>;
  remove(cardId: string): Promise<Result<void>>;
  /**
   * Optimistic; one request in flight per card, the last intent wins. On a
   * merged card the vote goes to the card it was merged into (`voteTarget`).
   */
  vote(cardId: string, on: boolean): Promise<Result<VoteCounts>>;
  /** Debounced similar-card search while the user types a title. */
  setHintText(kind: CardKind, text: string): void;
  clearHints(kind: CardKind): void;
  loadUpdates(): Promise<void>;
  /** Optimistic; all updates when `cardIds` is omitted. */
  markSeen(cardIds?: string[]): Promise<Result<void>>;
  loadChangelog(): Promise<void>;
  operator: {
    hide(cardId: string, on?: boolean): Promise<Result<Card>>;
    publish(cardId: string, options?: { on?: boolean; title?: string; body?: string }): Promise<Result<Card>>;
    setStage(cardId: string, stage: Stage): Promise<Result<Card>>;
    /** Merges the card into `into`, or moves it there (FB-0014). */
    merge(cardId: string, into: string): Promise<Result<Card>>;
    unmerge(cardId: string): Promise<Result<Card>>;
    /** Cards `cardId` can be merged into that match `text`: similar search without the card, merged cards and cards other users cannot see. */
    mergeTargets(cardId: string, text: string): Promise<Result<Card[]>>;
    /** Writes a card as the team: published at once, shared, author "team". */
    createTeamCard(input: TeamCardInput): Promise<Result<Card>>;
  };
  /**
   * Writes server data as ready slices, unless a slice holds data loaded later.
   * `quiet` (for render-time use) fills only idle slices and notifies nobody
   * until the next notifying change.
   */
  hydrate(data: BoardInitialData, options?: { quiet?: boolean }): void;
  /** A card by id from any list or hint. */
  getCard(cardId: string): Card | undefined;
  stageName(kind: CardKind, stage: Stage): string;
  /** The error's message in the current locale. */
  describe(error: Pick<ClientError, "code" | "detail">): string;
  setLocale(locale: string, messages?: DeepPartial<Messages>): void;
  readonly locale: string;
  readonly messages: Messages;
  readonly intl: MessageIntl;
}

const KINDS: CardKind[] = ["feature", "bug"];
const CODES: ClientErrorCode[] = ["invalid", "unauthorized", "forbidden", "not_found", "conflict", "limit", "rate"];
const HINT_CACHE = 20;
const HINT_TTL = 60_000;
/** Least time between two similar searches: at most 60 a minute, the server's default `similarPerMinute`. */
const HINT_GAP = 1_000;

type Feed = "updates" | "changelog";
const FEEDS: Feed[] = ["updates", "changelog"];
/** The slice fields a server answer (or hydration data) fills, per feed. */
const feedFields = {
  updates: (v: UpdatesResult) => ({ updates: v.updates, unseen: v.unread }),
  changelog: (v: ChangelogResult) => ({ entries: v.entries, stale: v.stale }),
};

/** Which operator actions the server allows this user. With a tracker the stage stays with the tracker (FB-0009). */
export function operatorActions(info: ListInfo | null): OperatorAction[] {
  return !info?.operator ? [] : info.tracker ? ["hide", "publish", "merge"] : ["hide", "publish", "stage", "merge"];
}

/**
 * The card a vote on `card` acts on: the card it was merged into, unless the
 * viewer voted on the merged card itself (that vote can still be removed there).
 */
export function voteTarget(card: Card): string {
  return card.mergedInto && !card.votedByMe ? card.mergedInto.id : card.id;
}

const list = (): ListState => ({ phase: "idle", reloading: false, cards: [], error: null, loadedAt: null, creating: false, busy: {} });
const hints = (): HintsState => ({ text: "", phase: "idle", cards: [] });
const counts = (c: Card): VoteCounts => ({ voters: c.voters, weight: c.weight, votedByMe: c.votedByMe });

interface VoteState {
  confirmed: VoteCounts | null;
  intent: boolean;
  waiters: ((done: VoteDone) => void)[];
}

/** A finished vote and the last intent for its card: every waiter gets the same result. */
interface VoteDone {
  r: Result<VoteCounts>;
  intent: boolean;
}

export function createBoardClient(options: BoardClientOptions): BoardClient {
  const base = options.baseUrl.replace(/\/+$/, "");
  const debounce = options.hintDebounceMs ?? 300;
  const minLength = options.hintMinLength ?? 3;
  const listeners = new Set<() => void>();
  const votes = new Map<string, VoteState>();
  const listSeq = { feature: 0, bug: 0 };
  const listRuns: Partial<Record<CardKind, Promise<void>>> = {};
  let lastHintAt = -Infinity; // when the last similar search started, any kind
  const hintRun: Record<CardKind, { seq: number; timer?: ReturnType<typeof setTimeout>; abort?: AbortController }> = {
    feature: { seq: 0 },
    bug: { seq: 0 },
  };
  const hintCache = new Map<string, { at: number; cards: Card[] }>();
  const fillStart: Partial<Record<CardKind, number>> = {};
  let messages: Messages;
  let intl: MessageIntl;
  let locale: string;
  let dirty = false;
  const feedRuns: Partial<Record<Feed, Promise<void>>> = {};

  let snap: BoardSnapshot = {
    info: null,
    lists: { feature: list(), bug: list() },
    hints: { feature: hints(), bug: hints() },
    updates: { phase: "idle", updates: [], unseen: 0, error: null, loadedAt: null },
    changelog: { phase: "idle", entries: [], stale: false, error: null, loadedAt: null },
  };

  function emit() {
    dirty = false;
    for (const l of [...listeners]) l();
  }
  function set(next: Partial<BoardSnapshot>, notify = true) {
    snap = { ...snap, ...next };
    if (notify) emit();
  }
  const setList = (kind: CardKind, patch: Partial<ListState>, notify = true) =>
    set({ lists: { ...snap.lists, [kind]: { ...snap.lists[kind], ...patch } } }, notify);
  const setHints = (kind: CardKind, next: HintsState) => set({ hints: { ...snap.hints, [kind]: next } });

  function describe(error: Pick<ClientError, "code" | "detail">): string {
    // Messages without params ignore them, so one call covers every code.
    return format(messages.errors[error.code] as Msg<BoardErrorDetail>, error.detail ?? {}, intl);
  }
  const fail = (code: ClientErrorCode, detail?: BoardErrorDetail): { ok: false; error: ClientError } => {
    const error: ClientError = { code, message: "" };
    if (detail) error.detail = detail;
    error.message = describe(error);
    return { ok: false, error };
  };

  async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Result<T>> {
    let res: Response;
    try {
      const init: RequestInit = { method, credentials: "same-origin" };
      if (signal) init.signal = signal;
      // The server rejects writes without a JSON content type (cross-site form posts).
      if (method === "POST" || method === "PATCH") {
        init.headers = { "content-type": "application/json" };
        init.body = JSON.stringify(body ?? {});
      }
      res = await (options.fetch ?? fetch)(base + path, init);
    } catch {
      return fail("network");
    }
    if (res.status === 204) return { ok: true, value: undefined as T };
    let json: any = null;
    try {
      json = await res.json();
    } catch {
      // not JSON: a login page, a proxy page or a crash
    }
    if (res.ok && json !== null) return { ok: true, value: json as T };
    const err = json?.error;
    if (!CODES.includes(err?.code)) {
      const r = fail(res.status === 401 ? "unauthorized" : "server");
      // For the developer wiring the board up: the code stays, the message says where to look.
      if (json === null) {
        r.error.message += ` (HTTP ${res.status}, not JSON: a login redirect or middleware covering the board's base URL, a wrong base-url, or a server crash)`;
      }
      return r;
    }
    const detail: BoardErrorDetail | undefined = err.detail ? { ...err.detail } : undefined;
    const retry = Number(res.headers.get("retry-after"));
    if (err.code === "rate" && retry > 0 && !detail?.retryAfter) return fail("rate", { ...detail, retryAfter: retry });
    return fail(err.code, detail);
  }

  /** Applies `fn` to the card wherever it appears (lists and hints). */
  function patchCard(id: string, fn: (c: Card) => Card | null) {
    const map = (cards: Card[]) => {
      if (!cards.some((c) => c.id === id)) return cards;
      return cards.flatMap((c) => (c.id === id ? (fn(c) ?? []) : [c]));
    };
    const lists = { ...snap.lists };
    const hs = { ...snap.hints };
    for (const k of KINDS) {
      const cards = map(lists[k].cards);
      if (cards !== lists[k].cards) lists[k] = { ...lists[k], cards };
      const hc = map(hs[k].cards);
      if (hc !== hs[k].cards) hs[k] = { ...hs[k], cards: hc };
    }
    set({ lists, hints: hs });
  }

  function setBusy(id: string, busy: Busy | null) {
    for (const k of KINDS) {
      const l = snap.lists[k];
      if (!l.cards.some((c) => c.id === id) && !l.busy[id]) continue;
      const next = { ...l.busy };
      if (busy) next[id] = busy;
      else delete next[id];
      setList(k, { busy: next }, false);
    }
    emit();
  }

  function getCard(id: string): Card | undefined {
    for (const k of KINDS) {
      const c = snap.lists[k].cards.find((c) => c.id === id) ?? snap.hints[k].cards.find((c) => c.id === id);
      if (c) return c;
    }
    return undefined;
  }

  function fetchList(kind: CardKind): Promise<void> {
    const seq = ++listSeq[kind];
    const l = snap.lists[kind];
    setList(kind, l.phase === "ready" || l.cards.length ? { reloading: true } : { phase: "loading" });
    const run = call<ListResult>("GET", `/cards?kind=${kind}`).then((r) => {
      if (seq !== listSeq[kind]) return;
      delete listRuns[kind];
      if (r.ok) {
        snap = { ...snap, info: r.value.info };
        setList(kind, { phase: "ready", reloading: false, cards: r.value.cards, error: null, loadedAt: Date.now() });
      } else {
        const keep = snap.lists[kind].loadedAt !== null;
        setList(kind, { phase: keep ? "ready" : "error", reloading: false, error: r.error });
      }
    });
    return (listRuns[kind] = run);
  }

  /** Sends a new card, inserts it into its list and reloads that list. */
  async function post(kind: CardKind, body: Record<string, unknown> | Promise<Record<string, unknown>>): Promise<Result<Card>> {
    setList(kind, { creating: true });
    let r: Result<{ card: Card }>;
    try {
      r = await call<{ card: Card }>("POST", "/cards", await body);
    } catch {
      // The context module did not load (offline, or an old chunk gone after a deploy).
      r = fail("network");
    }
    setList(kind, { creating: false }, !r.ok);
    if (!r.ok) return r;
    const card = r.value.card;
    delete fillStart[kind];
    const l = snap.lists[kind];
    setList(kind, { cards: [card, ...l.cards.filter((c) => c.id !== card.id)] }, false);
    client.clearHints(kind);
    void fetchList(kind);
    return { ok: true, value: card };
  }

  /** Shared path of edit, remove and operator actions: busy, request, apply, reload. */
  async function mutate(id: string, busy: Busy, method: string, path: string, body?: unknown): Promise<Result<Card>> {
    const kind = getCard(id)?.kind;
    setBusy(id, busy);
    const r = await call<{ card: Card }>(method, path, body);
    setBusy(id, null);
    if (!r.ok) return r;
    const card = r.value?.card;
    if (card) {
      patchCard(id, (c) => ({ ...c, ...card }));
      votes.delete(id);
    } else patchCard(id, () => null);
    const k = card?.kind ?? kind;
    if (k) void fetchList(k);
    return { ok: true, value: card as Card };
  }

  /** The optimistic vote on exactly `id`. */
  function vote(id: string, on: boolean, card: Card | undefined): Promise<VoteDone> {
    let st = votes.get(id);
    if (!st && card && card.votedByMe === on) return Promise.resolve({ r: { ok: true, value: counts(card) }, intent: on });
    const step = on ? 1 : -1;
    patchCard(id, (c) => (c.votedByMe === on ? c : { ...c, votedByMe: on, voters: c.voters + step, weight: c.weight + step }));
    return new Promise((resolve) => {
      if (!st) {
        st = { confirmed: card ? counts(card) : null, intent: on, waiters: [] };
        votes.set(id, st);
        setBusy(id, "vote");
        void sendVote(id, st);
      }
      st.intent = on;
      st.waiters.push(resolve);
    });
  }

  async function sendVote(id: string, st: VoteState) {
    for (;;) {
      const on = st.intent;
      const r = await call<{ card: Card }>("POST", `/cards/${id}/vote`, { on });
      if (!r.ok) {
        const back = st.confirmed;
        if (back) patchCard(id, (c) => ({ ...c, ...back }));
        return finish(id, st, r);
      }
      st.confirmed = counts(r.value.card);
      if (st.intent === on) {
        patchCard(id, (c) => ({ ...c, ...r.value.card }));
        return finish(id, st, { ok: true, value: st.confirmed });
      }
    }
  }
  function finish(id: string, st: VoteState, r: Result<VoteCounts>) {
    votes.delete(id);
    setBusy(id, null);
    for (const w of st.waiters) w({ r, intent: st.intent });
  }

  function hydrate(data: BoardInitialData, opts: { quiet?: boolean } = {}) {
    const at = Date.parse(data.at) || Date.now();
    const fresh = (s: { phase: string; loadedAt: number | null }) =>
      opts.quiet ? s.phase === "idle" : s.loadedAt === null || s.loadedAt < at;
    let changed = false;
    for (const k of KINDS) {
      const d = data[k];
      if (d && fresh(snap.lists[k])) {
        snap = { ...snap, info: d.info };
        setList(k, { phase: "ready", cards: d.cards, error: null, loadedAt: at }, false);
        changed = true;
      }
    }
    for (const k of FEEDS) {
      const d = data[k];
      if (d && fresh(snap[k])) {
        set({ [k]: { phase: "ready", ...feedFields[k](d as never), error: null, loadedAt: at } }, false);
        changed = true;
      }
    }
    if (opts.quiet) dirty ||= changed;
    else if (changed || dirty) emit();
  }

  function setLocale(next: string, over?: DeepPartial<Messages>) {
    locale = next;
    messages = mergeMessages(en, over);
    intl = createIntl(next);
  }
  setLocale(options.locale ?? "en", options.messages);
  if (options.initial) hydrate(options.initial);
  if (options.captureErrors !== false && options.context !== false) captureErrors();

  /**
   * Loads the updates or the changelog slice, one request at a time. A failure
   * keeps data loaded before (phase "ready" with the error).
   */
  function loadFeed(key: Feed): Promise<void> {
    const run = feedRuns[key];
    if (run) return run;
    const s0 = snap[key];
    set({ [key]: { ...s0, phase: s0.loadedAt === null ? "loading" : s0.phase } });
    return (feedRuns[key] = call<never>("GET", `/${key}`).then((r) => {
      delete feedRuns[key];
      const s = snap[key];
      set({
        [key]: r.ok
          ? { phase: "ready", ...feedFields[key](r.value), error: null, loadedAt: Date.now() }
          : { ...s, phase: s.loadedAt === null ? "error" : "ready", error: r.error },
      });
    }));
  }

  /** Loaded on first use: only users who write a card need it (keeps `/client` small). */
  const contextFor = (kind: CardKind, input?: CardContext, omit?: string[], shown?: CardContext) =>
    import("./card-context.js").then((m) => m.contextFor(options, kind, input, omit, shown));

  const client: BoardClient = {
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    getSnapshot: () => snap,
    load(kind) {
      const l = snap.lists[kind];
      if (listRuns[kind]) return listRuns[kind];
      return l.phase === "idle" || l.phase === "error" ? fetchList(kind) : Promise.resolve();
    },
    reload: fetchList,

    create(input) {
      const { kind } = input;
      // JSON.stringify leaves out an undefined body or shareable.
      const body: Record<string, unknown> = { kind, title: input.title, body: input.body, shareable: input.shareable, locale };
      const started = fillStart[kind];
      if (started !== undefined) body.fillMs = Math.max(0, Date.now() - started);
      return post(
        kind,
        contextFor(kind, input.context, input.omitContext, input.shownContext).then((context) => (Object.keys(context).length ? { ...body, context } : body)),
      );
    },
    previewContext: (kind, context) => contextFor(kind, context),
    edit: (id, input) => mutate(id, "edit", "PATCH", `/cards/${id}`, input),
    async remove(id) {
      const r = await mutate(id, "remove", "DELETE", `/cards/${id}`);
      return r.ok ? { ok: true, value: undefined } : r;
    },

    vote(id, on) {
      const card = getCard(id);
      if (card?.mine) return Promise.resolve(fail("forbidden"));
      const to = card && voteTarget(card);
      if (to && to !== id) {
        const p = client.vote(to, on);
        // Not in a list (e.g. beyond the done window): reload to show the new count.
        return getCard(to) ? p : p.finally(() => fetchList(card.kind));
      }
      return vote(id, on, card).then(({ r, intent }) => {
        // A merge this client has not seen yet: the server names the target.
        const into = !r.ok && r.error.code === "conflict" ? r.error.detail?.mergedInto : undefined;
        if (!into || into === id) return r;
        if (card) void fetchList(card.kind);
        // The last intent wins: every waiter gets the same refusal, so all act on the final intent.
        // A final "off" leaves things as they were before the first click: nothing to send.
        if (intent) return client.vote(into, true);
        const now = getCard(id); // rolled back to the confirmed state
        return now ? { ok: true as const, value: counts(now) } : r;
      });
    },

    setHintText(kind, text) {
      const t = text.trim();
      fillStart[kind] ??= Date.now();
      const run = hintRun[kind];
      if (t === snap.hints[kind].text && snap.hints[kind].phase !== "idle") return;
      clearTimeout(run.timer);
      run.abort?.abort();
      const seq = ++run.seq;
      if (t.length < minLength) return setHints(kind, { text: t, phase: "idle", cards: [] });
      const key = `${kind}\n${t.toLowerCase()}`;
      const hit = hintCache.get(key);
      if (hit && Date.now() - hit.at < HINT_TTL) return setHints(kind, { text: t, phase: "ready", cards: hit.cards });
      setHints(kind, { text: t, phase: "waiting", cards: snap.hints[kind].cards });
      run.timer = setTimeout(async () => {
        lastHintAt = Date.now();
        const abort = (run.abort = new AbortController());
        setHints(kind, { ...snap.hints[kind], phase: "loading" });
        const r = await call<{ cards: Card[] }>("GET", `/similar?kind=${kind}&q=${encodeURIComponent(t)}`, undefined, abort.signal);
        if (seq !== run.seq) return;
        if (r.ok) {
          hintCache.delete(key);
          hintCache.set(key, { at: Date.now(), cards: r.value.cards });
          if (hintCache.size > HINT_CACHE) hintCache.delete(hintCache.keys().next().value!);
        }
        setHints(kind, { text: t, phase: r.ok ? "ready" : "error", cards: r.ok ? r.value.cards : [] });
      }, Math.max(debounce, lastHintAt + HINT_GAP - Date.now()));
    },
    clearHints(kind) {
      const run = hintRun[kind];
      clearTimeout(run.timer);
      run.abort?.abort();
      run.seq++;
      if (snap.hints[kind].phase !== "idle" || snap.hints[kind].text) setHints(kind, hints());
    },

    loadUpdates: () => loadFeed("updates"),
    async markSeen(cardIds) {
      const before = snap.updates;
      const ids = cardIds && new Set(cardIds);
      const left = ids ? before.updates.filter((u) => !ids.has(u.cardId)) : [];
      const unseen = ids ? Math.max(0, before.unseen - (before.updates.length - left.length)) : 0;
      set({ updates: { ...before, updates: left, unseen } });
      const r = await call<{ unread: number }>("POST", "/updates/seen", ids ? { cardIds } : {});
      const now = snap.updates;
      if (!r.ok) {
        set({ updates: { ...now, updates: before.updates, unseen: before.unseen } });
        return r;
      }
      if (r.value.unread !== now.unseen) set({ updates: { ...now, unseen: r.value.unread } });
      return { ok: true, value: undefined };
    },

    loadChangelog: () => loadFeed("changelog"),

    operator: {
      hide: (id, on = true) => mutate(id, "operator", "POST", `/cards/${id}/hide`, { on }),
      publish: (id, opts = {}) => mutate(id, "operator", "POST", `/cards/${id}/publish`, opts),
      setStage: (id, stage) => mutate(id, "operator", "POST", `/cards/${id}/stage`, { stage }),
      merge: (id, into) => mutate(id, "operator", "POST", `/cards/${id}/merge`, { into }),
      unmerge: (id) => mutate(id, "operator", "POST", `/cards/${id}/unmerge`, {}),
      async mergeTargets(id, text) {
        const card = getCard(id);
        if (!card) return fail("not_found");
        const r = await call<{ cards: Card[] }>("GET", `/similar?kind=${card.kind}&q=${encodeURIComponent(text)}`);
        if (!r.ok) return r;
        // Only a card other users see can receive merges (FB-0014). The search runs as a
        // user, so it also returns the viewer's own cards that others may not see yet;
        // `shareable` is sent only for those, so other users' cards stay in.
        const mode = snap.info?.visibility[card.kind];
        const shown = (x: Card) =>
          x.published && !x.hidden &&
          (x.author === "team" || (x.shareable !== false && (mode === "public" || (mode === "resolved" && x.stage === "done"))));
        return { ok: true, value: r.value.cards.filter((x) => x.id !== id && !x.mergedInto && shown(x)) };
      },
      // JSON.stringify leaves out an undefined body.
      createTeamCard: ({ kind, title, body }) => post(kind, { kind, title, body, locale, asTeam: true }),
    },

    hydrate,
    getCard,
    stageName: (kind, stage) => messages.stages[kind][stage],
    describe,
    setLocale(next, over) {
      setLocale(next, over);
      set({});
    },
    get locale() {
      return locale;
    },
    get messages() {
      return messages;
    },
    get intl() {
      return intl;
    },
  };
  return client;
}
