// @vitest-environment happy-dom
/**
 * React hooks: server rendering from board.api data with no fetch, hydration
 * in a DOM without a fetch on mount, and the hooks' optimistic behaviour.
 */
import { act, createElement as h, type ReactNode } from "react";
import { createRoot, hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createBoardClient, type BoardClient, type BoardInitialData } from "../src/client.js";
import {
  BoardProvider,
  useBoard,
  useBoardClient,
  useChangelog,
  useDuplicateHints,
  useHydrate,
  useUpdates,
  useVote,
} from "../src/react.js";
import type { CardKind } from "../src/types.js";
import { card, deferredFetch, flush, info } from "./client-fakes.js";
import { alice, bob, board, published } from "./helpers.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Vote({ id }: { id: string }) {
  const v = useVote(id);
  return h("button", { "data-id": id, "aria-pressed": v.voted, disabled: v.disabled, onClick: () => void v.toggle() }, String(v.voters));
}

function Board({ kind }: { kind: CardKind }) {
  const b = useBoard(kind);
  if (b.phase !== "ready") return h("p", null, "Loading");
  return h(
    "ul",
    { "data-kind": kind },
    b.byStage.received.map((c) => h("li", { key: c.id }, c.title, b.isUnseen(c.id) ? " *" : "", h(Vote, { id: c.id }))),
  );
}

function Badge() {
  const { unseen } = useUpdates();
  return h("span", { id: "badge" }, String(unseen));
}

function Page({ initial }: { initial?: BoardInitialData }) {
  useHydrate(initial);
  return h("main", null, h(Board, { kind: "feature" }));
}

let roots: { unmount(): void }[] = [];
afterEach(() => {
  act(() => roots.forEach((r) => r.unmount()));
  roots = [];
  document.body.innerHTML = "";
});

function mount(node: ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(node));
  return container;
}

describe("react: server rendering (tracer bullet)", () => {
  it("renders board.api data on the server with no fetch, hydrates without one, and votes through the handler", async () => {
    const b = await board();
    const c = await published(b, alice, "Server rendered card");
    const [feature, updates] = await Promise.all([b.api.list(bob, { kind: "feature" }), b.api.updates(bob)]);
    const initial: BoardInitialData = JSON.parse(JSON.stringify({ at: new Date().toISOString(), feature, updates }));

    const requests: string[] = [];
    const fetch = (async (url: string, init: RequestInit = {}) => {
      requests.push(`${init.method ?? "GET"} ${url}`);
      const headers = new Headers(init.headers);
      headers.set("x-user", bob.id);
      return b.handler(new Request(new URL(url, "http://test"), { ...init, headers }));
    }) as typeof globalThis.fetch;
    const app = () => h(BoardProvider, { options: { baseUrl: "/api/feedback", fetch }, initial }, h(Badge), h(Board, { kind: "feature" }));

    const html = renderToString(app());
    expect(html).toContain("Server rendered card");
    expect(html).not.toContain("Loading");
    expect(requests).toEqual([]);

    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.append(container);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await act(async () => {
      roots.push(hydrateRoot(container, app()));
    });
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
    expect(container.innerHTML).toBe(html);
    expect(requests).toEqual([]);

    const button = container.querySelector<HTMLButtonElement>(`button[data-id="${c.id}"]`)!;
    act(() => button.click());
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(button.textContent).toBe("1");
    await act(async () => {
      await vi.waitFor(() => expect(requests).toEqual([`POST /api/feedback/cards/${c.id}/vote`]));
      await flush();
    });
    // On real Postgres the handler may still be writing after flush(): wait for the stored vote.
    await vi.waitFor(async () =>
      expect((await b.api.list(bob, { kind: "feature" })).cards[0]).toMatchObject({ votedByMe: true, voters: 1 }),
    );
    expect(button.textContent).toBe("1");
  });

  it("never shares state between two users rendered in one process", () => {
    const render = (title: string) =>
      renderToString(
        h(BoardProvider, { options: { baseUrl: "/x" }, initial: { at: new Date().toISOString(), feature: { cards: [card({ title })], info } } }, h(Board, { kind: "feature" })),
      );
    const one = render("Only for user one");
    const two = render("Only for user two");
    expect(one).toContain("Only for user one");
    expect(one).not.toContain("user two");
    expect(two).not.toContain("user one");
  });

  it("renders a layout-level provider with a page that hydrates its lists, all from server data", () => {
    const f = deferredFetch();
    const at = new Date().toISOString();
    const html = renderToString(
      h(
        BoardProvider,
        { options: { baseUrl: "/x", fetch: f.fn }, initial: { at, updates: { unread: 4, updates: [] } } },
        h(Badge),
        h(Page, { initial: { at, feature: { cards: [card({ title: "From the page" })], info } } }),
      ),
    );
    expect(html).toContain('<span id="badge">4</span>');
    expect(html).toContain("From the page");
    expect(f.calls).toHaveLength(0);
  });
});

