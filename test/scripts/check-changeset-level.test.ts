import { describe, expect, it } from "vitest";

import {
  checkChangeset,
  checkContract,
  parseChangeset,
  requiredLevel,
  shipsChange,
  // @ts-expect-error plain .mjs pipeline script without types
} from "../../scripts/check-changeset-level.mjs";

const name = "pkg";
const cs = (level: string) => parseChangeset(`---\n"${name}": ${level}\n---\n\nSummary.\n`);

const added = "diff --git a/contract/routes.txt b/contract/routes.txt\n--- a/contract/routes.txt\n+++ b/contract/routes.txt\n@@ -1,0 +2 @@\n+GET /changelog\n";
const changed = "--- a/contract/routes.txt\n+++ b/contract/routes.txt\n@@ -2 +2 @@\n-POST /cards/:id/vote\n+POST /cards/:id/votes\n";
const removedToken = "--- a/contract/theme.txt\n+++ b/contract/theme.txt\n@@ -1 +0,0 @@\n---fb-gap\n";

describe("parseChangeset", () => {
  it("reads quoted and unquoted package lines", () => {
    expect(parseChangeset(`---\n"a": minor\nb: patch\n---\n\nx`)).toEqual(new Map([["a", "minor"], ["b", "patch"]]));
  });
});

describe("requiredLevel", () => {
  it("is null without a contract diff", () => {
    expect(requiredLevel("", "0.3.0")).toBeNull();
  });
  it("treats removed or changed lines as breaking", () => {
    expect(requiredLevel(changed, "0.3.0")).toBe("minor");
    expect(requiredLevel(changed, "1.2.0")).toBe("major");
    expect(requiredLevel(removedToken, "1.2.0")).toBe("major");
  });
  it("lets added lines pass with any level in 0.x and minor from 1.0", () => {
    expect(requiredLevel(added, "0.3.0")).toBe("patch");
    expect(requiredLevel(added, "1.2.0")).toBe("minor");
  });
});

describe("contract gate", () => {
  it("fails a contract change without a changeset", () => {
    expect(checkContract({ diff: added, version: "0.3.0", name, changesets: [] })).toHaveLength(1);
  });
  it("needs minor for a breaking change in 0.x and major from 1.0", () => {
    expect(checkContract({ diff: changed, version: "0.3.0", name, changesets: [cs("patch")] })).toHaveLength(1);
    expect(checkContract({ diff: changed, version: "0.3.0", name, changesets: [cs("patch"), cs("minor")] })).toEqual([]);
    expect(checkContract({ diff: changed, version: "1.0.0", name, changesets: [cs("minor")] })).toHaveLength(1);
    expect(checkContract({ diff: changed, version: "1.0.0", name, changesets: [cs("major")] })).toEqual([]);
  });
  it("ignores changesets for another package", () => {
    const other = parseChangeset(`---\n"other": major\n---\n`);
    expect(checkContract({ diff: added, version: "0.3.0", name, changesets: [other] })).toHaveLength(1);
  });
});

describe("changeset gate", () => {
  const basePkg = { name, version: "0.3.0", devDependencies: { a: "1" }, engines: { node: ">=22" } };

  it("needs a changeset when src/ changes", () => {
    const input = { changedFiles: ["src/index.ts"], basePkg, headPkg: basePkg, labels: [] };
    expect(checkChangeset({ ...input, changesets: [] })).toHaveLength(1);
    expect(checkChangeset({ ...input, changesets: [cs("patch")] })).toEqual([]);
  });

  it("ignores devDependencies, scripts and version in package.json, not other fields", () => {
    const dev = { ...basePkg, version: "0.4.0", devDependencies: { a: "2" }, scripts: { x: "y" } };
    expect(shipsChange({ changedFiles: ["package.json"], basePkg, headPkg: dev })).toBe(false);
    expect(shipsChange({ changedFiles: ["package.json"], basePkg, headPkg: { ...basePkg, engines: { node: ">=24" } } })).toBe(true);
    expect(shipsChange({ changedFiles: [".github/workflows/ci.yml", "README.md"], basePkg, headPkg: basePkg })).toBe(false);
  });

  it.each(["preinstall", "install", "postinstall", "prepare"])("counts an added or changed %s script as shipping", (script) => {
    const withScript = { ...basePkg, scripts: { [script]: "node setup.js" } };
    const input = { changedFiles: ["package.json"], basePkg, headPkg: withScript, labels: [] };
    expect(shipsChange(input)).toBe(true);
    expect(checkChangeset({ ...input, changesets: [] })).toHaveLength(1);
    expect(checkChangeset({ ...input, changesets: [cs("patch")] })).toEqual([]);
    const changed = { ...basePkg, scripts: { [script]: "node other.js" } };
    expect(shipsChange({ changedFiles: ["package.json"], basePkg: withScript, headPkg: changed })).toBe(true);
    expect(shipsChange({ changedFiles: ["package.json"], basePkg: withScript, headPkg: basePkg })).toBe(true);
  });

  it("counts tsconfig.json as shipping, other root files not", () => {
    expect(shipsChange({ changedFiles: ["tsconfig.json"], basePkg, headPkg: basePkg })).toBe(true);
    expect(checkChangeset({ changedFiles: ["tsconfig.json"], basePkg, headPkg: basePkg, changesets: [], labels: [] })).toHaveLength(1);
    expect(shipsChange({ changedFiles: ["vitest.config.ts", "e2e/tsconfig.json"], basePkg, headPkg: basePkg })).toBe(false);
  });

  it("fails a major changeset in 0.x unless the PR has the allow-major label", () => {
    const input = { changedFiles: ["src/index.ts"], basePkg, headPkg: basePkg, changesets: [cs("major")] };
    expect(checkChangeset({ ...input, labels: [] })).toHaveLength(1);
    expect(checkChangeset({ ...input, labels: ["allow-major"] })).toEqual([]);
    expect(checkChangeset({ ...input, headPkg: { ...basePkg, version: "1.0.0" }, labels: [] })).toEqual([]);
  });
});
