/**
 * What `feedback-board/client` and `/react` ship: the client bundle stays under
 * its budget and pulls in no server module; `/react` keeps "use client".
 */
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// @ts-expect-error plain .mjs pipeline script without types
import { BUDGETS, measure } from "../scripts/check-size.mjs";

const SERVER_MODULES = ["index", "board", "handler", "storage", "migrations", "sync", "config", "updates", "changelog", "feed", "search", "format", "trackers/"];

describe("bundle", () => {
  it("bundles /client under 5 KB min+gzip with English and no server module", async () => {
    const { gzip, inputs } = await measure("src/client.ts");
    expect(gzip).toBeLessThanOrEqual(BUDGETS["dist/client.js"]);
    expect(BUDGETS["dist/client.js"]).toBe(5 * 1024);
    const own = (inputs as string[]).map((f) => f.replace(/^src\//, "").replace(/\.ts$/, ""));
    expect(own.sort()).toEqual(["client", "locales/en", "messages"]);
    for (const m of SERVER_MODULES) expect(own.some((f) => f.startsWith(m))).toBe(false);
  });

  it("bundles /react without server modules (react itself stays external)", async () => {
    const { build } = await import("esbuild");
    const result = await build({ entryPoints: ["src/react.ts"], bundle: true, write: false, metafile: true, external: ["react"], format: "esm", logLevel: "silent" });
    const inputs = Object.keys(result.metafile.inputs).map((f) => f.replace(/^src\//, "").replace(/\.ts$/, ""));
    expect(inputs.sort()).toEqual(["client", "locales/en", "messages", "react", "types"]);
  });

  it('keeps the "use client" directive at the top of the built /react file', () => {
    const source = readFileSync("src/react.ts", "utf8");
    const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } });
    expect(outputText.startsWith('"use client";')).toBe(true);
  });
});
