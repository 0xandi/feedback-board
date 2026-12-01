import { describe, expect, it } from "vitest";

import { normaliseEntries } from "../src/changelog.js";
import { fromJson } from "../src/index.js";
import nuro from "./fixtures/nuro-changelog.json";

describe("fromJson", () => {
  it("reads nuro's file: public: false hidden, sections in features, improvements, fixes order", async () => {
    const entries = normaliseEntries(await fromJson(nuro).read({}));
    expect(entries.map((e) => e.title)).toEqual(["Week 26 Updates: Change log and Spain"]);
    expect(entries[0]!.sections.map((s) => s.kind)).toEqual(["features", "improvements", "fixes"]);
  });

  it("shows entries without a public field, accepts a bare array and skips invalid entries", async () => {
    const source = fromJson([
      { title: "No flag", date: "2026-01-02", features: ["A"] },
      { title: "", date: "2026-01-03" },
      { title: "Bad date", date: "2026-02-30" },
      { title: "Hidden", date: "2026-01-04", public: false },
      { title: "Own sections", date: "2026-01-01", fixes: ["F"], sections: [{ kind: "other", heading: "Notes", items: ["N"] }] },
    ]);
    const entries = normaliseEntries(await source.read({}));
    expect(entries).toEqual([
      { id: "2026-01-02:No flag", title: "No flag", date: "2026-01-02", sections: [{ kind: "features", items: ["A"] }] },
      {
        id: "2026-01-01:Own sections",
        title: "Own sections",
        date: "2026-01-01",
        sections: [
          { kind: "fixes", items: ["F"] },
          { kind: "other", heading: "Notes", items: ["N"] },
        ],
      },
    ]);
  });

  it("is read once (ttl Infinity) and needs data", () => {
    expect(fromJson(nuro).ttl).toBe(Infinity);
    expect(fromJson(nuro).name).toBe("json");
    expect(() => fromJson("src/lib/changelog.json" as never)).toThrow(/fromJson/);
  });
});

describe("normaliseEntries", () => {
  it("sorts newest first, de-duplicates by id and keeps 50", () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ id: `e${i}`, title: `Entry ${i}`, date: `2026-03-${String((i % 28) + 1).padStart(2, "0")}` }));
    const entries = normaliseEntries([{ id: "e0", title: "First wins", date: "2026-03-28" }, ...many]);
    expect(entries).toHaveLength(50);
    expect(entries.find((e) => e.id === "e0")?.title).toBe("First wins");
    for (let i = 1; i < entries.length; i++) expect(entries[i - 1]!.date >= entries[i]!.date).toBe(true);
    expect(entries[0]!.date).toBe("2026-03-28");
  });

  it("keeps plain text only: control characters, whitespace, caps, urls", () => {
    const [entry] = normaliseEntries([
      {
        title: ` Title\u0000 with\n\tspace ${"x".repeat(400)}`,
        date: "Fri, 02 Oct 2026 10:00:00 GMT",
        url: "javascript:alert(1)",
        summary: "s".repeat(3000),
        sections: [
          { kind: "features", heading: "ignored for known kinds", items: ["  a  ", "", 7, { no: 1 }, ...Array(200).fill("i")] },
          { kind: "weird", heading: "Odd", items: ["kept as other"] },
          { kind: "fixes", items: [] },
        ],
      },
    ]);
    expect(entry!.title.startsWith("Title with space x")).toBe(true);
    expect(Array.from(entry!.title)).toHaveLength(300);
    expect(entry!.date).toBe("2026-10-02T10:00:00.000Z");
    expect(entry).not.toHaveProperty("url");
    expect(entry!.summary).toHaveLength(2000);
    expect(entry!.sections).toHaveLength(2);
    expect(entry!.sections[0]).toEqual({ kind: "features", items: ["a", "7", ...Array(98).fill("i")] });
    expect(entry!.sections[1]).toEqual({ kind: "other", heading: "Odd", items: ["kept as other"] });
    expect(normaliseEntries([{ title: "T", date: "2026-01-01", url: "https://example.com/a b" }])[0]!.url).toBe("https://example.com/a%20b");
  });

  it("rejects a non-array", () => {
    expect(() => normaliseEntries({ entries: [] })).toThrow(/array/);
  });
});
