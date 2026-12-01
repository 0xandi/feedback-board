// @vitest-environment happy-dom
/**
 * The operator tools of `<feedback-board>` load with `import()` only for an
 * operator; a failed load is a `board-error` and `reload()` tries again.
 * Own file: the loaded module is cached per page, so the order here matters.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { createBoardClient } from "../src/client.js";
import "../src/element.js";
import { alice, board, bob, op, published } from "./helpers.js";

const tools = vi.hoisted(() => ({ loads: 0, fail: false }));
vi.mock("../src/element-operator.js", async (original) => {
  tools.loads++;
  if (tools.fail) throw new Error("offline");
  return original();
});

type TestBoard = Awaited<ReturnType<typeof board>>;

function mountFor(b: TestBoard, user: { id: string }) {
  const el = document.createElement("feedback-board");
  el.client = createBoardClient({
    baseUrl: "/api/feedback",
    fetch: (async (url: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      headers.set("x-user", user.id);
      return b.handler(new Request(new URL(url, "http://test"), { ...init, headers }));
    }) as typeof fetch,
  });
  document.body.append(el);
  return el;
}

const article = (el: HTMLElement, title: string) =>
  Array.from(el.shadowRoot!.querySelectorAll("article")).find((a) => a.querySelector("h4")?.textContent === title) ?? null;
const hasHide = (el: HTMLElement, title: string) => Array.from(article(el, title)?.querySelectorAll("button") ?? []).some((b) => b.textContent === "Hide");

afterEach(() => document.body.replaceChildren());

describe("operator tools load lazily", () => {
  it("are never loaded for a user who is not an operator", async () => {
    const b = await board();
    await published(b, alice, "Plain");
    const el = mountFor(b, bob);
    await vi.waitFor(() => expect(article(el, "Plain")).not.toBeNull());
    (Array.from(article(el, "Plain")!.querySelectorAll("button")).find((x) => x.textContent === "Details") as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 50));
    expect(tools.loads).toBe(0);
    expect(hasHide(el, "Plain")).toBe(false);
  });

  it("report a failed load as board-error and load again on reload()", async () => {
    const b = await board();
    await published(b, alice, "Spam");
    tools.fail = true;
    const el = mountFor(b, op);
    const errors: { action: string; code: string; message: string }[] = [];
    el.addEventListener("board-error", (e) => errors.push({ action: e.detail.action, code: e.detail.error.code, message: e.detail.error.message }));
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0]).toEqual({ action: "operator", code: "network", message: "Could not reach the server. Check your connection and try again." });
    expect(el.shadowRoot!.querySelector("[role=alert]")!.textContent).toBe(errors[0]!.message);
    expect(article(el, "Spam")).not.toBeNull();
    expect(hasHide(el, "Spam")).toBe(false);

    tools.fail = false;
    el.reload();
    await vi.waitFor(() => expect(hasHide(el, "Spam")).toBe(true));
    expect(tools.loads).toBe(2);
    expect(errors).toHaveLength(1);
  });
});
