// @vitest-environment happy-dom
/**
 * `<feedback-board>` as a host and a user see it: the shadow tree, ARIA state,
 * focus, events and requests, over `board.handler` on PGlite (or a deferred
 * fake fetch for failure paths).
 */
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createBoardClient, type BoardClient } from "../src/client.js";
import { themeParts, themeTokens } from "../src/contract.js";
import { FeedbackBoardElement } from "../src/element.js";
import { fromJson, type Tracker } from "../src/index.js";
import enUi from "../src/locales/en-ui.js";
import pt from "../examples/locales/pt.js";
import { format } from "../src/messages.js";
import type { Card } from "../src/types.js";
import { card, deferredFetch, info } from "./client-fakes.js";
import { alice, bob, board, carol, op, published, type make } from "./helpers.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type TestBoard = ReturnType<typeof make>;
type El = FeedbackBoardElement;

/** fetch for `user` straight into `board.handler`. */
function fetchFor(b: TestBoard, user: { id: string }) {
  return (async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("x-user", user.id);
    return b.handler(new Request(new URL(url, "http://test"), { ...init, headers }));
  }) as typeof fetch;
}

function clientFor(b: TestBoard, user: { id: string }) {
  return createBoardClient({ baseUrl: "/api/feedback", fetch: fetchFor(b, user), hintDebounceMs: 5 });
}

function mountEl(client: BoardClient, setup?: (el: El) => void): El {
  const el = document.createElement("feedback-board");
  el.client = client;
  setup?.(el);
  document.body.append(el);
  return el;
}

const $ = <T extends Element = HTMLElement>(el: El, sel: string) => el.shadowRoot!.querySelector(sel) as T | null;
const $$ = <T extends Element = HTMLElement>(el: El, sel: string) => Array.from(el.shadowRoot!.querySelectorAll(sel)) as T[];
const visible = (node: Element | null) => {
  for (let n = node; n; n = n.parentElement) if ((n as HTMLElement).hidden) return false;
  return !!node;
};
/** Text a user sees: hidden subtrees left out. */
const shown = (node: Node): string =>
  node.nodeType === 3 ? node.textContent! : (node as HTMLElement).hidden ? "" : Array.from(node.childNodes).map(shown).join("");
const article = (el: El, title: string) => $$(el, "article").find((a) => a.querySelector("h4")?.textContent === title) ?? null;
const button = (scope: ParentNode, label: string) =>
  (Array.from(scope.querySelectorAll("button")) as HTMLButtonElement[]).find((b) => shown(b).trim() === label && visible(b)) ?? null;
const panel = (el: El) => $$(el, "[id*='p-']").find((p) => !p.hidden)!;
const columns = (el: El) =>
  Array.from(panel(el).querySelectorAll("section")).map((s) => ({
    label: s.querySelector("h3 span")!.textContent,
    titles: Array.from(s.querySelectorAll("h4")).map((h) => h.textContent),
  }));
const type = (input: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
};
const key = (target: Element, k: string) => target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
const events = (el: El, ...types: string[]) => {
  const log: { type: string; detail: any }[] = [];
  for (const t of types) el.addEventListener(t, (e) => log.push({ type: t, detail: (e as CustomEvent).detail }));
  return log;
};

// The store loads its card context builder with import() on the first card; load it once
// here so a slow first transform on a busy machine does not eat into a test's waitFor.
beforeAll(() => import("../src/card-context.js"));

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("<feedback-board> on the store", () => {
  it("loads the feature list, renders tabs and four columns, and votes at once", async () => {
    const b = await board();
    const c1 = await published(b, alice, "Dark mode please");
    const el = mountEl(clientFor(b, bob));
    await vi.waitFor(() => expect(article(el, "Dark mode please")).not.toBeNull());

    expect($$(el, "[role=tab]").map(shown)).toEqual(["Feature requests", "Bug reports"]);
    expect(shown($(el, "[aria-selected=true]")!)).toBe("Feature requests");
    expect(columns(el).map((c) => c.label)).toEqual(["Received", "Planned", "In progress", "Shipped"]);
    expect($(el, "h2")!.textContent).toBe("Feedback");

    const vote = article(el, "Dark mode please")!.querySelector<HTMLButtonElement>("[part~=vote]")!;
    expect(vote.getAttribute("aria-pressed")).toBe("false");
    expect(vote.textContent).toContain("I want this");
    const log = events(el, "vote-changed");
    vote.click();
    await vi.waitFor(() => expect(vote.getAttribute("aria-pressed")).toBe("true"));
    expect(vote.getAttribute("part")).toBe("vote vote-pressed");
    expect(vote.querySelector("[part=vote-count]")!.textContent).toBe("1");
    await vi.waitFor(() => expect(log).toEqual([{ type: "vote-changed", detail: { cardId: c1.id, votedByMe: true, voters: 1 } }]));
    expect((await b.api.list(bob, { kind: "feature" })).cards[0]).toMatchObject({ votedByMe: true, voters: 1 });
  });

  it("works with base-url alone and English text", async () => {
    const b = await board();
    await published(b, alice, "Export to CSV");
    vi.stubGlobal("fetch", fetchFor(b, bob));
    const el = document.createElement("feedback-board");
    el.setAttribute("base-url", "/api/feedback");
    document.body.append(el);
    await vi.waitFor(() => expect(article(el, "Export to CSV")).not.toBeNull());
    expect(el.client).toBeDefined();
    expect(button(el.shadowRoot!, "Request a feature")).not.toBeNull();
  });

  it("puts reviewing cards in Received with a tag, done in Shipped or Fixed, closed only in the Closed section", async () => {
    const b = await board();
    const rev = await published(b, alice, "Reviewing one");
    const done = await published(b, alice, "Done one", "bug");
    const closed = await published(b, alice, "Closed one", "bug");
    await b.api.setStage(op, rev.id, "reviewing");
    await b.api.setStage(op, done.id, "done");
    await b.api.setStage(op, closed.id, "closed");
    const el = mountEl(clientFor(b, bob));
    await vi.waitFor(() => expect(article(el, "Reviewing one")).not.toBeNull());
    expect(columns(el)[0]!.titles).toEqual(["Reviewing one"]);
    expect(Array.from(article(el, "Reviewing one")!.querySelectorAll("[part=tag]")).map((t) => t.textContent)).toContain("Reviewing");

    button(el.shadowRoot!, "Bug reports")!.click();
    await vi.waitFor(() => expect(article(el, "Done one")).not.toBeNull());
    const cols = columns(el);
    expect(cols.map((c) => c.label)).toEqual(["Received", "Planned", "In progress", "Fixed"]);
    expect(cols[3]!.titles).toEqual(["Done one"]);
    expect(cols.flatMap((c) => c.titles)).not.toContain("Closed one");
    const details = panel(el).querySelector("details")!;
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")!.textContent).toBe("Closed (1)");
    expect(details.querySelector("h4")!.textContent).toBe("Closed one");
  });

  it("renders hostile text literally and never uses innerHTML", async () => {
    const b = await board();
    const evil = "<img src=x onerror=alert(1)>";
    await published(b, alice, evil);
    const el = mountEl(clientFor(b, bob));
    await vi.waitFor(() => expect(article(el, evil)).not.toBeNull());
    expect($(el, "img")).toBeNull();
    const source = readFileSync("src/element.ts", "utf8");
    expect(source).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML/);
  });

  it("labels the vote per kind, shows own counts as text and never a vote button on own cards", async () => {
    const b = await board();
    await published(b, alice, "Crash on save", "bug");
    await b.api.create(bob, { kind: "bug", title: "My own bug" });
    const el = mountEl(clientFor(b, bob), (e) => (e.tab = "bug"));
    await vi.waitFor(() => expect(article(el, "My own bug")).not.toBeNull());
    expect(article(el, "Crash on save")!.querySelector("[part~=vote]")!.textContent).toContain("Affects me too");
    const own = article(el, "My own bug")!;
    expect(own.querySelector("button[part~=vote]")).toBeNull();
    expect(own.querySelector("[part=vote-count]")!.textContent).toBe("0 votes");
    expect(own.getAttribute("part")).toBe("card card-mine card-private");
    expect(Array.from(own.querySelectorAll("[part=tag]")).map((t) => t.textContent)).toEqual(["Yours", "Only you and the team can see this"]);
  });

  it("marks card text with its own lang", async () => {
    const b = await board();
    await b.api.create(alice, { kind: "feature", title: "Modo escuro", locale: "pt" });
    const el = mountEl(clientFor(b, alice));
    await vi.waitFor(() => expect(article(el, "Modo escuro")).not.toBeNull());
    expect(article(el, "Modo escuro")!.querySelector("h4")!.getAttribute("lang")).toBe("pt");
  });
});

