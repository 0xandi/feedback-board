import type { Card, NewCard, Stage } from "./types.js";

/**
 * `<feedback-board>`: the board UI as a plain custom element, usable from any
 * framework or none. It never talks to a server itself: the host gives it three
 * functions that call the host's own API (which calls `board.list/create/vote`).
 *
 *   import "feedback-board/element";
 *   const el = document.querySelector("feedback-board");
 *   el.api = {
 *     list: () => fetch("/api/board").then((r) => r.json()),
 *     create: (input) => post("/api/board", input),
 *     vote: (id, on) => post(`/api/board/${id}/vote`, { on }),
 *   };
 *
 * User text is only ever set with textContent, never parsed as HTML.
 * Style it with the CSS custom properties listed in `STYLE`.
 */
export interface BoardApi {
  list(): Promise<Card[]>;
  create(input: NewCard): Promise<Card>;
  vote(cardId: string, on: boolean): Promise<number>;
}

export interface Column {
  label: string;
  stages: Stage[];
}

export const DEFAULT_COLUMNS: Column[] = [
  { label: "Received", stages: ["received", "reviewing"] },
  { label: "Planned", stages: ["planned"] },
  { label: "In progress", stages: ["in_progress"] },
  { label: "Done", stages: ["done"] },
];

const STYLE = `
:host {
  --fb-bg: #111418; --fb-fg: #f4f6f8; --fb-muted: #b8c0c8; --fb-card: #1c2128;
  --fb-border: #3a434d; --fb-accent: #7cc4ff; --fb-accent-fg: #0b0e11;
  --fb-radius: 8px; --fb-font: system-ui, sans-serif; --fb-size: 16px;
  display: block; background: var(--fb-bg); color: var(--fb-fg);
  font: var(--fb-size)/1.45 var(--fb-font); padding: 16px;
}
* { box-sizing: border-box; }
button, input, select, textarea { font: inherit; color: inherit; }
.bar { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 16px; }
.bar h2 { margin: 0; font-size: 1.25em; }
.primary { background: var(--fb-accent); color: var(--fb-accent-fg); border: 0; border-radius: var(--fb-radius); padding: 8px 14px; font-weight: 700; cursor: pointer; }
.columns { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px; }
.column h3 { margin: 0 0 8px; font-size: 1em; color: var(--fb-muted); }
.card { background: var(--fb-card); border: 1px solid var(--fb-border); border-radius: var(--fb-radius); padding: 12px; margin-bottom: 10px; }
.card .title { font-weight: 700; margin: 0 0 4px; overflow-wrap: anywhere; }
.card .body { margin: 0 0 8px; color: var(--fb-muted); white-space: pre-wrap; overflow-wrap: anywhere; }
.meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 0.875em; color: var(--fb-muted); }
.tag { border: 1px solid var(--fb-border); border-radius: 999px; padding: 0 8px; }
.vote { margin-left: auto; background: transparent; border: 1px solid var(--fb-border); border-radius: var(--fb-radius); padding: 2px 10px; cursor: pointer; font-weight: 700; }
.vote[aria-pressed="true"] { background: var(--fb-accent); color: var(--fb-accent-fg); border-color: var(--fb-accent); }
.vote:disabled { cursor: default; opacity: 0.7; }
form { background: var(--fb-card); border: 1px solid var(--fb-border); border-radius: var(--fb-radius); padding: 12px; margin-bottom: 16px; display: grid; gap: 10px; }
label { display: grid; gap: 4px; font-weight: 600; }
input, select, textarea { background: var(--fb-bg); border: 1px solid var(--fb-border); border-radius: var(--fb-radius); padding: 8px; }
textarea { min-height: 96px; resize: vertical; }
.actions { display: flex; gap: 8px; justify-content: flex-end; }
.secondary { background: transparent; border: 1px solid var(--fb-border); border-radius: var(--fb-radius); padding: 8px 14px; cursor: pointer; }
.error { color: #ff9b9b; font-weight: 600; margin: 0; }
.empty { color: var(--fb-muted); margin: 0; }
`;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & { className?: string } = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  Object.assign(node, props);
  for (const child of children) node.append(child);
  return node;
}

export class FeedbackBoardElement extends HTMLElement {
  #api: BoardApi | null = null;
  #columns: Column[] = DEFAULT_COLUMNS;
  #cards: Card[] = [];
  #error = "";
  #formOpen = false;
  #formOpenedAt = 0;
  #root: ShadowRoot;

