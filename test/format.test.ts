import { describe, expect, it } from "vitest";

import { formatCardForTracker, parseTrackerBody, TEAM_NOTICE, USER_INPUT_NOTICE, VISIBILITY_LINE, type FormattableCard } from "../src/index.js";

const card: FormattableCard = { kind: "feature", title: "Dark mode", body: "Please\n\nwith a toggle", context: null, locale: null };

describe("team cards (FB-0014)", () => {
  it("start with the team notice instead of the user-input notice", () => {
    const { body } = formatCardForTracker({ ...card, shareable: true, byTeam: true }, { maxLength: 5000 });
    expect(body.split("\n")[0]).toBe("> Written by the team on the feedback board.");
    expect(body.startsWith(TEAM_NOTICE)).toBe(true);
    expect(body).not.toContain(USER_INPUT_NOTICE);
    expect(body).toContain(VISIBILITY_LINE.shared);
    expect(formatCardForTracker(card, { maxLength: 5000 }).body.startsWith(USER_INPUT_NOTICE)).toBe(true);
  });
});

describe("parseTrackerBody", () => {
  it.each([
    ["plain, team only", card],
    ["shared", { ...card, shareable: true }],
    ["a context key named Visibility", { ...card, shareable: true, context: { Visibility: "x" } }],
    ["locale and context", { ...card, locale: "de-AT", context: { url: "/a", appVersion: "1.2" } }],
    ["a bug", { ...card, kind: "bug" as const }],
    ["an empty body", { ...card, body: "", locale: "en" }],
    ["a body that has its own rule and key lines", { ...card, body: "Steps\n\n---\nStep: one\n\nDone" }],
    ["a card written by the team", { ...card, shareable: true, byTeam: true }],
  ])("round-trips formatCardForTracker: %s", (_name, c) => {
    expect(parseTrackerBody(formatCardForTracker(c, { maxLength: 5000 }).body)).toBe(c.body.trim());
  });

  it.each([
    [false, VISIBILITY_LINE.teamOnly],
    [true, VISIBILITY_LINE.shared],
  ])("strips the trailer with its Visibility line (shareable %s), and lines added later", (shareable, line) => {
    const { body } = formatCardForTracker({ ...card, shareable }, { maxLength: 5000 });
    expect(body).toContain(`---\nKind: Feature request\n${line}`);
    expect(parseTrackerBody(body)).toBe(card.body);
    expect(parseTrackerBody(body.replace(line, `${line}\nSomething: new`))).toBe(card.body);
  });

  it("strips hidden markers and tolerates CRLF and the team's edits", () => {
    const { body } = formatCardForTracker(card, { maxLength: 5000 });
    const edited = `${body}\n\n<!-- feedback-board:card:abc -->`.replace(/\n/g, "\r\n");
    expect(parseTrackerBody(edited)).toBe(card.body);
    expect(parseTrackerBody("Rewritten by the team")).toBe("Rewritten by the team");
    expect(parseTrackerBody(`${USER_INPUT_NOTICE}\n\nNo trailer left`)).toBe("No trailer left");
    expect(parseTrackerBody("Text\n\n---\nnot a trailer line")).toBe("Text\n\n---\nnot a trailer line");
    expect(parseTrackerBody("Text\n\n---\nStep: one")).toBe("Text\n\n---\nStep: one");
  });
});
