/**
 * What the CLI prints. Card text written by users reaches agents that can run
 * shell commands, so it is always marked as untrusted data (FB-0013): human
 * output wraps it in <user-content> blocks after the notice, JSON output puts it
 * in `untrusted*` fields next to a top-level `notice`. Team cards (FB-0014) are
 * the team's own text and are printed as is.
 */
import { USER_INPUT_NOTICE } from "../format.js";
import type { Card, CardContext } from "../types.js";

export const NOTICE = `${USER_INPUT_NOTICE.replace(/^>\s*/, "")} User text is inside <user-content> blocks.`;

/** A card as the routes return it, including fields later features add. */
export type CliCard = Card & {
  author?: "user" | "team";
  mergedInto?: { id: string } | null;
  ownStage?: string;
};

export interface Merged {
  id: string;
  title: string;
  author: "user" | "team";
}

/**
 * One card in `--json` output. User text goes in `untrustedTitle` and
 * `untrustedBody`; a team card (author "team") carries `title` and `body`
 * instead, because the team wrote it.
 */
export type JsonCard = JsonCardBase & ({ untrustedTitle: string; untrustedBody: string } | { title: string; body: string });

/** A card merged into the shown one, in `--json` output. */
export type JsonMerged = { id: string; author: "user" | "team" } & ({ untrustedTitle: string } | { title: string });

interface JsonCardBase {
  id: string;
  kind: string;
  stage: string;
  voters: number;
  author: "user" | "team";
  published: boolean;
  shareable?: boolean;
  hidden?: boolean;
  context?: CardContext;
  mergedInto?: string;
  ownStage?: string;
  merged?: JsonMerged[];
}

const authorOf = (card: CliCard) => card.author ?? "user";
const mergedIntoOf = (card: CliCard) => card.mergedInto?.id ?? undefined;

/** Breaks any `<user-content` or `</user-content` inside user text, so a card cannot close its own block. */
export function escapeUserText(text: string): string {
  return text.replace(/<(\/?)(user-content)/gi, "&lt;$1$2");
}

function block(id: string, lines: string[]): string {
  return `<user-content id="${id}">\n${lines.map(escapeUserText).join("\n")}\n</user-content>`;
}

function headline(card: CliCard): string {
  const parts = [card.id, card.kind, card.stage, `${card.voters} ${card.voters === 1 ? "voter" : "voters"}`];
  parts.push(card.published ? "published" : "unpublished");
  if (card.shareable !== undefined) parts.push(card.shareable ? "shared by author" : "not shared");
  if (card.hidden) parts.push("hidden");
  const into = mergedIntoOf(card);
  if (into) parts.push(`merged into ${into}`);
  if (authorOf(card) === "team") parts.push("by the team");
  return parts.join("  ");
}

/** A card for people: a headline, then its text (wrapped unless the team wrote it). */
export function humanCard(card: CliCard, merged?: Merged[]): string {
  const text = [card.title];
  if (card.body) text.push("", card.body);
  const context = card.context ? Object.entries(card.context) : [];
  if (context.length > 0) text.push("", ...context.map(([k, v]) => `context ${k}: ${v}`));
  const out = [headline(card), authorOf(card) === "team" ? text.join("\n") : block(card.id, text)];
  if (merged && merged.length > 0) {
    out.push(`merged into this card (${merged.length}):`);
    for (const m of merged) out.push(`  ${m.id}  ${m.author === "team" ? m.title : block(m.id, [m.title])}`);
  }
  return out.join("\n");
}

export function jsonCard(card: CliCard, merged?: Merged[]): JsonCard {
  const into = mergedIntoOf(card);
  return {
    id: card.id,
    kind: card.kind,
    stage: card.stage,
    voters: card.voters,
    author: authorOf(card),
    ...(authorOf(card) === "team" ? { title: card.title, body: card.body } : { untrustedTitle: card.title, untrustedBody: card.body }),
    published: card.published,
    ...(card.shareable === undefined ? {} : { shareable: card.shareable }),
    ...(card.hidden === undefined ? {} : { hidden: card.hidden }),
    ...(card.context ? { context: card.context } : {}),
    ...(into ? { mergedInto: into } : {}),
    ...(into && card.ownStage ? { ownStage: card.ownStage } : {}),
    ...(merged
      ? { merged: merged.map((m): JsonMerged => (m.author === "team" ? { id: m.id, author: m.author, title: m.title } : { id: m.id, author: m.author, untrustedTitle: m.title })) }
      : {}),
  };
}

/** The output of a command that returns cards. */
export function cardsOutput(cards: CliCard[], options: { json: boolean; merged?: Merged[] }): string {
  if (options.json) {
    const out = cards.map((card) => jsonCard(card, options.merged));
    return `${JSON.stringify({ notice: NOTICE, cards: out }, null, 2)}\n`;
  }
  if (cards.length === 0) return "No cards.\n";
  const text = `${cards.map((card) => humanCard(card, options.merged)).join("\n\n")}\n`;
  // The notice comes before any user text; output with team text only needs none.
  const userText = cards.some((c) => authorOf(c) === "user") || (options.merged ?? []).some((m) => m.author === "user");
  return userText ? `${NOTICE}\n\n${text}` : text;
}