  constructor() {
    super();
    this.#root = this.attachShadow({ mode: "open" });
  }

  set api(api: BoardApi) {
    this.#api = api;
    void this.refresh();
  }

  set columns(columns: Column[]) {
    this.#columns = columns;
    this.#render();
  }

  connectedCallback() {
    this.#render();
  }

  async refresh() {
    if (!this.#api) return;
    try {
      this.#cards = await this.#api.list();
      this.#error = "";
    } catch (error) {
      this.#error = (error as Error)?.message || "Could not load the board";
    }
    this.#render();
  }

  #render() {
    const heading = this.getAttribute("heading") ?? "Feedback";
    const bar = el(
      "div",
      { className: "bar" },
      el("h2", { textContent: heading }),
      el("button", {
        className: "primary",
        type: "button",
        textContent: "New card",
        onclick: () => {
          this.#formOpen = true;
          this.#formOpenedAt = Date.now();
          this.#render();
        },
      }),
    );

    const parts: Node[] = [el("style", { textContent: STYLE }), bar];
    if (this.#error) parts.push(el("p", { className: "error", role: "alert", textContent: this.#error }));
    if (this.#formOpen) parts.push(this.#form());

    const columns = el("div", { className: "columns" });
    for (const column of this.#columns) {
      const cards = this.#cards.filter((card) => column.stages.includes(card.stage));
      const section = el("section", { className: "column" }, el("h3", { textContent: `${column.label} (${cards.length})` }));
      if (cards.length === 0) section.append(el("p", { className: "empty", textContent: "Nothing here yet" }));
      for (const card of cards) section.append(this.#card(card));
      columns.append(section);
    }
    parts.push(columns);
    this.#root.replaceChildren(...parts);
  }

  #card(card: Card): HTMLElement {
    const meta = el("div", { className: "meta" }, el("span", { className: "tag", textContent: card.kind === "bug" ? "Bug" : "Feature" }));
    if (card.mine) meta.append(el("span", { className: "tag", textContent: "Yours" }));
    if (card.authorName) meta.append(el("span", { textContent: card.authorName }));
    const vote = el("button", {
      className: "vote",
      type: "button",
      textContent: `▲ ${card.voters}`,
      disabled: card.mine,
      title: card.mine ? "Your card" : card.votedByMe ? "Remove your vote" : "I want this too",
      onclick: async () => {
        if (!this.#api || card.mine) return;
        try {
          card.voters = await this.#api.vote(card.id, !card.votedByMe);
          card.votedByMe = !card.votedByMe;
        } catch (error) {
          this.#error = (error as Error)?.message || "Could not save the vote";
        }
        this.#render();
      },
    });
    vote.setAttribute("aria-pressed", String(card.votedByMe));
    meta.append(vote);

    const node = el("article", { className: "card" }, el("p", { className: "title", textContent: card.title }));
    if (card.body) node.append(el("p", { className: "body", textContent: card.body }));
    node.append(meta);
    return node;
  }

  #form(): HTMLElement {
    const kind = el("select", { name: "kind" }, el("option", { value: "feature", textContent: "Feature request" }), el("option", { value: "bug", textContent: "Bug" }));
    const title = el("input", { name: "title", required: true, minLength: 3, maxLength: 120 });
    const body = el("textarea", { name: "body", maxLength: 4000 });
    const form = el(
      "form",
      {
        onsubmit: async (event: Event) => {
          event.preventDefault();
          if (!this.#api) return;
          try {
            const card = await this.#api.create({
              kind: kind.value as NewCard["kind"],
              title: title.value,
              body: body.value,
              fillMs: Date.now() - this.#formOpenedAt,
            });
            this.#cards = [card, ...this.#cards];
            this.#formOpen = false;
            this.#error = "";
          } catch (error) {
            this.#error = (error as Error)?.message || "Could not add the card";
          }
          this.#render();
        },
      },
      el("label", {}, "Type", kind),
      el("label", {}, "Title", title),
      el("label", {}, "Details (optional)", body),
      el(
        "div",
        { className: "actions" },
        el("button", {
          className: "secondary",
          type: "button",
          textContent: "Cancel",
          onclick: () => {
            this.#formOpen = false;
            this.#render();
          },
        }),
        el("button", { className: "primary", type: "submit", textContent: "Add card" }),
      ),
    );
    return form;
  }
}

if (typeof customElements !== "undefined" && !customElements.get("feedback-board")) {
  customElements.define("feedback-board", FeedbackBoardElement);
}
