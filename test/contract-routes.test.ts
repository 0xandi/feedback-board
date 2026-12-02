import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

// Same rendering as scripts/contract.mjs (internalLists).
const render = (list: { method: string; path: string }[]) =>
  [...new Set(list.map((r) => `${r.method.toUpperCase()} ${r.path}`))].sort().join("\n") + "\n";

const snapshot = () => readFileSync(new URL("../contract/routes.txt", import.meta.url), "utf8");

describe("contract/routes.txt", () => {
  afterEach(() => {
    vi.doUnmock("../src/handler.js");
    vi.resetModules();
  });

  it("is exactly what routes() serves plus POST /sync", async () => {
    const { routes } = await import("../src/contract.js");
    expect(render(routes)).toBe(snapshot());
    expect(snapshot()).toContain("POST /sync\n");
  });

  it("changes when a route is removed from routes()", async () => {
    vi.resetModules();
    vi.doMock("../src/handler.js", async (importOriginal) => {
      const real = await importOriginal<typeof import("../src/handler.js")>();
      return {
        ...real,
        routes: (...args: Parameters<typeof real.routes>) => real.routes(...args).filter((r) => r.path.join("/") !== "similar"),
      };
    });
    const { routes } = await import("../src/contract.js");
    const rendered = render(routes);
    expect(rendered).not.toBe(snapshot());
    expect(rendered).not.toContain("GET /similar");
    expect(snapshot()).toContain("GET /similar\n");
  });
});
