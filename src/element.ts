/**
 * `<feedback-board>`: the whole board as one custom element, a thin view on the
 * client store (FB-0004; ships in v1 as the drop-in path for hosts not on React).
 *
 * Load the `feedback-board/element` module once, then:
 *
 *   <feedback-board base-url="/api/feedback"></feedback-board>
 *
 * It never fetches, decides visibility or computes counts itself: it renders
 * the store's snapshot and calls its actions. User text is only ever set with
 * `textContent`; no HTML is parsed anywhere. Safe to import where `HTMLElement`
 * does not exist (Node, server rendering): it registers only in a browser.
 */
import { createBoardClient, operatorActions, voteTarget, type BoardClient, type BoardSnapshot, type ClientError, type OperatorAction, type Result } from "./client.js";
import type { OperatorView } from "./element-operator.js";
import enUi from "./locales/en-ui.js";
import { format, mergeMessages, type DeepPartial, type Messages, type Msg, type UiMessages } from "./messages.js";
import type { Card, CardContext, CardKind, ChangelogEntry, Stage, Tab } from "./types.js";

/** What failed, in `board-error`. */
export type BoardErrorAction = "load" | "create" | "edit" | "remove" | "vote" | "seen" | "operator" | "changelog";

/** Events of `<feedback-board>`: dispatched after the server confirmed, `bubbles` and `composed`. */
export interface FeedbackBoardEventMap {
  "card-created": CustomEvent<{ card: Card }>;
  "card-edited": CustomEvent<{ card: Card }>;
  "card-removed": CustomEvent<{ cardId: string; kind: CardKind }>;
  "vote-changed": CustomEvent<{ cardId: string; votedByMe: boolean; voters: number }>;
  "operator-action": CustomEvent<{ cardId: string; action: OperatorAction; card: Card }>;
  "updates-seen": CustomEvent<{ cardIds?: string[]; unread: number }>;
  "tab-changed": CustomEvent<{ tab: Tab }>;
  "board-error": CustomEvent<{ action: BoardErrorAction; error: ClientError }>;
}

/**
 * Props for a host's JSX typings (React 19 sets `client`, `messages` and
 * `context` as properties and `on<event>` as listeners):
 *
 *   declare module "react" { namespace JSX { interface IntrinsicElements {
 *     "feedback-board": FeedbackBoardProps & { ref?: React.Ref<FeedbackBoardElement> };
 *   } } }
 */
export type FeedbackBoardProps = {
  "base-url"?: string;
  locale?: string;
  tab?: Tab;
  client?: BoardClient;
  messages?: DeepPartial<Messages>;
  context?: CardContext;
} & { [K in keyof FeedbackBoardEventMap as `on${K}`]?: (event: FeedbackBoardEventMap[K]) => void };

declare global {
  interface HTMLElementTagNameMap {
    "feedback-board": FeedbackBoardElement;
  }
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type
  interface HTMLElementEventMap extends FeedbackBoardEventMap {}
}

const TABS: Tab[] = ["feature", "bug", "changelog"];
type AutoKey = Exclude<keyof UiMessages["context"]["labels"], "error">;
const AUTO_KEYS: string[] = ["page", "appVersion", "browser", "viewport", "language"] satisfies AutoKey[];
const COLUMNS: Stage[][] = [["received", "reviewing"], ["planned"], ["in_progress"], ["done"]];

const CSS = `:host{--_s:var(--fb-surface,color-mix(in srgb,currentColor 5%,#0000));--_b:1px solid var(--fb-border,color-mix(in srgb,currentColor 22%,#0000));--_a:var(--fb-accent,light-dark(#0a5fc2,#7cc4ff));--_r:var(--fb-radius,8px);--_g:var(--fb-gap,16px);display:block;color:var(--fb-fg,currentColor);background:var(--fb-bg,#0000);font-family:var(--fb-font,inherit);font-size:var(--fb-font-size,inherit);line-height:1.45}
*{box-sizing:border-box;margin:0;overflow-wrap:anywhere}[hidden]{display:none!important}ul,ol{list-style:none;padding:0}
button,input,select,textarea{font:inherit;color:inherit;min-height:24px;min-width:24px;border:var(--_b);border-radius:var(--_r);padding:.25em .6em;background:#0000}
button{cursor:pointer;background:var(--_s)}summary{cursor:pointer}input,select,textarea{width:100%}[type=checkbox]{width:auto}
:focus-visible{outline:2px solid var(--fb-focus,var(--_a));outline-offset:2px}
[part~=button-primary],[part~=vote-pressed],[part~=tab-badge]{background:var(--_a);color:var(--fb-accent-fg,light-dark(#fff,#0b0e11));border:2px solid var(--_a)}
[part~=button-danger],[part~=error]{color:var(--fb-danger,light-dark(#b3261e,#ff9b9b))}
[part~=header],.row,.tags,.meta,[part~=updates],[part~=tabs],[part~=hints] li{display:flex;flex-wrap:wrap;align-items:center;gap:.5em}
[part~=header],[part~=updates],[part~=tabs],[part~=form],.cols{margin-bottom:var(--_g)}[part~=header]{justify-content:space-between}
[part~=updates],[part~=card-updated]{border:2px solid var(--_a);border-radius:var(--_r);padding:.5em}
[part~=tabs]{border-bottom:var(--_b)}[role=tab]{border:0;border-radius:0;background:0;border-bottom:3px solid #0000}[part~=tab-selected]{border-bottom-color:var(--_a);font-weight:700}
[part~=form],[part~=card],[part~=changelog-entry]{display:grid;gap:.5em;background:var(--_s);border:var(--_b);border-radius:var(--_r);padding:.75em}
[part~=hints],[part~=column] ul,[part~=changelog],.more{display:grid;gap:.5em}
.cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(var(--fb-column-min,220px),1fr));gap:var(--_g);align-items:start}
[part~=column]{background:var(--fb-column-bg,color-mix(in srgb,currentColor 3%,#0000));border-radius:var(--_r);padding:.5em}
[part~=card-body]{white-space:pre-wrap;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}.open [part~=card-body]{display:block}
.meta,.note,[part~=empty]{color:var(--fb-muted,color-mix(in srgb,currentColor 75%,#0000));font-size:.875em}[part~=tag],[part~=tab-badge]{border:var(--_b);border-radius:1em;padding:0 .5em;font-size:.875em}
[part~=vote]{margin-inline-start:auto}[part~=vote-pressed]::before{content:"\\2713  "/""}
@media (forced-colors:active){[part~=vote-pressed],[part~=tab-selected],[part~=card-updated]{border:2px solid CanvasText}}`;

