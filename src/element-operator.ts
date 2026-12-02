/**
 * The operator tools of `<feedback-board>`: Hide, Publish, Stage, "Merge into"
 * (a picker over similar-card search, FB-0014) and the card's context, per card. `element.ts` loads this module with `import()`
 * the first time a snapshot says the viewer is an operator, so other users
 * never download it. It imports types only, so bundlers emit it as one chunk
 * with no code shared with the element; the DOM helpers come from the element.
 * Internal module: not in package.json exports.
 */
import type { BoardClient, BoardSnapshot, OperatorAction, Result } from "./client.js";
import type { Msg, UiMessages } from "./messages.js";
import type { Card, Stage } from "./types.js";

/** What the element gives the operator tools of one card. */
export interface OperatorHost {
  root: ShadowRoot;
  /** The element's DOM helpers: attributes and text only, never HTML. */
  h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs?: Record<string, string | boolean | null | undefined | ((event: any) => void)>, ...kids: (Node | string)[]): HTMLElementTagNameMap[K];
  btn(part: string, click: (e: Event) => void, ...kids: (Node | string)[]): HTMLButtonElement;
  text(el: Node, value: string): void;
  client(): BoardClient;
  snapshot(): BoardSnapshot;
  ui(): UiMessages;
  m<P>(msg: Msg<P>, params?: P): string;
  /** Runs an operator action: `board-error` on failure, `operator-action` on success. */
  act(action: OperatorAction, call: () => Promise<Result<Card>>): void;
}

export interface OperatorView {
  el: HTMLElement;
  /** `allowed`: the actions the server allows; `open`: the card's details are shown. */
  update(card: Card, allowed: OperatorAction[], open: boolean): void;
  /** Fills the selects and searches merge targets (on opening the details). */
  selects(): void;
}

const STAGES: Stage[] = ["received", "reviewing", "planned", "in_progress", "done", "closed"];

/** The operator controls of one card, shown as the server allows them. */
export function operatorView(host: OperatorHost, first: Card): OperatorView {
  const { root, h, btn, text, m } = host;
  const cid = first.id;
  const kind = first.kind;
  let card = first;
  let ctxFrom: unknown;

  const opHead = h("p", { class: "note" });
  const hideBtn = btn("", () => host.act("hide", () => host.client().operator.hide(cid, !card.hidden)));
  const pubBtn = btn("", () => host.act("publish", () => host.client().operator.publish(cid, { on: !card.published })));
  const stageLabel = h("span");
  const stageSel = h("select", { part: "input", change: () => host.act("stage", () => host.client().operator.setStage(cid, stageSel.value as Stage)) });
  const stageRow = h("label", {}, stageLabel, stageSel);
  const mergeLabel = h("span");
  const filterLabel = h("span");
  const mergeFilter = h("input", { part: "input", input: () => search(300) });
  const mergeSel = h("select", { part: "input", change: onMerge });
  const mergeRow = h("div", {}, h("label", {}, filterLabel, mergeFilter), h("label", {}, mergeLabel, mergeSel));
  let targets: Card[] = [];
  let seq = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** The merge targets were searched since the details last opened. */
  let searched = false;
  const ctxHead = h("p", { class: "note" });
  const ctx = h("dl");
  const el = h("div", { class: "more" }, opHead, h("div", { class: "row" }, hideBtn, pubBtn), stageRow, mergeRow, ctxHead, ctx);

  function onMerge() {
    const into = mergeSel.value;
    if (into) host.act("merge", () => host.client().operator.merge(cid, into));
    else if (card.mergedInto) host.act("merge", () => host.client().operator.unmerge(cid));
  }
  /** Similar-card search for merge targets: the filter text, else the card's title. */
  function search(wait: number) {
    clearTimeout(timer);
    const n = ++seq;
    timer = setTimeout(async () => {
      const r = await host.client().operator.mergeTargets(cid, mergeFilter.value.trim() || card.title);
      if (n !== seq) return;
      targets = r.ok ? r.value : [];
      if (root.activeElement !== mergeSel) mergeOptions();
    }, wait);
  }
  /** Fills the stage and merge selects, leaving a focused one alone. */
  function fill() {
    if (root.activeElement !== stageSel) {
      stageSel.replaceChildren(...STAGES.map((st) => h("option", { value: st }, host.client().stageName(kind, st))));
      stageSel.value = card.stage;
    }
    if (root.activeElement !== mergeSel && root.activeElement !== mergeFilter) mergeOptions();
  }
  function mergeOptions() {
    const u = host.ui();
    const now = card.mergedInto;
    // Titles become text nodes (append of a string), never HTML.
    mergeSel.replaceChildren(
      h("option", { value: "" }, m(u.operator.mergeNone)),
      ...(now ? [now, ...targets.filter((x) => x.id !== now.id)] : targets).map((x) => h("option", { value: x.id }, x.title)),
    );
    mergeSel.value = now?.id ?? "";
  }

  return {
    el,
    selects() {
      fill();
      searched = !mergeRow.hidden;
      if (searched) search(0);
    },
    update(x, allowed, open) {
      card = x;
      const u = host.ui();
      el.hidden = !allowed.length;
      text(opHead, m(u.operator.heading));
      text(hideBtn, m(x.hidden ? u.operator.unhide : u.operator.hide));
      pubBtn.hidden = !allowed.includes("publish");
      text(pubBtn, m(x.published ? u.operator.unpublish : u.operator.publish));
      // A merged card shows the stage of the card it was merged into.
      stageRow.hidden = !allowed.includes("stage") || !!x.mergedInto;
      text(stageLabel, m(u.operator.stage));
      mergeRow.hidden = !allowed.includes("merge");
      text(mergeLabel, m(u.operator.merge));
      text(filterLabel, m(u.operator.mergeFilter));
      if (open && allowed.length) fill();
      // Details opened before this view existed (the chunk was still loading): search now.
      if (open && !searched && !mergeRow.hidden) {
        searched = true;
        search(0);
      }
      if (!open) searched = false;
      const context = host.snapshot().info?.operator ? x.context : null;
      ctxHead.hidden = ctx.hidden = !context || !Object.keys(context).length;
      text(ctxHead, m(u.operator.context));
      if (context !== ctxFrom) {
        ctxFrom = context;
        ctx.replaceChildren(...Object.entries(context ?? {}).flatMap(([k, val]) => [h("dt", {}, k), h("dd", {}, String(val))]));
      }
    },
  };
}
