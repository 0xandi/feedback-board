/**
 * English is the only shipped catalogue (FB-0015). The es, fr, pt and it drafts in
 * examples/locales/ are not part of the package; they are checked here (and typed by
 * `npm run typecheck`) so they keep every key while the English catalogue changes.
 */
import { describe, expect, it } from "vitest";

import es from "../examples/locales/es.js";
import fr from "../examples/locales/fr.js";
import it_ from "../examples/locales/it.js";
import pt from "../examples/locales/pt.js";
import en from "../src/locales/en.js";
import { createIntl, format, mergeMessages, type FullMessages } from "../src/messages.js";

const LOCALES: Record<string, FullMessages> = { en, es, fr, pt, it: it_ };
/** Empty on purpose: an empty intro is not shown. */
const MAY_BE_EMPTY = new Set(["ui.intro"]);

function leaves(tree: object, prefix = ""): [string, unknown][] {
  return Object.entries(tree).flatMap(([k, v]) =>
    v !== null && typeof v === "object" ? leaves(v, `${prefix}${k}.`) : [[`${prefix}${k}`, v] as [string, unknown]],
  );
}

describe("message catalogue", () => {
  const keys = leaves(en).map(([k]) => k);

  it.each(Object.keys(LOCALES))("%s has every English key and no empty string", (code) => {
    const entries = leaves(LOCALES[code]!);
    expect(entries.map(([k]) => k).sort()).toEqual([...keys].sort());
    for (const [k, v] of entries) if (typeof v === "string" && !MAY_BE_EMPTY.has(k)) expect(v.trim(), k).not.toBe("");
  });

  it.each(Object.keys(LOCALES))("%s: function messages give text for 0, 1, 2 and 5", (code) => {
    const intl = createIntl(code);
    for (const [key, v] of leaves(LOCALES[code]!)) {
      if (typeof v !== "function") continue;
      for (const n of [0, 1, 2, 5]) {
        for (const params of [{}, { max: n, field: "title" }, { retryAfter: n }, { limit: "openCardsPerUser" }, { n, title: "T", stage: "S", name: "N" }]) {
          const text = (v as (p: object, i: typeof intl) => string)(params, intl);
          expect(text.trim(), `${code} ${key} ${JSON.stringify(params)}`).not.toBe("");
          expect(text).not.toContain("#");
        }
      }
    }
  });

  it.each([
    ["en", "1 second.", "2 seconds."],
    ["es", "1 segundo.", "5 segundos."],
    ["fr", "1 seconde.", "5 secondes."],
    ["pt", "1 segundo.", "5 segundos."],
    ["it", "1 secondo.", "5 secondi."],
  ])("%s picks the plural form by Intl.PluralRules", (code, one, other) => {
    const intl = createIntl(code);
    const rate = LOCALES[code]!.errors.rate;
    expect(format(rate, { retryAfter: 1 }, intl)).toMatch(new RegExp(`${one}$`));
    expect(format(rate, { retryAfter: other.startsWith("2") ? 2 : 5 }, intl)).toMatch(new RegExp(`${other}$`));
  });

  it("names done Shipped for features and Fixed for bugs", () => {
    expect(en.stages.feature.done).toBe("Shipped");
    expect(en.stages.bug.done).toBe("Fixed");
  });

  it("has the ui texts of the web component in English and the examples, plural by Intl", () => {
    const intl = createIntl("pt");
    expect(format(pt.ui.vote.count, { n: 1 }, intl)).toBe("1 voto");
    expect(format(pt.ui.vote.count, { n: 12345 }, intl)).toBe("12.345 votos");
    expect(en.ui.vote).toMatchObject({ feature: "I want this", bug: "Affects me too" });
    expect(format(en.ui.updates.merged, {}, createIntl("en"))).toBe("Merged into another card");
    expect(format(en.ui.merged.into, { title: "Dark mode", stage: "Planned" }, createIntl("en"))).toBe("Merged into Dark mode (Planned)");
    expect(format(pt.ui.updates.unmerged, { title: "Modo escuro" }, intl)).toBe("Já não está fundido com Modo escuro");
  });

  it("merges a partial override over English without touching English", () => {
    const merged = mergeMessages(en, { kinds: { bug: "Problem" } });
    expect(merged.kinds).toEqual({ feature: "Feature request", bug: "Problem" });
    expect(merged.errors).toBe(en.errors);
    expect(en.kinds.bug).toBe("Bug report");
  });

  it("formats numbers, dates and relative times per locale", () => {
    const de = createIntl("de");
    expect(de.number(1234.5)).toBe("1.234,5");
    expect(createIntl("en").date("2026-12-01")).toBe("Dec 1, 2026");
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString();
    expect(createIntl("en").relative(twoDaysAgo)).toBe("2 days ago");
    expect(createIntl("en")).toBe(createIntl("en"));
  });
});