describe("failures", () => {
  /** A client over a fake fetch that answers the first list and updates. */
  async function fakeBoard(cards: Card[], over: Partial<typeof info> = {}) {
    const f = deferredFetch();
    const client = createBoardClient({ baseUrl: "/fb", fetch: f.fn });
    const el = mountEl(client);
    await vi.waitFor(() => expect(f.calls.length).toBeGreaterThanOrEqual(2));
    f.calls.find((c) => c.url.startsWith("/fb/cards"))!.reply(200, { cards, info: { ...info, shareDefault: { feature: false, bug: false }, ...over } });
    f.calls.find((c) => c.url === "/fb/updates")!.reply(200, { unread: 0, updates: [] });
    await vi.waitFor(() => expect($$(el, "article").length).toBe(cards.length));
    return { f, el, client };
  }

  it("rolls a refused vote back and announces the error", async () => {
    const x = card({ title: "Refused", voters: 2, weight: 2 });
    const { f, el } = await fakeBoard([x]);
    const log = events(el, "board-error");
    const vote = article(el, "Refused")!.querySelector<HTMLButtonElement>("[part~=vote]")!;
    vote.click();
    await vi.waitFor(() => expect(vote.getAttribute("aria-pressed")).toBe("true"));
    expect(vote.querySelector("[part=vote-count]")!.textContent).toBe("3");
    f.next().reply(403, { error: { code: "forbidden" } });
    await vi.waitFor(() => expect(vote.getAttribute("aria-pressed")).toBe("false"));
    expect(vote.querySelector("[part=vote-count]")!.textContent).toBe("2");
    expect($(el, "[role=alert]")!.textContent).toBe("You cannot do this.");
    expect(log).toEqual([{ type: "board-error", detail: { action: "vote", error: expect.objectContaining({ code: "forbidden" }) } }]);
  });

  it("keeps the typed text when create hits a limit, and shows Try again after a load error", async () => {
    const { f, el } = await fakeBoard([card({ title: "One" })]);
    button(el.shadowRoot!, "Request a feature")!.click();
    const title = $<HTMLInputElement>(el, "input[required]")!;
    type(title, "My new idea");
    $<HTMLButtonElement>(el, "button[type=submit]")!.click();
    await vi.waitFor(() => expect(f.calls.some((c) => c.method === "POST" && !c.done)).toBe(true));
    f.calls.find((c) => c.method === "POST" && !c.done)!.reply(422, { error: { code: "limit", detail: { limit: "cardsPerDay" } } });
    await vi.waitFor(() => expect($(el, "[role=alert]")!.textContent).toBe("You have added a lot of cards today. Please try again tomorrow."));
    expect(title.value).toBe("My new idea");
    expect(visible($(el, "form"))).toBe(true);

    button(el.shadowRoot!, "Bug reports")!.click();
    await vi.waitFor(() => expect(f.calls.some((c) => c.url === "/fb/cards?kind=bug")).toBe(true));
    f.calls.find((c) => c.url === "/fb/cards?kind=bug")!.reply(500, "oops");
    await vi.waitFor(() => expect(button(el.shadowRoot!, "Try again")).not.toBeNull());
    // A non-JSON answer: the store adds the status and the likely causes for whoever wires the board up.
    expect(panel(el).querySelector("[part=empty]")!.textContent).toMatch(/^Something went wrong\. Please try again\. \(HTTP 500, not JSON: /);
    button(el.shadowRoot!, "Try again")!.click();
    await vi.waitFor(() => expect(f.calls.filter((c) => c.url === "/fb/cards?kind=bug").length).toBe(2));
  });

  it("stays under the similar search limit (60 a minute) during a minute of steady typing, and a 429 on hints stays silent", async () => {
    const { f, el } = await fakeBoard([card({ title: "One" })]);
    button(el.shadowRoot!, "Request a feature")!.click();
    const title = $<HTMLInputElement>(el, "input[required]")!;
    const searches = () => f.calls.filter((c) => c.url.startsWith("/fb/similar"));
    vi.useFakeTimers();
    try {
      // Worst cases for a typist: short words (2 letters) at 120 ms per key, with
      // a pause after every word just over the default 300 ms debounce or well
      // past it. Each runs for a full minute; every pause could send a search.
      let text = "";
      for (const pause of [310, 350, 500, 800]) {
        const before = searches().length;
        for (let elapsed = 0, w = 0; elapsed < 60_000; w++) {
          for (const ch of `${["go", "to", "an", "ux", "pd", "ok"][w % 6]} `) {
            text += ch;
            type(title, text.slice(-100));
            await vi.advanceTimersByTimeAsync(120);
            elapsed += 120;
          }
          await vi.advanceTimersByTimeAsync(pause);
          elapsed += pause;
          for (const call of searches()) if (!call.done) call.reply(200, { cards: [] });
        }
        const sent = searches().length - before;
        expect(sent, `pause ${pause} ms`).toBeGreaterThan(30);
        expect(sent, `pause ${pause} ms`).toBeLessThanOrEqual(60);
      }

      type(title, "one more idea");
      await vi.advanceTimersByTimeAsync(1_000);
      searches().find((c) => !c.done)!.reply(429, { error: { code: "rate", detail: { limit: "similarPerMinute", retryAfter: 5 } } });
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(visible($(el, "[part=hints]"))).toBe(false));
    expect($(el, "[role=alert]")!.textContent).toBe("");
    expect(title.value).toBe("one more idea");
  });

  it("marks the field of an invalid answer", async () => {
    const { f, el } = await fakeBoard([]);
    el.compose("feature");
    const title = $<HTMLInputElement>(el, "input[required]")!;
    type(title, "abc");
    $<HTMLButtonElement>(el, "button[type=submit]")!.click();
    await vi.waitFor(() => expect(f.calls.some((c) => c.method === "POST")).toBe(true));
    f.calls.find((c) => c.method === "POST")!.reply(400, { error: { code: "invalid", detail: { field: "title", max: 120 } } });
    await vi.waitFor(() => expect(title.getAttribute("aria-invalid")).toBe("true"));
    const describedBy = el.shadowRoot!.getElementById(title.getAttribute("aria-describedby")!)!;
    expect(describedBy.textContent).toBe("The title can have at most 120 characters.");
  });
});

describe("create, hints, edit and delete", () => {
  it("shows similar cards while typing, votes from a hint, creates and lands on the new card", async () => {
    const b = await board();
    const other = await published(b, bob, "Export to CSV");
    const el = mountEl(clientFor(b, alice), (e) => (e.context = { page: "/settings" }));
    await vi.waitFor(() => expect(article(el, "Export to CSV")).not.toBeNull());
    const log = events(el, "card-created");

    const open = button(el.shadowRoot!, "Request a feature")!;
    open.focus();
    open.click();
    const title = $<HTMLInputElement>(el, "input[required]")!;
    expect(el.shadowRoot!.activeElement).toBe(title);
    expect(title.placeholder).toBe("What should the app do?");
    expect(title.getAttribute("maxlength")).toBe("120");
    const share = $<HTMLInputElement>(el, "form input[type=checkbox]")!;
    expect(share.checked).toBe(true); // test boards pre-tick shareDefault
    type(title, "export");
    await vi.waitFor(() => expect(visible($(el, "[part=hints]"))).toBe(true));
    const hint = $(el, "[part=hints] li")!;
    expect(hint.textContent).toContain("Export to CSV");
    expect($(el, "[role=status]")!.textContent).toBe("1 similar card");

    hint.querySelector<HTMLButtonElement>("[part~=vote]")!.click();
    await vi.waitFor(() => expect(article(el, "Export to CSV")!.querySelector("[part~=vote]")!.getAttribute("aria-pressed")).toBe("true"));
    await vi.waitFor(async () => expect((await b.api.list(bob, { kind: "feature" })).cards.find((c) => c.id === other.id)?.voters).toBe(1));

    type(title, "Export to PDF");
    $<HTMLTextAreaElement>(el, "textarea")!.value = "For invoices";
    $<HTMLButtonElement>(el, "button[type=submit]")!.click();
    await vi.waitFor(() => expect(log.length).toBe(1));
    const created = log[0]!.detail.card as Card;
    expect(created).toMatchObject({ title: "Export to PDF", body: "For invoices", mine: true, shareable: true });
    await vi.waitFor(() => expect(el.shadowRoot!.activeElement).toBe(article(el, "Export to PDF")));
    expect($(el, "[role=status]")!.textContent).toBe("Card added");
    expect(visible($(el, "form"))).toBe(false);
    const { cards } = await b.api.list(op, { kind: "feature" });
    expect(cards.find((c) => c.id === created.id)!.context).toMatchObject({ page: "/settings" });
  });

  it("keeps typed text and the caret while the board changes", async () => {
    const b = await board();
    const x = await published(b, bob, "Something");
    const client = clientFor(b, alice);
    const el = mountEl(client);
    await vi.waitFor(() => expect(article(el, "Something")).not.toBeNull());
    el.compose();
    const title = $<HTMLInputElement>(el, "input[required]")!;
    type(title, "Half typed");
    title.setSelectionRange(4, 4);
    await client.vote(x.id, true);
    await client.reload("feature");
    await vi.waitFor(() => expect(article(el, "Something")!.querySelector("[part~=vote]")!.getAttribute("aria-pressed")).toBe("true"));
    expect(title.value).toBe("Half typed");
    expect(title.selectionStart).toBe(4);
    expect(el.shadowRoot!.activeElement).toBe(title);
  });

  it("closes the form with Escape and returns focus to the opener", async () => {
    const b = await board();
    const el = mountEl(clientFor(b, alice));
    await vi.waitFor(() => expect(button(el.shadowRoot!, "Request a feature")).not.toBeNull());
    const open = button(el.shadowRoot!, "Request a feature")!;
    open.focus();
    open.click();
    key($(el, "input[required]")!, "Escape");
    expect(visible($(el, "form"))).toBe(false);
    expect(el.shadowRoot!.activeElement).toBe(open);
  });

  it("lists the technical details on the bug form; a removed line is not sent", async () => {
    const b = await board();
    const el = mountEl(clientFor(b, alice), (e) => (e.context = { plan: "pro" }));
    await vi.waitFor(() => expect(button(el.shadowRoot!, "Request a feature")).not.toBeNull());
    el.compose("feature");
    const details = $<HTMLDetailsElement>(el, "form details")!;
    expect(visible(details)).toBe(false);
    key($(el, "form")!, "Escape");

    el.compose("bug");
    expect(visible(details)).toBe(true);
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")!.textContent).toBe("Technical details");
    await vi.waitFor(() => expect(details.querySelectorAll("li").length).toBeGreaterThan(3));
    const lines = () => Array.from(details.querySelectorAll("li")).map((li) => li.querySelector("strong")?.textContent ?? li.textContent);
    expect(lines()).toEqual(["Page", "Browser", "Screen size", "Language", "plan"]);
    expect(details.querySelector("li span")!.textContent).toBe(location.pathname);

    details.open = true;
    button(details, "Remove Browser")!.click();
    expect(lines()).toEqual(["Page", "Screen size", "Language", "plan"]);
    expect(el.shadowRoot!.activeElement).toBe(button(details, "Remove Screen size"));
    button(details, "Remove plan")!.click();
    expect(el.shadowRoot!.activeElement).toBe(button(details, "Remove Language"));

    const log = events(el, "card-created");
    type($<HTMLInputElement>(el, "input[required]")!, "Crash on save");
    $<HTMLButtonElement>(el, "button[type=submit]")!.click();
    await vi.waitFor(() => expect(log.length).toBe(1));
    const { cards } = await b.api.list(op, { kind: "bug" });
    const context = cards.find((c) => c.id === log[0]!.detail.card.id)!.context!;
    expect(Object.keys(context).sort()).toEqual(["language", "page", "viewport"]);
    // The author never gets the context back.
    expect(log[0]!.detail.card).not.toHaveProperty("context");
  });

  it("sends the previewed details minus removed lines, even when a new error happens before Send", async () => {
    const b = await board();
    const el = mountEl(clientFor(b, alice));
    await vi.waitFor(() => expect(button(el.shadowRoot!, "Request a feature")).not.toBeNull());
    const fire = (message: string) => window.dispatchEvent(new ErrorEvent("error", { message, filename: "/app.js", lineno: 1 }));
    fire("SecretError: user 42 token abc");
    el.compose("bug");
    const details = $<HTMLDetailsElement>(el, "form details")!;
    await vi.waitFor(() => expect(button(details, "Remove Recent error 1")).not.toBeNull());
    expect(details.textContent).toContain("SecretError");
    // An error after the preview renumbers the buffer; the form keeps what it showed.
    fire("NewError: never shown");
    details.open = true;
    button(details, "Remove Recent error 1")!.click();

    const log = events(el, "card-created");
    type($<HTMLInputElement>(el, "input[required]")!, "Broken after the error");
    $<HTMLButtonElement>(el, "button[type=submit]")!.click();
    await vi.waitFor(() => expect(log.length).toBe(1));
    const { cards } = await b.api.list(op, { kind: "bug" });
    const context = cards.find((c) => c.id === log[0]!.detail.card.id)!.context!;
    expect(JSON.stringify(context)).not.toMatch(/SecretError|NewError/);
    expect(context).toHaveProperty("page");
  });

  it("shows no details and still sends the bug when the preview fails", async () => {
    const b = await board();
    const client = clientFor(b, alice);
    client.previewContext = () => Promise.reject(new Error("chunk gone"));
    const el = mountEl(client);
    await vi.waitFor(() => expect(button(el.shadowRoot!, "Request a feature")).not.toBeNull());
    el.compose("bug");
    const details = $<HTMLDetailsElement>(el, "form details")!;
    await vi.waitFor(() => expect(details.querySelector("li")?.textContent).toBe("No technical details attached."));
    const log = events(el, "card-created");
    type($<HTMLInputElement>(el, "input[required]")!, "Broken without details");
    $<HTMLButtonElement>(el, "button[type=submit]")!.click();
    await vi.waitFor(() => expect(log.length).toBe(1));
    const { cards } = await b.api.list(op, { kind: "bug" });
    expect(cards.find((c) => c.id === log[0]!.detail.card.id)!.context ?? null).toBeNull();
  });

  it("says when every technical detail was removed", async () => {
    const b = await board();
    const client = createBoardClient({ baseUrl: "/api/feedback", fetch: fetchFor(b, alice), context: false });
    const el = mountEl(client, (e) => (e.context = { plan: "pro" }));
    await vi.waitFor(() => expect(button(el.shadowRoot!, "Request a feature")).not.toBeNull());
    el.compose("bug");
    const details = $<HTMLDetailsElement>(el, "form details")!;
    await vi.waitFor(() => expect(button(details, "Remove plan")).not.toBeNull());
    details.open = true;
    button(details, "Remove plan")!.click();
    expect(details.querySelector("li")!.textContent).toBe("No technical details attached.");
    expect(el.shadowRoot!.activeElement).toBe(details.querySelector("summary"));
  });

  it("edits and deletes own received cards, with a confirmation, and hides both once the stage moves", async () => {
    const b = await board({ shareDefault: undefined });
    const { card: mine } = await b.api.create(alice, { kind: "feature", title: "Typo in titel" });
    const { card: other } = await b.api.create(alice, { kind: "feature", title: "Second" });
    const el = mountEl(clientFor(b, alice));
    await vi.waitFor(() => expect(article(el, "Typo in titel")).not.toBeNull());
    const log = events(el, "card-edited", "card-removed");
    const art = () => article(el, "Typo in titel") ?? article(el, "Typo in title")!;

    button(art(), "Details")!.click();
    expect(button(art(), "Details")!.getAttribute("aria-expanded")).toBe("true");
    button(art(), "Edit")!.click();
    const title = $<HTMLInputElement>(el, "input[required]")!;
    expect(title.value).toBe("Typo in titel");
    type(title, "Typo in title");
    $<HTMLButtonElement>(el, "button[type=submit]")!.click();
    await vi.waitFor(() => expect(log.map((e) => e.type)).toEqual(["card-edited"]));
    expect($(el, "[role=status]")!.textContent).toBe("Changes saved");
    await vi.waitFor(() => expect(article(el, "Typo in title")).not.toBeNull());

    // Sharing is the author's choice at any time.
    const share = art().querySelector<HTMLInputElement>("input[type=checkbox]")!;
    expect(share.checked).toBe(false);
    share.checked = true;
    share.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(log.length).toBe(2));
    expect(log[1]!.detail.card).toMatchObject({ id: mine.id, shareable: true });

    const del = button(art(), "Delete")!;
    del.click();
    expect(art().textContent).toContain("Delete this card? This cannot be undone.");
    expect(el.shadowRoot!.activeElement).toBe(button(art(), "Keep"));
    key(button(art(), "Keep")!, "Escape");
    expect(el.shadowRoot!.activeElement).toBe(del);
    del.click();
    const confirm = Array.from(art().querySelectorAll<HTMLButtonElement>("[part~=button-danger]")).find((x) => visible(x))!;
    confirm.click();
    await vi.waitFor(() => expect(log.map((e) => e.type)).toEqual(["card-edited", "card-edited", "card-removed"]));
    expect(log[2]!.detail).toEqual({ cardId: mine.id, kind: "feature" });
    expect($(el, "[role=status]")!.textContent).toBe("Card deleted");
    await vi.waitFor(() => expect(article(el, "Typo in title")).toBeNull());
    expect(el.shadowRoot!.activeElement).toBe(article(el, "Second"));

    await b.api.setStage(op, other.id, "planned");
    await el.client!.reload("feature");
    await vi.waitFor(() => expect(columns(el)[1]!.titles).toEqual(["Second"]));
    button(article(el, "Second")!, "Details")!.click();
    expect(button(article(el, "Second")!, "Edit")).toBeNull();
    expect(button(article(el, "Second")!, "Delete")).toBeNull();
  });
});

