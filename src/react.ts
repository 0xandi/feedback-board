"use client";
/**
 * `feedback-board/react`: thin hooks over `createBoardClient()`. They return
 * data and actions, never markup or text, so hosts build the board in their
 * own design system and i18n. React is an optional peer dependency (>= 19).
 */
import { createContext, createElement, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

import {
  createBoardClient,
  operatorActions,
  type BoardClient,
  type BoardClientOptions,
  type BoardInitialData,
  type BoardSnapshot,
  type ClientError,
  type HintsState,
  type OperatorAction,
  type Phase,
  type Result,
  type VoteCounts,
} from "./client.js";
import { STAGES, type Card, type CardKind, type ChangelogEntry, type ListInfo, type Stage, type Update } from "./types.js";

const BoardContext = createContext<BoardClient | null>(null);

export interface BoardProviderProps {
  /** A client you created; otherwise one is created once per mount from `options` and `initial`. */
  client?: BoardClient;
  /** Serialisable options (`baseUrl`, `locale`) can come from a server component. */
  options?: BoardClientOptions;
  initial?: BoardInitialData;
  children?: ReactNode;
}

/** Holds one client per mount. Never a module-level client: on the server it would mix users. */
export function BoardProvider({ client, options, initial, children }: BoardProviderProps) {
  const [own] = useState(() => client ?? createBoardClient({ ...(options ?? { baseUrl: "" }), ...(initial ? { initial } : {}) }));
  const value = client ?? own;
  const locale = options?.locale;
  useEffect(() => {
    if (locale && locale !== value.locale) value.setLocale(locale, options?.messages);
    // messages are compared by locale only: an inline object would change every render
  }, [value, locale]);
  return createElement(BoardContext.Provider, { value }, children);
}

/** The client of the nearest `BoardProvider`. */
export function useBoardClient(): BoardClient {
  const client = useContext(BoardContext);
  if (!client) throw new Error("feedback-board: wrap this component in <BoardProvider>");
  return client;
}

function useSlice<T>(select: (s: BoardSnapshot) => T): T {
  const client = useBoardClient();
  const get = () => select(client.getSnapshot());
  return useSyncExternalStore(client.subscribe, get, get);
}

/**
 * Hydrates the provider's client from server data, for a page under a
 * layout-level provider. Idle slices are filled during render (nothing has
 * read them yet), so the first render already shows the data and nothing is
 * fetched; slices loaded earlier take the data in an effect if it is newer.
 */
export function useHydrate(initial: BoardInitialData | undefined): void {
  const client = useBoardClient();
  const done = useRef<BoardInitialData | undefined>(undefined);
  if (initial && done.current !== initial) {
    done.current = initial;
    client.hydrate(initial, { quiet: true });
  }
  useEffect(() => {
    if (initial) client.hydrate(initial);
  }, [client, initial]);
}

export interface UseBoard {
  phase: Phase;
  reloading: boolean;
  cards: Card[];
  byStage: Record<Stage, Card[]>;
  error: ClientError | null;
  info: ListInfo | null;
  operatorActions: OperatorAction[];
  creating: boolean;
  busy: Record<string, string>;
  create: BoardClient["create"];
  edit: BoardClient["edit"];
  remove: BoardClient["remove"];
  reload(): Promise<void>;
  operator: BoardClient["operator"];
  isEditable(card: Card): boolean;
  isUnseen(cardId: string): boolean;
}

/** One kind's cards and actions. Loads on mount when nothing is loaded yet. */
export function useBoard(kind: CardKind): UseBoard {
  const client = useBoardClient();
  const list = useSlice((s) => s.lists[kind]);
  const info = useSlice((s) => s.info);
  const updates = useSlice((s) => s.updates.updates);
  useEffect(() => {
    if (client.getSnapshot().lists[kind].phase === "idle") void client.load(kind);
  }, [client, kind]);
  const byStage = useMemo(() => {
    const out = Object.fromEntries(STAGES.map((s) => [s, [] as Card[]])) as Record<Stage, Card[]>;
    for (const card of list.cards) out[card.stage].push(card);
    return out;
  }, [list.cards]);
  const unseen = useMemo(() => new Set(updates.map((u) => u.cardId)), [updates]);
  const actions = useMemo(() => ({ reload: () => client.reload(kind) }), [client, kind]);
  return {
    phase: list.phase,
    reloading: list.reloading,
    cards: list.cards,
    byStage,
    error: list.error,
    info,
    operatorActions: useMemo(() => operatorActions(info), [info]),
    creating: list.creating,
    busy: list.busy,
    create: client.create,
    edit: client.edit,
    remove: client.remove,
    reload: actions.reload,
    operator: client.operator,
    isEditable,
    isUnseen: useMemo(() => (id: string) => unseen.has(id), [unseen]),
  };
}

const isEditable = (card: Card) => card.editable;

export interface UseVote {
  voted: boolean;
  voters: number;
  weight: number;
  /** A vote request for this card is running. */
  pending: boolean;
  /** The user's own card, or the card is not in the store. */
  disabled: boolean;
  toggle(): Promise<Result<VoteCounts>>;
}

/** The vote of one card from any list or hint. Optimistic: `voted` changes at once. */
export function useVote(cardId: string): UseVote {
  const client = useBoardClient();
  const card = useSlice(() => client.getCard(cardId));
  const pending = useSlice((s) => s.lists.feature.busy[cardId] === "vote" || s.lists.bug.busy[cardId] === "vote");
  const toggle = useMemo(
    () => () => client.vote(cardId, !(client.getCard(cardId)?.votedByMe ?? false)),
    [client, cardId],
  );
  return {
    voted: card?.votedByMe ?? false,
    voters: card?.voters ?? 0,
    weight: card?.weight ?? 0,
    pending,
    disabled: !card || card.mine,
    toggle,
  };
}

/** Similar existing cards while the user types `text`; cleared on unmount. */
export function useDuplicateHints(kind: CardKind, text: string): Pick<HintsState, "phase" | "cards"> {
  const client = useBoardClient();
  const hints = useSlice((s) => s.hints[kind]);
  useEffect(() => {
    client.setHintText(kind, text);
  }, [client, kind, text]);
  useEffect(() => () => client.clearHints(kind), [client, kind]);
  return { phase: hints.phase, cards: hints.cards };
}

const STALE_MS = 60_000;

export interface UseUpdates {
  phase: Phase;
  updates: Update[];
  /** For a nav badge. */
  unseen: number;
  markSeen: BoardClient["markSeen"];
  reload: BoardClient["loadUpdates"];
}

/**
 * Updates on cards the user follows. Loads on mount when idle and again when
 * the page becomes visible after a minute; never polls.
 */
export function useUpdates(): UseUpdates {
  const client = useBoardClient();
  const u = useSlice((s) => s.updates);
  useEffect(() => {
    if (client.getSnapshot().updates.phase === "idle") void client.loadUpdates();
    const onVisible = () => {
      const { loadedAt } = client.getSnapshot().updates;
      if (document.visibilityState === "visible" && (loadedAt === null || Date.now() - loadedAt > STALE_MS)) void client.loadUpdates();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [client]);
  return { phase: u.phase, updates: u.updates, unseen: u.unseen, markSeen: client.markSeen, reload: client.loadUpdates };
}

export interface UseChangelog {
  phase: Phase;
  entries: ChangelogEntry[];
  stale: boolean;
  error: ClientError | null;
  reload: BoardClient["loadChangelog"];
}

/** The changelog. Loads on mount when idle. */
export function useChangelog(): UseChangelog {
  const client = useBoardClient();
  const c = useSlice((s) => s.changelog);
  useEffect(() => {
    if (client.getSnapshot().changelog.phase === "idle") void client.loadChangelog();
  }, [client]);
  return { phase: c.phase, entries: c.entries, stale: c.stale, error: c.error, reload: client.loadChangelog };
}

export type { BoardClient, BoardClientOptions, BoardInitialData } from "./client.js";
