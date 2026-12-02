/**
 * What `feedback-board/client`, `/element`, `/react` and the locales ship: each
 * stays under its budget and pulls in no server module; `/react` keeps "use client".
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// @ts-expect-error plain .mjs pipeline script without types
import { BUDGETS, measure } from "../scripts/check-size.mjs";

const SERVER_MODULES = ["index", "board", "handler", "storage", "migrations", "sync", "config", "updates", "changelog", "feed", "search", "format", "trackers/"];

// The project's own compiler and tsconfig, emitting into a temp folder: the
// checks below read exactly what `npm run build` ships. (TypeScript 7 has no
// transpileModule in its JS API.)
let emitted = "";
beforeAll(() => {
  emitted = mkdtempSync(join(tmpdir(), "fb-bundle-"));
  execFileSync(join("node_modules", ".bin", "tsc"), ["-p", "tsconfig.json", "--outDir", emitted, "--declaration", "false"], { stdio: "pipe" });
}, 120_000);
afterAll(() => rmSync(emitted, { recursive: true, force: true }));
const built = (file: string) => readFileSync(join(emitted, file), "utf8");

describe("bundle", () => {
  it("bundles /client under 5 KB min+gzip with English and no server module", async () => {
    const { gzip, inputs } = await measure("src/client.ts");
    expect(gzip).toBeLessThanOrEqual(BUDGETS["dist/client.js"]);
    expect(BUDGETS["dist/client.js"]).toBe(5 * 1024);
    const own = (inputs as string[]).map((f) => f.replace(/^src\//, "").replace(/\.ts$/, ""));
    expect(own.sort()).toEqual(["client", "errors-capture", "locales/en-base", "messages"]);
    for (const m of SERVER_MODULES) expect(own.some((f) => f.startsWith(m))).toBe(false);
  });

  it("loads the card context builder as one lazy chunk under 1 KB", async () => {
    const { lazy } = await measure("src/client.ts");
    expect(lazy).toHaveLength(1);
    expect(lazy[0].inputs).toEqual(["src/card-context.ts"]);
    const { gzip } = await measure("src/card-context.ts");
    expect(gzip).toBeLessThanOrEqual(BUDGETS["dist/card-context.js"]);
    expect(BUDGETS["dist/card-context.js"]).toBe(1024);
    const client = built("client.js");
    expect(client).toContain('import("./card-context.js")');
    expect(client).not.toMatch(/^import[^(]*card-context/m);
  });

  it("bundles /react without server modules (react itself stays external)", async () => {
    const { build } = await import("esbuild");
    const result = await build({ entryPoints: ["src/react.ts"], bundle: true, write: false, metafile: true, external: ["react"], format: "esm", logLevel: "silent" });
    const inputs = Object.keys(result.metafile.inputs).map((f) => f.replace(/^src\//, "").replace(/\.ts$/, ""));
    expect(inputs.sort()).toEqual(["card-context", "client", "errors-capture", "locales/en-base", "messages", "react", "types"]);
  });

  it("bundles /element under 16 KB min+gzip with the store and English, and no server module or operator code", async () => {
    const { gzip, inputs } = await measure("src/element.ts");
    expect(gzip).toBeLessThanOrEqual(BUDGETS["dist/element.js"]);
    expect(BUDGETS["dist/element.js"]).toBe(16 * 1024);
    const own = (inputs as string[]).map((f) => f.replace(/^src\//, "").replace(/\.ts$/, ""));
    expect(own.sort()).toEqual(["client", "element", "errors-capture", "locales/en-base", "locales/en-ui", "messages"]);
  });

  it("splits the operator tools into one lazy chunk of their own under 2 KB", async () => {
    const { lazy } = await measure("src/element.ts");
    expect(lazy.map((l: { inputs: string[] }) => l.inputs).sort()).toEqual([["src/card-context.ts"], ["src/element-operator.ts"]]);
    const { gzip, inputs } = await measure("src/element-operator.ts");
    expect(inputs).toEqual(["src/element-operator.ts"]);
    expect(gzip).toBeLessThanOrEqual(BUDGETS["dist/element-operator.js"]);
    expect(BUDGETS["dist/element-operator.js"]).toBe(2 * 1024);
    // The built entry loads it only through import(), never with a static import.
    const element = built("element.js");
    expect(element).toContain('import("./element-operator.js")');
    expect(element).not.toMatch(/^import[^(]*element-operator/m);
  });

  it.each(["en", "es", "fr", "pt", "it"])("bundles the %s locale module under 3 KB", async (code) => {
    const { gzip } = await measure(`src/locales/${code}.ts`);
    expect(gzip).toBeLessThanOrEqual(3 * 1024);
  });

  it('keeps the "use client" directive at the top of the built /react file', () => {
    expect(built("react.js").startsWith('"use client";')).toBe(true);
  });
});