let sheet: CSSStyleSheet | undefined;

type Kid = Node | string;
type Attrs = Record<string, string | boolean | null | undefined | ((event: any) => void)>;

/** Sets or removes an attribute, touching the DOM only when the value changes. */
function set(el: Element, name: string, value: string | boolean | null | undefined) {
  if (value === false || value == null) el.removeAttribute(name);
  else if (el.getAttribute(name) !== (value = value === true ? "" : value)) el.setAttribute(name, value);
}
/** Plain text only: never parsed as HTML. */
function text(el: Node, value: string): void {
  if (el.textContent !== value) el.textContent = value;
}
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...kids: Kid[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) typeof v === "function" ? el.addEventListener(k, v) : set(el, k, v);
  el.append(...kids);
  return el;
}
const btn = (part: string, click: (e: Event) => void, ...kids: Kid[]) => h("button", { type: "button", part: `button ${part}`.trim(), click }, ...kids);

/** The operator tools, loaded once per page the first time a viewer is an operator. */
let operatorTools: typeof import("./element-operator.js") | undefined;

interface CardView {
  li: HTMLLIElement;
  art: HTMLElement;
  update(card: Card): void;
}

interface Column {
  sec: HTMLElement;
  label: HTMLElement;
  count: HTMLElement;
  ul: HTMLUListElement;
  empty: HTMLElement;
}

interface Panel {
  el: HTMLElement;
  msg: HTMLElement;
  retry: HTMLButtonElement;
  body: HTMLElement;
  cols: Column[];
}

let seq = 0;

