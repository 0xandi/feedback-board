/**
 * The operator tools of `<feedback-board>`: Hide, Publish, Stage, Duplicate and
 * the card's context, per card. `element.ts` loads this module with `import()`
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
  /** Fills the stage and duplicate selects (on opening the details). */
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
  const dupLabel = h("span");
  const filterLabel = h("span");
  const dupFilter = h("input", { part: "input", input: () => dupOptions() });
  const dupSel = h("select", { part: "input", change: () => host.act("duplicate", () => (dupSel.value ? host.client().operator.merge(cid, dupSel.value) : host.client().operator.unmerge(cid))) });
  const dupRow = h("div", {}, h("label", {}, filterLabel, dupFilter), h("label", {}, dupLabel, dupSel));
  const ctxHead = h("p", { class: "note" });
  const ctx = h("dl");
  const el = h("div", { class: "more" }, opHead, h("div", { class: "row" }, hideBtn, pubBtn), stageRow, dupRow, ctxHead, ctx);

  /** Fills the stage and duplicate selects, leaving a focused one alone. */
  function selects() {
    if (root.activeElement !== stageSel) {
      stageSel.replaceChildren(...STAGES.map((st) => h("option", { value: st }, host.client().stageName(kind, st))));
      stageSel.value = card.stage;
    }
    if (root.activeElement !== dupSel && root.activeElement !== dupFilter) dupOptions();
  }
  function dupOptions() {
    const u = host.ui();
    const q = dupFilter.value.trim().toLowerCase();
    // Titles become text nodes (append of a string), never HTML.
    dupSel.replaceChildren(
      h("option", { value: "" }, m(u.operator.duplicateNone)),
      ...host
        .snapshot()
        .lists[kind].cards.filter((x) => x.id !== cid && (x.id === card.mergedInto?.id || x.title.toLowerCase().includes(q)))
        .map((x) => h("option", { value: x.id }, x.title)),
    );
    dupSel.value = card.mergedInto?.id ?? "";
  }

  return {
    el,
    selects,
    update(x, allowed, open) {
      card = x;
      const u = host.ui();
      el.hidden = !allowed.length;
      text(opHead, m(u.operator.heading));
      text(hideBtn, m(x.hidden ? u.operator.unhide : u.operator.hide));
      pubBtn.hidden = !allowed.includes("publish");
      text(pubBtn, m(x.published ? u.operator.unpublish : u.operator.publish));
      stageRow.hidden = !allowed.includes("stage");
      text(stageLabel, m(u.operator.stage));
      dupRow.hidden = !allowed.includes("duplicate");
      text(dupLabel, m(u.operator.duplicate));
      text(filterLabel, m(u.operator.duplicateFilter));
      if (open && allowed.length) selects();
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
