/**
 * What `feedback-board/client`, `/element`, `/react` and the locales ship: each
 * stays under its budget and pulls in no server module; `/react` keeps "use client".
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
    expect(own.sort()).toEqual(["client", "locales/en-base", "messages"]);
    for (const m of SERVER_MODULES) expect(own.some((f) => f.startsWith(m))).toBe(false);
  });

  it("bundles /react without server modules (react itself stays external)", async () => {
    const { build } = await import("esbuild");
    const result = await build({ entryPoints: ["src/react.ts"], bundle: true, write: false, metafile: true, external: ["react"], format: "esm", logLevel: "silent" });
    const inputs = Object.keys(result.metafile.inputs).map((f) => f.replace(/^src\//, "").replace(/\.ts$/, ""));
    expect(inputs.sort()).toEqual(["client", "locales/en-base", "messages", "react", "types"]);
  });

  it("bundles /element under 16 KB min+gzip with the store and English, and no server module or operator code", async () => {
    const { gzip, inputs } = await measure("src/element.ts");
    expect(gzip).toBeLessThanOrEqual(BUDGETS["dist/element.js"]);
    expect(BUDGETS["dist/element.js"]).toBe(16 * 1024);
    const own = (inputs as string[]).map((f) => f.replace(/^src\//, "").replace(/\.ts$/, ""));
    expect(own.sort()).toEqual(["client", "element", "locales/en-base", "locales/en-ui", "messages"]);
  });

  it("splits the operator tools into one lazy chunk of their own under 2 KB", async () => {
    const { lazy } = await measure("src/element.ts");
    expect(lazy).toHaveLength(1);
    expect(lazy[0].inputs).toEqual(["src/element-operator.ts"]);
    const { gzip, inputs } = await measure("src/element-operator.ts");
    expect(inputs).toEqual(["src/element-operator.ts"]);
    expect(gzip).toBeLessThanOrEqual(BUDGETS["dist/element-operator.js"]);
    expect(BUDGETS["dist/element-operator.js"]).toBe(2 * 1024);
    // The built entry loads it only through import(), never with a static import.
    const built = ts.transpileModule(readFileSync("src/element.ts", "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
    expect(built).toContain('import("./element-operator.js")');
    expect(built).not.toMatch(/^import[^(]*element-operator/m);
  });

  it.each(["en", "es", "fr", "pt", "it"])("bundles the %s locale module under 3 KB", async (code) => {
    const { gzip } = await measure(`src/locales/${code}.ts`);
    expect(gzip).toBeLessThanOrEqual(3 * 1024);
  });

  it('keeps the "use client" directive at the top of the built /react file', () => {
    const source = readFileSync("src/react.ts", "utf8");
    const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } });
    expect(outputText.startsWith('"use client";')).toBe(true);
  });
});