/** Builds the shadow tree once and keeps it in step with the store. */
function mount(root: ShadowRoot, board: FeedbackBoardElement) {
  const id = `fb${++seq}-`;
  let c: BoardClient | undefined;
  let s: BoardSnapshot;
  let u: UiMessages = enUi;
  let uFrom: unknown;
  let tab: Tab = "feature";
  let shownTabs: Tab[] = [];
  let tabsKey = "";
  let unsub: (() => void) | undefined;
  let frame = 0;
  let focusCard: string | null = null;
  let mode: "create" | "edit" | null = null;
  let formKind: CardKind = "feature";
  let editId = "";
  let opener: HTMLElement | null = null;
  let sending = false;
  let hintSaid = "";
  let changelogFrom: unknown;
  /** The bug form's technical details: what the store would send, the keys the user removed, and which preview is current. */
  let ctx: CardContext = {};
  let omit: string[] = [];
  let ctxShown: Promise<CardContext> | undefined;
  let opLoad: Promise<void> | undefined;
  const views = new Map<string, CardView>();
  const hintViews = new Map<string, CardView>();
  const panels = new Map<Tab, Panel>();
  const tabBtns = new Map<Tab, { b: HTMLButtonElement; label: HTMLElement; badge: HTMLElement }>();

  const emit = <K extends keyof FeedbackBoardEventMap>(type: K, detail: FeedbackBoardEventMap[K]["detail"]) =>
    board.dispatchEvent(new CustomEvent(type, { detail, bubbles: true, composed: true }));
  const m = <P>(msg: Msg<P>, params?: P) => format(msg, params as P, c!.intl);
  const say = (s: string) => text(status, s);
  const isKind = (t: unknown): t is CardKind => t === "feature" || t === "bug";
  const updated = () => new Map(s.updates.updates.map((x) => [x.cardId, x]));

  function clear() {
    text(alert, "");
    for (const [input, err] of [[titleIn, titleErr], [bodyIn, bodyErr]] as const) {
      set(input, "aria-invalid", null);
      text(err, "");
    }
  }
  function fail(action: BoardErrorAction, error: ClientError) {
    text(alert, error.message);
    emit("board-error", { action, error });
  }
  /** Loads the operator tools once; a failure is a `board-error` and is tried again on `reload()` or reconnect. */
  function loadOperator() {
    opLoad ??= import("./element-operator.js").then(
      (tools) => {
        operatorTools = tools;
        schedule();
      },
      () => fail("operator", { code: "network", message: c!.describe({ code: "network" }) }),
    );
  }

  // Skeleton, built once.
  const heading = h("h2", { part: "heading" });
  const intro = h("p", { class: "note" });
  const newBtn = btn("button-primary", () => compose());
  const header = h("div", { part: "header" }, h("div", {}, heading, intro), newBtn);
  const bannerText = h("span");
  const markAllBtn = btn("", markAll);
  const banner = h("div", { part: "updates", hidden: true }, bannerText, markAllBtn);
  const tablist = h("div", { role: "tablist", part: "tabs", keydown: onTabKey });
  const status = h("div", { role: "status", class: "note" });
  const alert = h("div", { role: "alert", part: "error" });

  const titleLabel = h("label", { for: `${id}t` });
  const titleIn = h("input", { id: `${id}t`, part: "input", required: true, minlength: "3", autocomplete: "off", input: onTitle, "aria-describedby": `${id}te` });
  const titleErr = h("p", { id: `${id}te`, part: "error" });
  const hintsHead = h("p");
  const hintsList = h("ul", { role: "list" });
  const hintsBox = h("div", { part: "hints", hidden: true }, hintsHead, hintsList);
  const bodyLabel = h("label", { for: `${id}b` });
  const bodyIn = h("textarea", { id: `${id}b`, part: "input", "aria-describedby": `${id}be` });
  const bodyErr = h("p", { id: `${id}be`, part: "error" });
  const shareIn = h("input", { type: "checkbox", part: "input" });
  const shareText = h("span");
  const shareRow = h("label", { class: "row" }, shareIn, shareText);
  const note = h("p", { class: "note" });
  const ctxTitle = h("summary");
  const ctxList = h("ul", { role: "list" });
  const ctxBox = h("details", { class: "note" }, ctxTitle, ctxList);
  const submitBtn = h("button", { type: "submit", part: "button button-primary" });
  const cancelBtn = btn("", () => closeForm());
  const form = h(
    "form",
    { part: "form", hidden: true, submit: onSubmit, keydown: (e: KeyboardEvent) => e.key === "Escape" && closeForm() },
    titleLabel, titleIn, titleErr, hintsBox, bodyLabel, bodyIn, bodyErr, shareRow, note, ctxBox, h("div", { class: "row" }, submitBtn, cancelBtn),
  );
  const wrap = h("div", {}, header, banner, tablist, status, alert, form);
  root.append(wrap);

  for (const t of TABS) {
    const label = h("span");
    const badge = h("span", { part: "tab-badge", hidden: true });
    const b = h("button", { type: "button", role: "tab", id: `${id}tab-${t}`, "aria-controls": `${id}p-${t}`, click: () => select(t, true) }, label, badge);
    tabBtns.set(t, { b, label, badge });
  }

  function panel(t: Tab): Panel {
    let p = panels.get(t);
    if (p) return p;
    const msg = h("p", { part: "empty" });
    const retry = btn("", () => {
      clear();
      if (isKind(t)) c?.load(t);
      else c?.loadChangelog();
    });
    const body = t === "changelog" ? h("ol", { part: "changelog" }) : h("div");
    const el = h("div", { id: `${id}p-${t}` }, msg, retry, body);
    const cols: Column[] = [];
    if (isKind(t)) {
      const grid = h("div", { class: "cols" });
      for (let i = 0; i < 5; i++) {
        const label = h("span");
        const count = h("span", { class: "note" });
        const head = i < 4 ? h("h3", { part: "column-heading", id: `${id}${t}${i}`, tabindex: "-1" }, label, " ", count) : h("summary", { part: "column-heading" }, label);
        const ul = h("ul", { role: "list" });
        const empty = h("p", { part: "empty" });
        const sec = i < 4 ? h("section", { part: "column", "aria-labelledby": `${id}${t}${i}` }, head, empty, ul) : h("details", { part: "column" }, head, ul);
        (i < 4 ? grid : body).append(sec);
        cols.push({ sec, label, count, ul, empty });
      }
      body.prepend(grid);
    }
    wrap.append(el);
    panels.set(t, (p = { el, msg, retry, body, cols }));
    return p;
  }

  /** Keeps `ul`'s children in the order of `cards`, moving existing nodes. */
  function place(ul: HTMLElement, cards: Card[], map: Map<string, CardView>, make: (card: Card) => CardView, keep: Set<string>) {
    cards.forEach((card, i) => {
      let v = map.get(card.id);
      if (!v) map.set(card.id, (v = make(card)));
      v.update(card);
      keep.add(card.id);
      if (ul.children[i] !== v.li) ul.insertBefore(v.li, ul.children[i] ?? null);
    });
    while (ul.children.length > cards.length) ul.lastElementChild!.remove();
  }

  /**
   * The vote control: a toggle on others' cards, the count as text on own cards.
   * On a merged card it shows and acts on the card it was merged into.
   */
  function voteControl(card: Card) {
    if (card.mine) {
      const count = h("span", { part: "vote-count" });
      return { el: count, update: (x: Card) => text(count, m(u.vote.count, { n: x.voters })) };
    }
    const label = h("span");
    const count = h("span", { part: "vote-count" });
    const b = btn("", () => vote(card.id), label, " ", count);
    return {
      el: b,
      update(card: Card) {
        const x = c!.getCard(voteTarget(card)) ?? card;
        set(b, "part", x.votedByMe ? "vote vote-pressed" : "vote");
        set(b, "aria-pressed", String(x.votedByMe));
        text(label, m(u.vote[x.kind]));
        text(count, c!.intl.number(x.voters));
      },
    };
  }

  function vote(id: string) {
    const card = c!.getCard(id);
    if (!card) return;
    const cardId = voteTarget(card);
    clear();
    void c!.vote(id, !(c!.getCard(cardId) ?? card).votedByMe).then((r) =>
      r.ok ? emit("vote-changed", { cardId, votedByMe: r.value.votedByMe, voters: r.value.voters }) : fail("vote", r.error),
    );
  }

  function hintView(card: Card): CardView {
    const title = h("span");
    const v = voteControl(card);
    const li = h("li", {}, title, v.el);
    return {
      li,
      art: li,
      update(x) {
        text(title, x.title);
        set(title, "lang", x.locale);
        v.update(x);
      },
    };
  }

  function cardView(first: Card): CardView {
    const cid = first.id;
    const kind = first.kind;
    const title = h("h4", { part: "card-title", id: `${id}c${cid}` });
    const body = h("p", { part: "card-body" });
    const tags = h("div", { class: "tags" });
    // "Merged into X (stage)": moves focus to X's card.
    const merged = btn("", () => {
      const to = card.mergedInto && views.get(card.mergedInto.id)?.art;
      if (!to) return void c!.reload(kind);
      to.closest("details")?.setAttribute("open", "");
      to.focus();
    });
    const date = h("time");
    const author = h("span");
    const v = voteControl(first);
    const more = h("div", { class: "more", id: `${id}m${cid}`, hidden: true });
    const detailsBtn = h("button", { type: "button", part: "button", click: toggle, "aria-expanded": "false", "aria-controls": more.id });
    const art = h("article", { tabindex: "-1", "aria-labelledby": title.id }, title, body, tags, merged, h("div", { class: "meta" }, date, author, detailsBtn, v.el), more);
    const li = h("li", {}, art);
    let card = first;
    let tagKey = "";

    // Own card: share toggle, Edit and Delete with an inline confirmation.
    const shareBox = h("input", { type: "checkbox", part: "input", change: () => act("edit", () => c!.edit(cid, { shareable: shareBox.checked })) });
    const shareLabel = h("span");
    const editBtn = btn("", () => openForm("edit", card));
    const delBtn = btn("button-danger", () => {
      actions.hidden = true;
      confirm.hidden = false;
      keepBtn.focus();
    });
    const keep = () => {
      confirm.hidden = true;
      actions.hidden = false;
      delBtn.focus();
    };
    const confirmText = h("p");
    const reallyBtn = btn("button-danger", remove);
    const keepBtn = btn("", keep);
    const actions = h("div", { class: "row" }, editBtn, delBtn);
    const confirm = h("div", { class: "row", hidden: true, keydown: (e: KeyboardEvent) => e.key === "Escape" && keep() }, confirmText, reallyBtn, keepBtn);
    const own = h("div", { class: "more" }, h("label", { class: "row" }, shareBox, shareLabel), actions, confirm);

    // Operator controls: from the lazily loaded operator module, shown as the server allows them.
    let op: OperatorView | undefined;
    more.append(own);

    /** The author's share toggle ("edit") or an operator action. */
    async function act(action: OperatorAction | "edit", call: () => Promise<Result<Card>>) {
      clear();
      const r = await call();
      if (!r.ok) {
        fail(action === "edit" ? action : "operator", r.error);
        if (action === "edit") void c!.reload(kind);
      } else if (action === "edit") {
        say(m(u.status.saved));
        emit("card-edited", { card: r.value });
      } else emit("operator-action", { cardId: cid, action, card: r.value });
    }
    async function remove() {
      clear();
      const r = await c!.remove(cid);
      if (!r.ok) {
        keep();
        fail("remove", r.error);
        void c!.reload(kind);
        return;
      }
      say(m(u.status.deleted));
      // The next card, else the column heading.
      (((li.nextElementSibling ?? li.previousElementSibling)?.firstChild ?? li.closest("section")?.firstChild ?? newBtn) as HTMLElement).focus();
      emit("card-removed", { cardId: cid, kind });
    }
    function toggle() {
      // `hidden` may also be "until-found" (still collapsed), so only `false` means open.
      const open = more.hidden !== false;
      more.hidden = !open;
      art.classList.toggle("open", open);
      set(detailsBtn, "aria-expanded", String(open));
      if (open) {
        op?.selects();
        if (updated().has(cid)) {
          void c!.markSeen([cid]).then((r) =>
            r.ok ? emit("updates-seen", { cardIds: [cid], unread: c!.getSnapshot().updates.unseen }) : fail("seen", r.error),
          );
        }
      }
    }

    return {
      li,
      art,
      update(x) {
        card = x;
        const upd = updated().get(cid);
        const priv = x.mine && (!x.published || !x.shareable);
        const opAllowed = operatorActions(s.info);
        set(art, "part", `card${x.mine ? " card-mine" : ""}${upd ? " card-updated" : ""}${priv ? " card-private" : ""}${x.mergedInto ? " card-merged" : ""}`);
        set(art, "aria-busy", s.lists[kind].busy[cid] ? "true" : null);
        text(title, x.title);
        text(body, x.body);
        set(title, "lang", x.locale);
        set(body, "lang", x.locale);
        body.hidden = !x.body;
        const tagTexts = [
          x.mine && m(u.card.mine),
          priv && m(u.card.private),
          x.stage === "reviewing" && c!.stageName(kind, "reviewing"),
          s.info?.operator && !x.published && m(u.card.unpublished),
          x.hidden && m(u.card.hidden),
          upd &&
            (upd.type === "stage"
              ? m(u.card.updated, { stage: c!.stageName(kind, upd.to) })
              : m(u.updates[upd.type], { title: upd.mergedInto?.title })),
        ].filter((t): t is string => !!t);
        if (tagTexts.join("\n") !== tagKey) {
          tagKey = tagTexts.join("\n");
          tags.replaceChildren(...tagTexts.map((t) => h("span", { part: "tag" }, t)));
        }
        text(date, c!.intl.relative(x.createdAt));
        merged.hidden = !x.mergedInto;
        if (x.mergedInto) text(merged, m(u.merged.into, { title: x.mergedInto.title, stage: c!.stageName(kind, x.mergedInto.stage) }));
        text(author, x.author === "team" ? m(u.card.byTeam) : x.authorName ? m(u.card.by, { name: x.authorName }) : "");
        v.update(x);
        text(detailsBtn, m(u.card.details));

        own.hidden = !x.mine;
        shareBox.checked = !!x.shareable;
        text(shareLabel, m(u.form.share));
        if (!x.editable) actions.hidden = confirm.hidden = true;
        else if (confirm.hidden) actions.hidden = false;
        text(editBtn, m(u.card.edit));
        text(delBtn, m(u.card.delete));
        text(reallyBtn, m(u.card.delete));
        text(keepBtn, m(u.card.deleteKeep));
        text(confirmText, m(u.card.deleteConfirm));

        if (!op && opAllowed.length && operatorTools) {
          op = operatorTools.operatorView({ root, h, btn, text, client: () => c!, snapshot: () => s, ui: () => u, m, act }, x);
          more.append(op.el);
        }
        op?.update(x, opAllowed, !more.hidden);
      },
    };
  }

  /** Loading, error with "Try again", or `empty` once ready. */
  function phase(p: Panel, slice: { phase: string; error: ClientError | null }, empty: string) {
    const ready = slice.phase === "ready";
    text(p.msg, ready ? empty : slice.phase === "error" ? slice.error!.message : m(u.loading));
    p.msg.hidden = !p.msg.textContent;
    p.retry.hidden = slice.phase !== "error";
    text(p.retry, m(u.retry));
    p.body.hidden = !ready;
  }

  function renderList(t: CardKind, keep: Set<string>) {
    const p = panel(t);
    const l = s.lists[t];
    phase(p, l, "");
    [...COLUMNS, ["closed"] as Stage[]].forEach((stages, i) => {
      const col = p.cols[i]!;
      const cards = l.cards.filter((x) => stages.includes(x.stage));
      text(col.label, i < 4 ? c!.stageName(t, stages[0]!) : m(u.closed, { n: cards.length }));
      text(col.count, m(u.column.count, { n: cards.length }));
      text(col.empty, m(u.column.empty));
      col.empty.hidden = cards.length > 0;
      if (i === 4) col.sec.hidden = !cards.length;
      place(col.ul, cards, views, cardView, keep);
    });
  }

  function renderChangelog() {
    const p = panel("changelog");
    const cl = s.changelog;
    phase(p, cl, cl.entries.length ? "" : m(u.changelog.empty));
    if (changelogFrom === cl.entries && uFrom === c!.messages) return;
    changelogFrom = cl.entries;
    p.body.replaceChildren(...cl.entries.map(entry));
  }

  function entry(e: ChangelogEntry) {
    const time = h("time", { datetime: e.date }, c!.intl.date(e.date));
    const li = h("li", { part: "changelog-entry" }, h("h3", {}, e.title), time);
    if (e.summary) li.append(h("p", {}, e.summary));
    for (const sec of e.sections) {
      const head = sec.kind === "other" ? (sec.heading ?? "") : m(u.changelog.sections[sec.kind]);
      li.append(h("h4", {}, head), h("ul", {}, ...sec.items.map((item) => h("li", {}, item))));
    }
    try {
      const url = new URL(e.url ?? "");
      if (url.protocol === "http:" || url.protocol === "https:") {
        li.append(h("a", { href: url.href, target: "_blank", rel: "noopener noreferrer" }, m(u.changelog.readMore)));
      }
    } catch {
      // no link
    }
    return li;
  }

  function render() {
    frame = 0;
    c = board.client;
    wrap.hidden = !c;
    if (!c) return;
    s = c.getSnapshot();
    if (s.info?.operator && !operatorTools) loadOperator();
    if (uFrom !== c.messages) {
      u = mergeMessages(enUi, c.messages.ui);
    }
    const info = s.info;
    shownTabs = info ? info.tabs.filter((t) => TABS.includes(t)) : [tab];
    if (!shownTabs.includes(tab)) select(shownTabs[0] ?? "feature", false);
    const active = root.activeElement as HTMLElement | null;
    const keep = new Set<string>();
    set(wrap, "lang", c.locale);

    text(heading, m(u.title));
    heading.hidden = !heading.textContent;
    text(intro, m(u.intro));
    intro.hidden = !intro.textContent;
    newBtn.hidden = !isKind(tab) || !info?.kinds.includes(tab);
    if (isKind(tab)) text(newBtn, m(u.new[tab]));

    const unseen = s.updates.unseen;
    banner.hidden = !unseen;
    text(bannerText, m(u.updates.banner, { n: unseen }));
    text(markAllBtn, m(u.updates.markAll));

    tablist.hidden = shownTabs.length < 2;
    // Configured tabs change only with the server config: rebuild when they do.
    if (tabsKey !== (tabsKey = shownTabs.join())) tablist.replaceChildren(...shownTabs.map((t) => tabBtns.get(t)!.b));
    shownTabs.forEach((t) => {
      const { b, label, badge } = tabBtns.get(t)!;
      const on = t === tab;
      set(b, "aria-selected", String(on));
      b.tabIndex = on ? 0 : -1;
      set(b, "part", on ? "tab tab-selected" : "tab");
      text(label, m(u.tabs[t]));
      const n = s.updates.updates.filter((x) => x.kind === t).length;
      badge.hidden = !n;
      text(badge, m(u.tabs.updated, { n }));
    });

    for (const t of TABS) {
      if (!shownTabs.includes(t) && !panels.has(t)) continue;
      if (isKind(t)) renderList(t, keep);
      else renderChangelog();
      const p = panels.get(t)!;
      p.el.hidden = t !== tab;
      set(p.el, "role", tablist.hidden ? null : "tabpanel");
      set(p.el, "aria-labelledby", tablist.hidden ? null : `${id}tab-${t}`);
    }
    for (const [cid, v] of views) if (!keep.has(cid)) (v.li.remove(), views.delete(cid));

    // Form and hints.
    if (mode) {
      const hs = s.hints[formKind];
      const show = mode === "create" && hs.cards.length > 0;
      hintsBox.hidden = !show;
      // Hint views are kept for reuse (bounded by the cards a user sees).
      place(hintsList, show ? hs.cards : [], hintViews, hintView, new Set());
      if (mode === "create" && hs.phase === "ready" && hs.text !== hintSaid) {
        hintSaid = hs.text;
        if (hs.cards.length) say(m(u.hints.found, { n: hs.cards.length }));
      }
      set(submitBtn, "aria-disabled", sending || s.lists[formKind].creating ? "true" : null);
    }

    if (active && active.isConnected && root.activeElement !== active) active.focus();
    if (focusCard) {
      views.get(focusCard)?.art.focus();
      focusCard = null;
    }
    uFrom = c.messages;
  }

  function schedule() {
    if (frame) return;
    frame = requestAnimationFrame(render);
  }

  function ensure() {
    if (!c) return;
    if (isKind(tab)) void c.load(tab);
    else {
      if (!s.info) void c.load("feature");
      void c.loadChangelog();
    }
  }

  function select(t: Tab, user: boolean) {
    if (t === tab && !user) return;
    const changed = t !== tab;
    tab = t;
    if (board.getAttribute("tab") !== t) board.setAttribute("tab", t);
    if (mode && isKind(t) && t !== formKind) closeForm(false);
    ensure();
    schedule();
    if (user) {
      tabBtns.get(t)!.b.focus();
      if (changed) emit("tab-changed", { tab: t });
    }
  }

  function onTabKey(e: KeyboardEvent) {
    const i = shownTabs.indexOf(tab);
    const n = shownTabs.length;
    const j = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: n - 1 }[e.key];
    if (j === undefined) return;
    e.preventDefault();
    select(shownTabs[(j + n) % n]!, true);
  }

  function markAll() {
    clear();
    void c?.markSeen().then((r) => (r.ok ? emit("updates-seen", { unread: c!.getSnapshot().updates.unseen }) : fail("seen", r.error)));
  }

  function onTitle() {
    if (mode === "create") c?.setHintText(formKind, titleIn.value);
  }

  /** One line per attached key, each with a remove button; `focusAt` moves focus after a removal. */
  function renderContext(focusAt = -1) {
    const l = u.context.labels;
    const lines = Object.entries(ctx).filter(([k]) => !omit.includes(k));
    ctxList.replaceChildren(
      ...(lines.length
        ? lines.map(([k, v], i) => {
            const err = /^error(\d)$/.exec(k);
            const label = err ? m(l.error, { n: +err[1]! }) : AUTO_KEYS.includes(k) ? m(l[k as AutoKey]) : k;
            const remove = btn("", () => {
              omit.push(k);
              renderContext(i);
            }, m(u.context.remove, { label }));
            return h("li", { class: "row" }, h("strong", {}, label), h("span", {}, v), remove);
          })
        : [h("li", {}, m(u.context.empty))]),
    );
    if (focusAt >= 0) {
      const buttons = ctxList.querySelectorAll("button");
      (buttons[focusAt] ?? buttons[focusAt - 1] ?? ctxTitle).focus();
    }
  }

  function openForm(how: "create" | "edit", card?: Card) {
    if (!c) return;
    clear();
    opener = root.activeElement as HTMLElement | null;
    mode = how;
    formKind = card?.kind ?? (isKind(tab) ? tab : "feature");
    editId = card?.id ?? "";
    const info = c.getSnapshot().info;
    text(titleLabel, m(u.form.title));
    text(hintsHead, m(u.hints.heading));
    text(bodyLabel, m(u.form.body));
    set(titleIn, "placeholder", m(u.form.titlePlaceholder[formKind]));
    set(bodyIn, "placeholder", m(u.form.bodyPlaceholder[formKind]));
    set(titleIn, "maxlength", info && String(info.titleMax));
    set(bodyIn, "maxlength", info && String(info.bodyMax));
    titleIn.value = card?.title ?? "";
    bodyIn.value = card?.body ?? "";
    shareRow.hidden = note.hidden = how === "edit";
    shareIn.checked = !!info?.shareDefault?.[formKind];
    text(shareText, m(u.form.share));
    text(note, m(u.form.context));
    // Bug reports show what they carry; the user can remove any line.
    ctxBox.hidden = how === "edit" || formKind !== "bug";
    ctxBox.open = false;
    text(ctxTitle, m(u.context.title));
    ctx = {};
    omit = [];
    ctxList.replaceChildren();
    // The card later carries exactly this preview minus the removed lines; a failed preview shows and sends none.
    const shown = (ctxShown = ctxBox.hidden ? undefined : c.previewContext("bug", board.context).catch(() => ({})));
    void shown?.then((x) => {
      if (shown !== ctxShown) return;
      ctx = x;
      renderContext();
    });
    text(submitBtn, m(how === "edit" ? u.form.save : u.form.submit));
    text(cancelBtn, m(u.form.cancel));
    hintSaid = "";
    form.hidden = false;
    schedule();
    titleIn.focus();
  }

  function closeForm(refocus = true) {
    form.hidden = true;
    if (mode && c) c.clearHints(formKind);
    mode = null;
    clear();
    if (refocus) (opener?.isConnected ? opener : newBtn).focus();
  }

  async function onSubmit(e: Event) {
    e.preventDefault();
    if (!c || !mode || sending) return;
    clear();
    sending = true;
    schedule();
    const editing = mode === "edit";
    const body = bodyIn.value;
    const r = editing
      ? await c.edit(editId, { title: titleIn.value, body })
      : await c.create({
          kind: formKind, title: titleIn.value, body, context: board.context, shareable: shareIn.checked,
          ...(ctxShown && { shownContext: await ctxShown, omitContext: omit }),
        });
    sending = false;
    schedule();
    if (!r.ok) {
      fail(editing ? "edit" : "create", r.error);
      const field = r.error.code === "invalid" ? r.error.detail?.field : undefined;
      const pair = field === "title" ? ([titleIn, titleErr] as const) : field === "body" ? ([bodyIn, bodyErr] as const) : null;
      if (pair) {
        set(pair[0], "aria-invalid", "true");
        text(pair[1], r.error.message);
      }
      if (editing && r.error.code !== "invalid") void c.reload(formKind);
      return;
    }
    closeForm(false);
    say(m(editing ? u.status.saved : u.status.created));
    focusCard = r.value.id;
    emit(editing ? "card-edited" : "card-created", { card: r.value });
  }

  function compose(kind?: CardKind) {
    const k = kind ?? (isKind(tab) ? tab : (c?.getSnapshot().info?.kinds[0] ?? "feature"));
    if (k !== tab) select(k, false);
    openForm("create");
  }

  return {
    connect() {
      unsub?.();
      if (!operatorTools) opLoad = undefined;
      c = board.client;
      const wanted = board.getAttribute("tab");
      if (TABS.includes(wanted as Tab)) tab = wanted as Tab;
      if (c) {
        s = c.getSnapshot();
        unsub = c.subscribe(schedule);
        ensure();
        void c.loadUpdates();
      }
      schedule();
    },
    disconnect() {
      unsub?.();
      unsub = undefined;
      cancelAnimationFrame(frame);
      frame = 0;
      if (mode) c?.clearHints(formKind);
    },
    select(t: string | null) {
      if (TABS.includes(t as Tab) && t !== tab) select(t as Tab, false);
    },
    tab: () => tab,
    reload() {
      if (!operatorTools) opLoad = undefined;
      if (!c) return;
      if (isKind(tab)) void c.reload(tab);
      else void c.loadChangelog();
      void c.loadUpdates();
    },
    compose,
  };
}