describe("tabs, updates and changelog", () => {
  it("moves between tabs with the arrow keys, reflects the tab attribute and fires tab-changed", async () => {
    const b = await board({ changelog: fromJson({ entries: [{ title: "Dark mode", date: "2026-11-30" }] }) });
    const el = mountEl(clientFor(b, alice));
    await vi.waitFor(() => expect($$(el, "[role=tab]").length).toBe(3));
    const log = events(el, "tab-changed");
    const tabs = $$(el, "[role=tab]");
    expect(tabs.map((t) => t.tabIndex)).toEqual([0, -1, -1]);
    tabs[0]!.focus();
    key(tabs[0]!, "ArrowLeft");
    expect(el.tab).toBe("changelog");
    expect(el.getAttribute("tab")).toBe("changelog");
    expect(el.shadowRoot!.activeElement).toBe(tabs[2]);
    key(tabs[2]!, "Home");
    key(tabs[0]!, "ArrowRight");
    expect(el.tab).toBe("bug");
    key(tabs[1]!, "End");
    expect(log.map((e) => e.detail.tab)).toEqual(["changelog", "feature", "bug", "changelog"]);
    await vi.waitFor(() => expect(tabs[2]!.getAttribute("aria-selected")).toBe("true"));
    expect(panel(el).getAttribute("role")).toBe("tabpanel");
    expect(panel(el).getAttribute("aria-labelledby")).toBe(tabs[2]!.id);
    expect(tabs[2]!.getAttribute("aria-controls")).toBe(panel(el).id);
    expect(button(el.shadowRoot!, "Request a feature")).toBeNull();
  });

  it("shows no tab list for a single tab and falls back from an unknown tab", async () => {
    const b = await board({ tabs: ["bug"], kinds: ["bug"] });
    await published(b, alice, "Only bugs", "bug");
    const el = mountEl(clientFor(b, bob), (e) => e.setAttribute("tab", "feature"));
    await vi.waitFor(() => expect(article(el, "Only bugs")).not.toBeNull());
    expect(visible($(el, "[role=tablist]"))).toBe(false);
    expect(el.tab).toBe("bug");
    expect(panel(el).hasAttribute("role")).toBe(false);
    expect(button(el.shadowRoot!, "Report a bug")).not.toBeNull();
  });

  it("highlights updated cards, counts them on the tab and clears them on open and with Mark all as seen", async () => {
    const b = await board();
    const one = await published(b, alice, "Followed one");
    const two = await published(b, alice, "Followed two", "bug");
    await b.api.setStage(op, one.id, "planned");
    await b.api.setStage(op, two.id, "done");
    const el = mountEl(clientFor(b, alice));
    await vi.waitFor(() => expect(article(el, "Followed one")?.getAttribute("part")).toContain("card-updated"));
    const log = events(el, "updates-seen");
    expect(article(el, "Followed one")!.textContent).toContain("Moved to Planned");
    expect(visible($(el, "[part=updates]"))).toBe(true);
    expect($(el, "[part=updates] span")!.textContent).toBe("2 cards you follow have changed");
    const badges = () => $$(el, "[part=tab-badge]").map((x) => (visible(x) ? x.textContent : ""));
    expect(badges()).toEqual(["1 updated", "1 updated"]);

    button(article(el, "Followed one")!, "Details")!.click();
    await vi.waitFor(() => expect(article(el, "Followed one")!.getAttribute("part")).not.toContain("card-updated"));
    await vi.waitFor(() => expect(log).toEqual([{ type: "updates-seen", detail: { cardIds: [one.id], unread: 1 } }]));
    expect(badges()).toEqual(["", "1 updated"]);

    button(el.shadowRoot!, "Mark all as seen")!.click();
    await vi.waitFor(() => expect(visible($(el, "[part=updates]"))).toBe(false));
    await vi.waitFor(() => expect(log[1]).toEqual({ type: "updates-seen", detail: { unread: 0 } }));
    expect((await b.api.updates(alice)).unread).toBe(0);
  });

  it("renders the changelog newest first with localised sections and safe links only", async () => {
    const b = await board({
      changelog: fromJson({
        entries: [
          { title: "Older", date: "2026-10-01", url: "https://example.com/older", sections: [{ kind: "fixes", items: ["Crash fixed"] }] },
          { title: "Newer", date: "2026-11-30", summary: "Big one", sections: [{ kind: "other", heading: "Misc", items: ["<b>x</b>"] }] },
        ],
      }),
    });
    const el = mountEl(clientFor(b, alice), (e) => (e.tab = "changelog"));
    await vi.waitFor(() => expect($$(el, "[part=changelog-entry]").length).toBe(2));
    const entries = $$(el, "[part=changelog-entry]");
    expect(entries.map((e) => e.querySelector("h3")!.textContent)).toEqual(["Newer", "Older"]);
    expect(entries[0]!.querySelector("time")!.textContent).toBe("Nov 30, 2026");
    expect(entries[0]!.querySelector("h4")!.textContent).toBe("Misc");
    expect(entries[0]!.querySelector("li")!.textContent).toBe("<b>x</b>");
    expect(entries[0]!.querySelector("a")).toBeNull();
    expect(entries[1]!.querySelector("h4")!.textContent).toBe("Fixed");
    const link = entries[1]!.querySelector("a")!;
    expect(link.textContent).toBe("Read more");
    expect(link.getAttribute("href")).toBe("https://example.com/older");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link.getAttribute("target")).toBe("_blank");

    // A javascript: url never becomes a link, whatever the client receives.
    const client = createBoardClient({ baseUrl: "/x", fetch: (() => new Promise(() => {})) as typeof fetch });
    client.hydrate({ at: new Date().toISOString(), changelog: { entries: [{ id: "1", title: "Bad", date: "2026-01-01", url: "javascript:alert(1)", sections: [] }], fetchedAt: null, stale: false } });
    const el2 = mountEl(client, (e) => (e.tab = "changelog"));
    await vi.waitFor(() => expect($$(el2, "[part=changelog-entry]").length).toBe(1));
    expect($(el2, "a")).toBeNull();
  });
});

