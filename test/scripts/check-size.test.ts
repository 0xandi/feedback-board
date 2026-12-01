/**
 * The size check as CI runs it: `node scripts/check-size.mjs <dir>` exits 1 and
 * prints the measured size and the budget when an import makes /element too big;
 * code behind a dynamic import() does not count against /element.
 * The fixture's dist/ re-exports src/, so it measures what the real build ships.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// @ts-expect-error plain .mjs pipeline script without types
import { BUDGETS } from "../../scripts/check-size.mjs";

const src = (file: string) => JSON.stringify(resolve("src", file));
let dir: string;

/** A dist/ for every budgeted file, each re-exporting its source; `extra` is appended to dist/element.js. */
function fixture(extra = "") {
  dir = mkdtempSync(join(tmpdir(), "fb-size-"));
  mkdirSync(join(dir, "dist/locales"), { recursive: true });
  for (const file of Object.keys(BUDGETS) as string[]) {
    const source = file.replace(/^dist\//, "").replace(/\.js$/, ".ts");
    writeFileSync(join(dir, file), `export * from ${src(source)};\n${file === "dist/element.js" ? extra : ""}`);
  }
  return dir;
}

const big = () => `export const big = "${randomBytes(6144).toString("base64")}";\n`;
const run = (d: string) => spawnSync(process.execPath, ["scripts/check-size.mjs", d], { encoding: "utf8" });

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("check-size", () => {
  it("passes the current entries and reports each size with its budget", () => {
    const result = run(fixture());
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/dist\/element\.js \d+ B min\+gzip \(budget 16384 B, \d+ B left\)/);
  });

  it("fails when an import pushes /element over 16 KB, printing measured size and budget", () => {
    // 8 KB of random text: incompressible, so about 6 KB min+gzip on top of the element.
    writeFileSync(join(fixture(`export * from "./big.js";\n`), "dist/big.js"), big());
    const result = run(dir);
    expect(result.status).toBe(1);
    const line = /dist\/element\.js (\d+) B min\+gzip \(budget 16384 B, (\d+) B OVER BUDGET\)/.exec(result.stderr);
    expect(line).not.toBeNull();
    expect(Number(line![1]) - 16384).toBe(Number(line![2]));
    expect(result.stdout).toMatch(/dist\/client\.js \d+ B min\+gzip \(budget 5120 B/);
  });

  it("does not count code behind a dynamic import() against /element", () => {
    writeFileSync(join(fixture(`export const later = () => import("./big.js");\n`), "dist/big.js"), big());
    const result = run(dir);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });
});