/** `HTMLElement` in a browser; an empty class where it does not exist (Node, server rendering). */
const Base = (globalThis.HTMLElement ?? class {}) as typeof HTMLElement;

/**
 * The `<feedback-board>` element. Give it `base-url` (it creates its own
 * client) or a `client` shared with other UI on the page.
 */
export class FeedbackBoardElement extends Base {
  static observedAttributes = ["base-url", "locale", "tab"];
  #client: BoardClient | undefined;
  #own: BoardClient | undefined;
  #messages: DeepPartial<Messages> | undefined;
  #context: CardContext = {};
  #view: ReturnType<typeof mount> | undefined;

  /** A store shared with other UI on the page; wins over `baseUrl`. Reading it gives the client in use. */
  get client(): BoardClient | undefined {
    return this.#active();
  }
  set client(client: BoardClient | undefined) {
    this.#client = client ?? undefined;
    this.#restart();
  }
  /** Where `board.handler` is mounted; the element creates its own client from it. */
  get baseUrl(): string | null {
    return this.getAttribute("base-url");
  }
  set baseUrl(url: string | null) {
    set(this, "base-url", url);
  }
  /** BCP 47. Default: `lang` of the closest ancestor, else "en". */
  get locale(): string {
    return this.getAttribute("locale") || this.closest("[lang]")?.getAttribute("lang") || "en";
  }
  set locale(locale: string | null) {
    set(this, "locale", locale);
  }
  /** Merged over English, key by key, e.g. `pt` from `feedback-board/locales/pt`. Property only. */
  get messages(): DeepPartial<Messages> | undefined {
    return this.#messages;
  }
  set messages(messages: DeepPartial<Messages> | undefined) {
    this.#messages = messages;
    this.#applyLocale();
  }
  /** Host facts sent with each new card (page, app version); shown to the team only. Property only. */
  get context(): CardContext {
    return this.#context;
  }
  set context(context: CardContext | undefined) {
    this.#context = context ?? {};
  }
  /** The tab shown: "feature", "bug" or "changelog". Reflected as the `tab` attribute. */
  get tab(): Tab {
    return this.#view?.tab() ?? ((this.getAttribute("tab") as Tab | null) || "feature");
  }
  set tab(tab: Tab) {
    this.setAttribute("tab", tab);
  }

