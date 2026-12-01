/**
 * Similar-card search without extensions or dictionaries: text is normalised
 * in JS (accents, case, short words, a few stop words) and stored as
 * `search_text`; the query becomes word-prefix LIKE patterns, ranked here.
 */

const STOP_WORDS = new Set([
  // en
  "the", "and", "for", "with", "not", "are", "but", "can", "this", "that", "from", "have", "you", "was", "when",
  // es
  "que", "los", "las", "del", "con", "por", "una", "para", "como",
  // fr
  "des", "les", "pour", "dans", "une", "est", "pas", "sur", "avec",
  // pt
  "com", "uma", "para", "nao", "dos", "das", "por",
  // it
  "per", "che", "non", "con", "una", "del", "della", "gli",
]);

export const MIN_QUERY = 3;
const MAX_QUERY = 200;
const MAX_TOKENS = 8;
const PREFIX = 5;
const MIN_RELEVANCE = 0.34;
export const SIMILAR_LIMIT = 5;

export function tokens(text: string): string[] {
  return text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length >= 3 && !STOP_WORDS.has(t));
}

/** The stored form: tokens of title and body, space separated and space padded. */
export function searchText(title: string, body: string): string {
  return ` ${tokens(`${title} ${body}`).join(" ")} `;
}

/** Query prefixes (unique, at most 8), or none for a query under 3 characters. */
export function queryPrefixes(query: string): string[] {
  const q = query.trim().slice(0, MAX_QUERY);
  if (q.length < MIN_QUERY) return [];
  return [...new Set(tokens(q).map((t) => t.slice(0, PREFIX)))].slice(0, MAX_TOKENS);
}

/** Word-start LIKE patterns. Prefixes are letters and digits only. */
export const likePatterns = (prefixes: string[]) => prefixes.map((p) => `% ${p}%`);

/**
 * Relevance per candidate: 2 points per prefix that starts a title word, else 1
 * if it starts a body word, divided by 2 points per prefix. Keeps at least 0.34,
 * sorted by relevance then voters.
 */
export function rank<T extends { title: string; body: string; voters: number }>(
  candidates: T[],
  prefixes: string[],
  limit = SIMILAR_LIMIT,
): T[] {
  const scored = candidates.map((card) => {
    const title = tokens(card.title);
    const body = tokens(card.body);
    let points = 0;
    for (const p of prefixes) {
      if (title.some((w) => w.startsWith(p))) points += 2;
      else if (body.some((w) => w.startsWith(p))) points += 1;
    }
    return { card, relevance: points / (2 * prefixes.length) };
  });
  return scored
    .filter((s) => s.relevance >= MIN_RELEVANCE)
    .sort((a, b) => b.relevance - a.relevance || b.card.voters - a.card.voters)
    .slice(0, limit)
    .map((s) => s.card);
}