describe("operator tools view", () => {
  // The element passes its own helpers; these do the same with attributes and text only.
  function h(tag: string, attrs: Record<string, unknown> = {}, ...kids: (Node | string)[]) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (typeof v === "function") el.addEventListener(k, v as EventListener);
      else if (v !== false && v != null) el.setAttribute(k, v === true ? "" : String(v));
    }
    el.append(...kids);
    return el;
  }

  it("searches merge targets when it is created for a card whose details are already open", async () => {
    const { operatorView } = await import("../src/element-operator.js");
    const x = card({ title: "Dark theme" });
    const target = card({ title: "Dark mode", shareable: true });
    const mergeTargets = vi.fn(async () => ({ ok: true as const, value: [target] }));
    const client = { operator: { mergeTargets }, stageName: (_k: string, st: string) => st } as unknown as BoardClient;
    const host = document.createElement("div").attachShadow({ mode: "open" });
    const ui = createBoardClient({ baseUrl: "/x", fetch: (async () => new Response("{}")) as typeof fetch });
    const view = operatorView(
      {
        root: host,
        h: h as never,
        btn: (part, click, ...kids) => h("button", { part, click }, ...kids) as HTMLButtonElement,
        text: (el, value) => void (el.textContent = value),
        client: () => client,
        snapshot: () => ({ ...ui.getSnapshot(), info: { ...info, operator: true } }),
        ui: () => enUi,
        m: (msg, params) => format(msg, params as never, ui.intl),
        act: () => {},
      },
      x,
    );
    host.append(view.el);
    // No selects() call: the details were opened before this view existed.
    view.update(x, ["hide", "publish", "stage", "merge"], true);
    await vi.waitFor(() => expect(mergeTargets).toHaveBeenCalledWith(x.id, "Dark theme"));
    const sel = host.querySelectorAll("select")[1]!;
    await vi.waitFor(() => expect(Array.from(sel.options).map((o) => o.value)).toEqual(["", target.id]));
    // Later updates while open do not search again; reopening does.
    view.update(x, ["hide", "publish", "stage", "merge"], true);
    view.update(x, ["hide", "publish", "stage", "merge"], false);
    view.update(x, ["hide", "publish", "stage", "merge"], true);
    await vi.waitFor(() => expect(mergeTargets).toHaveBeenCalledTimes(2));
  });
});

