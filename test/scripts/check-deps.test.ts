import { describe, expect, it } from "vitest";

// @ts-expect-error plain .mjs pipeline script without types
import { checkFiles, checkManifest, isCliFile, reactEntryFiles, specifiers } from "../../scripts/check-deps.mjs";

const base = { name: "pkg", version: "0.1.0", devDependencies: { vitest: "3.2.4" } };

describe("check-deps manifest", () => {
  it("accepts a package with only devDependencies", () => {
    expect(checkManifest(base)).toEqual([]);
  });

  it.each([
    ["dependencies", { dependencies: { lodash: "4" } }],
    ["optionalDependencies", { optionalDependencies: { fsevents: "2" } }],
    ["bundleDependencies", { bundleDependencies: ["x"] }],
    ["bundledDependencies", { bundledDependencies: true }],
  ])("fails on a non-empty %s", (_field, extra) => {
    expect(checkManifest({ ...base, ...extra })).toHaveLength(1);
  });

  it.each(["preinstall", "install", "postinstall", "prepare"])("fails on an install lifecycle script (%s)", (script) => {
    const problems = checkManifest({ ...base, scripts: { build: "tsc", [script]: "node x.js" } });
    expect(problems).toEqual([`scripts.${script} must not exist: it would run on every install`]);
  });

  it("allows scripts that never run on install", () => {
    expect(checkManifest({ ...base, scripts: { build: "tsc", test: "vitest run", prepublishOnly: "npm test" } })).toEqual([]);
  });

  it("allows react only as an optional peer", () => {
    expect(checkManifest({ ...base, peerDependencies: { react: ">=19" }, peerDependenciesMeta: { react: { optional: true } } })).toEqual([]);
    expect(checkManifest({ ...base, peerDependencies: { react: ">=19" } })).toHaveLength(1);
    expect(checkManifest({ ...base, peerDependencies: { vue: "3" }, peerDependenciesMeta: { vue: { optional: true } } })).toHaveLength(1);
  });
});

describe("check-deps built files", () => {
  it("finds static, re-export, side-effect and dynamic specifiers", () => {
    const code = [
      `import { a,\n  b } from "./a.js";`,
      `import "./side.js";`,
      `export * from "../b.js";`,
      `export { c } from "left-pad";`,
      `const m = await import("node:fs");`,
    ].join("\n");
    expect(specifiers(code).sort()).toEqual(["../b.js", "./a.js", "./side.js", "left-pad", "node:fs"]);
  });

  it("ignores import-like text in strings and comments (the files init writes)", () => {
    const code = [
      `import { x } from "./x.js";`,
      "const file = `import pg from \"pg\";\nconst { board } = await import(\"./lib/feedback-board\");`;",
      `// import { auth } from "@/auth"`,
      `const mod = await import(url);`,
    ].join("\n");
    expect(specifiers(code)).toEqual(["./x.js"]);
  });

  it("allows relative imports and react in the React entry only", () => {
    const pkg = { exports: { "./react": { types: "./dist/react.d.ts", import: "./dist/react.js" } } };
    const react = reactEntryFiles(pkg);
    expect(react).toEqual(["dist/react.js"]);
    expect(checkFiles({ "dist/react.js": `import { useState } from "react";\nimport "./client.js";` }, react)).toEqual([]);
    expect(checkFiles({ "dist/element.js": `import { useState } from "react";` }, react)).toEqual(['dist/element.js imports "react"']);
    expect(checkFiles({ "dist/index.js": `import fs from "node:fs";` }, react)).toEqual(['dist/index.js imports "node:fs"']);
  });

  it("allows node: built-ins in the CLI only, never packages", () => {
    const pkg = { bin: { "feedback-board": "./dist/cli.js" } };
    const isCli = (file: string) => isCliFile(pkg, file);
    expect(isCli("dist/cli.js")).toBe(true);
    expect(isCli("dist/cli/main.js")).toBe(true);
    expect(isCli("dist/client.js")).toBe(false);
    const files = {
      "dist/cli.js": `import "./cli/main.js";`,
      "dist/cli/main.js": `import { parseArgs } from "node:util";`,
      "dist/cli/init.js": `import pc from "picocolors";`,
      "dist/keys.js": `import { createHash } from "node:crypto";`,
    };
    expect(checkFiles(files, [], isCli)).toEqual(['dist/cli/init.js imports "picocolors"', 'dist/keys.js imports "node:crypto"']);
  });
});
