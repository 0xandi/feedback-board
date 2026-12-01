/**
 * `feedback-board/element` imports where `HTMLElement` and `customElements`
 * do not exist (Node, server rendering) without throwing or registering.
 */
import { describe, expect, it } from "vitest";

describe("/element in Node", () => {
  it("imports without a DOM", async () => {
    expect(typeof (globalThis as { HTMLElement?: unknown }).HTMLElement).toBe("undefined");
    const mod = await import("../src/element.js");
    expect(typeof mod.FeedbackBoardElement).toBe("function");
    expect(typeof (globalThis as { customElements?: unknown }).customElements).toBe("undefined");
  });
});