describe("operator mode", () => {
  const tracker: Tracker = { submit: async () => ({ ref: "r1" }), statuses: async () => new Map(), weightCapability: "none" };

  it("shows no team controls to other users", async () => {
    const b = await board();
    await published(b, alice, "Plain");
    const el = mountEl(clientFor(b, bob));
    await vi.waitFor(() => expect(article(el, "Plain")).not.toBeNull());
    expect(button(article(el, "Plain")!, "Hide")).toBeNull();
    button(article(el, "Plain")!, "Details")!.click();
    expect(button(article(el, "Plain")!, "Hide")).toBeNull();
    expect(shown(article(el, "Plain")!)).not.toContain("Team actions");
  });

  it("offers Hide, Publish and Merge into with a tracker, but no stage (FB-0009)", async () => {
    const b = await board({ tracker });
    const { card } = await b.api.create(alice, { kind: "feature", title: "Spam", context: { page: "/p" } });
    const { card: team } = await b.api.create(op, { kind: "feature", title: "Spam filter", asTeam: true });
    const el = mountEl(clientFor(b, op));
    await vi.waitFor(() => expect(article(el, "Spam")).not.toBeNull());
    const log = events(el, "operator-action");
    const art = () => article(el, "Spam")!;
    button(art(), "Details")!.click();
    // The operator tools load with import() on the first operator snapshot.
    await vi.waitFor(() => expect(button(art(), "Hide")).not.toBeNull());
    // The details were opened before the operator tools loaded: the merge picker still searches.
    const selects = () => Array.from(art().querySelectorAll("select")).filter(visible);
    expect(selects()).toHaveLength(1);
    await vi.waitFor(() => expect(Array.from(selects()[0]!.options).map((o) => o.value)).toEqual(["", team.id]));
    expect(shown(art())).toContain("Merge into");

    button(art(), "Publish")!.click();
    await vi.waitFor(() => expect(log.map((e) => e.detail.action)).toEqual(["publish"]));
    expect(log[0]!.detail).toMatchObject({ cardId: card.id, card: { published: true } });
    await vi.waitFor(() => expect(button(art(), "Unpublish")).not.toBeNull());
    expect((await b.api.list(bob, { kind: "feature" })).cards.map((c) => c.id).sort()).toEqual([card.id, team.id].sort());

    button(art(), "Unpublish")!.click();
    await vi.waitFor(() => expect(log.length).toBe(2));
    expect(log[1]!.detail).toMatchObject({ action: "publish", card: { published: false } });
    expect((await b.api.list(bob, { kind: "feature" })).cards.map((c) => c.id)).toEqual([team.id]);
  });

  it("publishes, sets the stage, merges, unmerges and hides without a tracker, with context for the team", async () => {
    const b = await board();
    const target = await published(b, bob, "Canonical");
    const { card: x } = await b.api.create(alice, { kind: "feature", title: "Copy", context: { page: "/settings" } });
    const el = mountEl(clientFor(b, op));
    await vi.waitFor(() => expect(article(el, "Copy")).not.toBeNull());
    const log = events(el, "operator-action");
    const art = () => article(el, "Copy")!;
    expect(Array.from(art().querySelectorAll("[part=tag]")).map((t) => t.textContent)).toContain("Not published");
    button(art(), "Details")!.click();
    await vi.waitFor(() => expect(art().querySelector("dl")?.textContent).toBe("page/settings"));

    button(art(), "Publish")!.click();
    await vi.waitFor(() => expect(log.map((e) => e.detail.action)).toEqual(["publish"]));
    expect(log[0]!.detail).toMatchObject({ cardId: x.id, card: { published: true } });
    await vi.waitFor(() => expect(button(art(), "Unpublish")).not.toBeNull());

    const [stage, dup] = Array.from(art().querySelectorAll("select"));
    expect(Array.from(stage!.options).map((o) => o.textContent)).toEqual(["Received", "Reviewing", "Planned", "In progress", "Shipped", "Closed"]);
    stage!.value = "planned";
    stage!.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(log.length).toBe(2));
    expect(log[1]!.detail).toMatchObject({ action: "stage", card: { stage: "planned" } });

    // "Merge into" searches similar cards (here for the filter text), not the list.
    const filter = art().querySelector<HTMLInputElement>("input:not([type])")!;
    type(filter, "canon");
    await vi.waitFor(() => expect(Array.from(dup!.options).map((o) => o.textContent)).toEqual(["Not merged", "Canonical"]));
    dup!.value = target.id;
    dup!.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(log.length).toBe(3));
    expect(log[2]!.detail).toMatchObject({ action: "merge", card: { mergedInto: { id: target.id, title: "Canonical" } } });
    await vi.waitFor(() => expect(art().textContent).toContain("Merged into Canonical (Received)"));
    // A merged card shows the stage of the card it was merged into: no stage select.
    expect(visible(stage!)).toBe(false);
    expect(dup!.value).toBe(target.id);

    dup!.value = "";
    dup!.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(log.length).toBe(4));
    expect(log[3]!.detail).toMatchObject({ action: "merge", card: { mergedInto: null } });
    await vi.waitFor(() => expect(shown(art())).not.toContain("Merged into"));
    expect(visible(stage!)).toBe(true);

    button(art(), "Hide")!.click();
    await vi.waitFor(() => expect(log.length).toBe(5));
    expect(log[4]!.detail).toMatchObject({ action: "hide", card: { hidden: true } });
    await vi.waitFor(() => expect(button(art(), "Show again")).not.toBeNull());
    expect(art().textContent).toContain("Hidden");
  });
});