describe("react: hooks in the browser", () => {
  it("shows a vote at once and rolls it back on error", async () => {
    const f = deferredFetch();
    const c = card({ voters: 2, weight: 2 });
    const container = mount(
      h(BoardProvider, { options: { baseUrl: "/x", fetch: f.fn }, initial: { at: new Date().toISOString(), feature: { cards: [c], info } } }, h(Board, { kind: "feature" })),
    );
    expect(f.calls).toHaveLength(0);
    const button = container.querySelector("button")!;
    act(() => button.click());
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(button.textContent).toBe("3");
    await act(async () => {
      f.next().reply(500, { error: { code: "rate" } });
      await flush();
    });
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(button.textContent).toBe("2");
  });

  it("loads on mount when idle; useHydrate under a layout provider does not refetch", async () => {
    const f = deferredFetch();
    const client = createBoardClient({ baseUrl: "/x", fetch: f.fn });
    const container = mount(h(BoardProvider, { client }, h(Board, { kind: "bug" })));
    expect(container.textContent).toBe("Loading");
    expect(f.calls.map((c) => c.url)).toEqual(["/x/cards?kind=bug"]);
    await act(async () => {
      f.next().reply(200, { cards: [card({ kind: "bug", title: "Crash" })], info });
      await flush();
    });
    expect(container.textContent).toContain("Crash");

    const f2 = deferredFetch();
    const initial = { at: new Date().toISOString(), feature: { cards: [card({ title: "Hydrated" })], info } };
    const shell = mount(h(BoardProvider, { options: { baseUrl: "/y", fetch: f2.fn }, initial: { at: initial.at, updates: { unread: 0, updates: [] } } }, h(Badge), h(Page, { initial })));
    expect(shell.textContent).toContain("Hydrated");
    expect(f2.calls).toHaveLength(0);
  });

  it("drops the badge at once after markSeen and marks unseen cards", async () => {
    const f = deferredFetch();
    const c = card({ title: "Moved" });
    const update = { cardId: c.id, kind: "feature", title: "Moved", from: "received", to: "planned", at: new Date().toISOString() } as const;
    let client!: BoardClient;
    function Grab() {
      client = useBoardClient();
      return null;
    }
    const container = mount(
      h(
        BoardProvider,
        { options: { baseUrl: "/x", fetch: f.fn }, initial: { at: new Date().toISOString(), feature: { cards: [c], info }, updates: { unread: 1, updates: [update] } } },
        h(Grab),
        h(Badge),
        h(Board, { kind: "feature" }),
      ),
    );
    expect(container.querySelector("#badge")!.textContent).toBe("1");
    expect(container.querySelector("li")!.textContent).toContain("*");
    let seen!: Promise<unknown>;
    act(() => {
      seen = client.markSeen([c.id]);
    });
    expect(container.querySelector("#badge")!.textContent).toBe("0");
    expect(container.querySelector("li")!.textContent).not.toContain("*");
    await act(async () => {
      f.next().reply(200, { unread: 0 });
      await seen;
    });
  });

  it("reloads updates when the page becomes visible after a minute", async () => {
    const f = deferredFetch();
    const old = new Date(Date.now() - 120_000).toISOString();
    mount(h(BoardProvider, { options: { baseUrl: "/x", fetch: f.fn }, initial: { at: old, updates: { unread: 0, updates: [] } } }, h(Badge)));
    expect(f.calls).toHaveLength(0);
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    expect(f.calls.map((c) => c.url)).toEqual(["/x/updates"]);
  });

  it("useDuplicateHints and useChangelog", async () => {
    vi.useFakeTimers();
    try {
      const f = deferredFetch();
      function Form({ text }: { text: string }) {
        const hints = useDuplicateHints("feature", text);
        const log = useChangelog();
        return h("p", null, `${hints.phase}:${hints.cards.length}:${log.phase}`);
      }
      const container = document.createElement("div");
      const root = createRoot(container);
      roots.push(root);
      const client = createBoardClient({ baseUrl: "/x", fetch: f.fn });
      act(() => root.render(h(BoardProvider, { client }, h(Form, { text: "dark" }))));
      expect(f.calls.map((c) => c.url)).toEqual(["/x/changelog"]);
      expect(container.textContent).toBe("waiting:0:loading");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(f.calls.at(-1)!.url).toBe("/x/similar?kind=feature&q=dark");
      await act(async () => {
        f.calls.at(-1)!.reply(200, { cards: [card()] });
        f.calls[0]!.reply(200, { entries: [], fetchedAt: null, stale: false });
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(container.textContent).toBe("ready:1:ready");
      act(() => root.render(h(BoardProvider, { client }, null)));
      expect(client.getSnapshot().hints.feature.phase).toBe("idle");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("react: provider", () => {
  it("throws a clear error outside a provider", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => renderToString(h(Badge))).toThrow("wrap this component in <BoardProvider>");
    errors.mockRestore();
  });
});