  /** Loads the current tab and the updates again. */
  reload(): void {
    this.#view?.reload();
  }
  /** Switches to the tab of `kind`, opens the form and focuses the title. */
  compose(kind?: CardKind): void {
    this.#view?.compose(kind);
  }

  connectedCallback(): void {
    for (const p of ["client", "baseUrl", "locale", "messages", "context", "tab"] as const) {
      if (Object.hasOwn(this, p)) {
        const value = this[p];
        delete (this as any)[p];
        (this as any)[p] = value;
      }
    }
    if (!this.#view) {
      const root = this.shadowRoot ?? this.attachShadow({ mode: "open" });
      if (!sheet) (sheet = new CSSStyleSheet()).replaceSync(CSS);
      root.adoptedStyleSheets = [sheet];
      this.#view = mount(root, this);
    }
    this.#view.connect();
  }
  disconnectedCallback(): void {
    this.#view?.disconnect();
  }
  attributeChangedCallback(name: string, old: string | null, value: string | null): void {
    if (old === value) return;
    if (name === "base-url") {
      this.#own = undefined;
      this.#restart();
    } else if (name === "locale") this.#applyLocale();
    else this.#view?.select(value);
  }

  #active(): BoardClient | undefined {
    if (this.#client) return this.#client;
    const baseUrl = this.getAttribute("base-url");
    if (baseUrl == null) return undefined;
    return (this.#own ??= createBoardClient({ baseUrl, locale: this.locale, ...(this.#messages ? { messages: this.#messages } : {}) }));
  }
  #restart() {
    if (this.isConnected) this.#view?.connect();
  }
  /** A shared client's locale is changed only when the element sets one. */
  #applyLocale() {
    const c = this.#active();
    if (c && (c === this.#own || this.hasAttribute("locale") || this.#messages)) c.setLocale(this.locale, this.#messages);
  }
}

if (typeof customElements !== "undefined" && !customElements.get("feedback-board")) {
  customElements.define("feedback-board", FeedbackBoardElement);
}