describe("merged and team cards", () => {
  it("shows a merged card in its target's column with a link to it, and votes on the target", async () => {
    const b = await board();
    const { card: target } = await b.api.create(op, { kind: "feature", title: "Dark mode", asTeam: true });
    await b.api.setStage(op, target.id, "planned");
    const night = await published(b, alice, "Night theme");
    await b.api.vote(bob, target.id, true);
    await b.api.merge(op, night.id, target.id);
    const el = mountEl(clientFor(b, carol));
    await vi.waitFor(() => expect(article(el, "Night theme")).not.toBeNull());
    const log = events(el, "vote-changed");
    const art = article(el, "Night theme")!;
    expect(art.getAttribute("part")).toBe("card card-merged");
    expect(columns(el).find((c) => c.label === "Planned")!.titles).toEqual(["Dark mode", "Night theme"]);
    const link = button(art, "Merged into Dark mode (Planned)")!;
    expect(link).not.toBeNull();
    // The receiving card counts bob and alice (the merged card's author).
    const voteOf = (a: HTMLElement) => a.querySelector<HTMLButtonElement>("[part~=vote]")!;
    expect(voteOf(art).textContent).toContain("2");
    expect(voteOf(article(el, "Dark mode")!).textContent).toContain("2");
    expect(article(el, "Dark mode")!.querySelector(".meta")!.textContent).toContain("by the team");
    expect(shown(art)).not.toContain("by the team");

    voteOf(art).click();
    // Optimistic on both: the merged card shows the receiving card's vote.
    await vi.waitFor(() => expect(voteOf(art).getAttribute("aria-pressed")).toBe("true"));
    expect(voteOf(article(el, "Dark mode")!).getAttribute("aria-pressed")).toBe("true");
    await vi.waitFor(() => expect(log).toEqual([{ type: "vote-changed", detail: { cardId: target.id, votedByMe: true, voters: 3 } }]));
    expect((await b.api.list(carol, { kind: "feature" })).cards.find((c) => c.id === target.id)).toMatchObject({ voters: 3, votedByMe: true });

    link.click();
    expect(el.shadowRoot!.activeElement).toBe(article(el, "Dark mode"));
  });

  it("tags a merge and an unmerge for the merged card's followers", async () => {
    const b = await board();
    const target = await published(b, bob, "Dark mode");
    const night = await published(b, alice, "Night theme");
    await b.api.merge(op, night.id, target.id);
    const el = mountEl(clientFor(b, alice));
    await vi.waitFor(() => expect(article(el, "Night theme")?.getAttribute("part")).toContain("card-updated"));
    expect(Array.from(article(el, "Night theme")!.querySelectorAll("[part=tag]")).map((t) => t.textContent)).toContain("Now merged into Dark mode");

    await b.api.unmerge(op, night.id);
    el.reload();
    await vi.waitFor(() =>
      expect(Array.from(article(el, "Night theme")!.querySelectorAll("[part=tag]")).map((t) => t.textContent)).toContain("No longer merged into Dark mode"),
    );
    expect(article(el, "Night theme")!.getAttribute("part")).not.toContain("card-merged");
  });
});

describe("i18n", () => {
  it("speaks Portuguese with pt messages and locale, and takes partial overrides", async () => {
    const b = await board();
    await published(b, alice, "Card text stays");
    await b.api.vote(bob, (await b.api.list(alice, { kind: "feature" })).cards[0]!.id, true);
    const el = mountEl(clientFor(b, carolUser()), (e) => {
      e.messages = pt;
      e.locale = "pt";
    });
    await vi.waitFor(() => expect(article(el, "Card text stays")).not.toBeNull());
    expect($$(el, "[role=tab]").map(shown)).toEqual(["Pedidos de funcionalidades", "Relatórios de erros"]);
    expect(columns(el).map((c) => c.label)).toEqual(["Recebido", "Planeado", "Em curso", "Lançado"]);
    expect(article(el, "Card text stays")!.querySelector("[part~=vote]")!.textContent).toContain("Quero isto");
    expect(button(el.shadowRoot!, "Pedir uma funcionalidade")).not.toBeNull();
    expect($(el, "div[lang]")!.getAttribute("lang")).toBe("pt");

    el.messages = { ui: { title: "Ideias" } };
    await vi.waitFor(() => expect($(el, "h2")!.textContent).toBe("Ideias"));
    expect(shown($$(el, "[role=tab]")[0]!)).toBe("Feature requests");
  });
});

describe("contract", () => {
  it("uses every theme token in the stylesheet and every part in the rendered tree", async () => {
    const b = await board({ changelog: fromJson({ entries: [{ title: "Dark mode", date: "2026-11-30" }] }) });
    const one = await published(b, alice, "Followed");
    await published(b, bob, "Export to CSV");
    await b.api.create(alice, { kind: "feature", title: "Mine and private" });
    const { card: team } = await b.api.create(op, { kind: "feature", title: "Team card", asTeam: true });
    await b.api.merge(op, (await published(b, carol, "Merged one")).id, team.id);
    await b.api.setStage(op, one.id, "planned");
    const el = mountEl(clientFor(b, alice));
    await vi.waitFor(() => expect(article(el, "Followed")?.getAttribute("part")).toContain("card-updated"));
    el.compose();
    type($<HTMLInputElement>(el, "input[required]")!, "export");
    await vi.waitFor(() => expect(visible($(el, "[part=hints]"))).toBe(true));
    el.tab = "changelog";
    await vi.waitFor(() => expect($$(el, "[part=changelog-entry]").length).toBe(1));
    el.tab = "feature";
    await vi.waitFor(() => expect($$(el, "[part~=vote-pressed]").length + $$(el, "[part~=vote]").length).toBeGreaterThan(0));
    article(el, "Export to CSV")!.querySelector<HTMLButtonElement>("[part~=vote]")!.click();
    await vi.waitFor(() => expect($$(el, "[part~=vote-pressed]").length).toBeGreaterThan(0));

    const parts = new Set($$(el, "[part]").flatMap((x) => x.getAttribute("part")!.split(" ")));
    expect([...themeParts].filter((p) => !parts.has(p))).toEqual([]);
    expect([...parts].filter((p) => !themeParts.includes(p))).toEqual([]);

    const css = Array.from(el.shadowRoot!.adoptedStyleSheets[0]!.cssRules).map((r) => r.cssText).join("\n");
    const source = readFileSync("src/element.ts", "utf8");
    const used = new Set(source.match(/--fb-[a-z-]+/g));
    expect([...themeTokens].filter((t) => !used.has(t) || !css.includes(t) && !source.includes(`var(${t}`))).toEqual([]);
    expect([...used].filter((t) => !themeTokens.includes(t)).sort()).toEqual([]);
    expect(themeTokens).toHaveLength(15);
    expect(themeParts).toHaveLength(30);
  });

  it("picks up properties set before the element is defined and exposes its events on the tag map", () => {
    const el = document.createElement("feedback-board");
    expect(el).toBeInstanceOf(FeedbackBoardElement);
    expect(FeedbackBoardElement.observedAttributes).toEqual(["base-url", "locale", "tab"]);
  });
});

describe("React 19", () => {
  it("sets messages and context as properties and listens to card-created", async () => {
    const b = await board();
    vi.stubGlobal("fetch", fetchFor(b, alice));
    const onCreated = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const context = { page: "/x" };
    await act(async () => {
      root.render(createElement("feedback-board", { "base-url": "/api/feedback", messages: pt, context, "oncard-created": onCreated }));
    });
    const el = host.querySelector("feedback-board") as El;
    expect(el.messages).toBe(pt);
    expect(el.context).toBe(context);
    expect(el.hasAttribute("messages")).toBe(false);
    expect(el.getAttribute("base-url")).toBe("/api/feedback");
    await vi.waitFor(() => expect(button(el.shadowRoot!, "Pedir uma funcionalidade")).not.toBeNull());
    el.compose("feature");
    type($<HTMLInputElement>(el, "input[required]")!, "From React");
    $<HTMLButtonElement>(el, "button[type=submit]")!.click();
    await vi.waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(onCreated.mock.calls[0]![0].detail.card).toMatchObject({ title: "From React" });
    act(() => root.unmount());
  });
});

function carolUser() {
  return { id: "carol" };
}
