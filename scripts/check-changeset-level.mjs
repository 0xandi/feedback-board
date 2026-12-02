#!/usr/bin/env node
// Pull request gates tied to changesets.
//
//   node scripts/check-changeset-level.mjs contract  --base origin/main
//     contract/ differs from base -> this PR must add a changeset for the package;
//     a removed or changed contract line needs `minor` in 0.x and `major` from 1.0;
//     only added lines need any level in 0.x and at least `minor` from 1.0.
//
//   node scripts/check-changeset-level.mjs changeset --base origin/main
//     a change that ships (src/, tsconfig.json, package.json outside devDependencies,
//     version and the scripts that never run for consumers; the install lifecycle
//     scripts in SHIPPING_SCRIPTS do count) needs a changeset; a `major` changeset while the version is
//     0.x fails unless the PR has the `allow-major` label (PR_LABELS env, JSON array).
//
// Only changesets added by this PR count. The package name comes from package.json.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const LEVELS = { patch: 1, minor: 2, major: 3 };
export const ALLOW_MAJOR_LABEL = "allow-major";
const IGNORED_PKG_FIELDS = ["devDependencies", "scripts", "version"];
/** Scripts that run on a consumer's machine (install) or shape what is built and shipped. */
export const SHIPPING_SCRIPTS = ["preinstall", "install", "postinstall", "prepare"];
/** Files outside src/ whose change alters the emitted JS or types. */
export const SHIPPING_FILES = ["tsconfig.json"];

/** Frontmatter of a changeset file -> Map(package name -> level). */
export function parseChangeset(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const releases = new Map();
  for (const line of (m?.[1] ?? "").split(/\r?\n/)) {
    const r = /^\s*["']?([^"':]+?)["']?\s*:\s*(patch|minor|major)\s*$/.exec(line);
    if (r) releases.set(r[1], r[2]);
  }
  return releases;
}

const isZero = (version) => version.split(".")[0] === "0";
const LEVELS_FOR_REMOVED = (version) => (isZero(version) ? "minor" : "major");

/** Level the contract diff needs: null (no change), "patch" (any), "minor" or "major". */
export function requiredLevel(diff, version) {
  // File headers are "--- a/..." / "+++ b/..." (or /dev/null); a removed theme
  // token line like "---fb-gap" is content, not a header.
  const lines = diff.split("\n").filter((l) => !/^(\+\+\+|---) (a\/|b\/|\/dev\/null)/.test(l));
  const removed = lines.some((l) => l.startsWith("-"));
  const added = lines.some((l) => l.startsWith("+"));
  if (!removed && !added) return null;
  if (removed) return LEVELS_FOR_REMOVED(version);
  return isZero(version) ? "patch" : "minor";
}

/** Highest level any of the changesets gives the package, or null. */
export function levelFor(changesets, name) {
  let best = null;
  for (const releases of changesets) {
    const level = releases.get(name);
    if (level && (!best || LEVELS[level] > LEVELS[best])) best = level;
  }
  return best;
}

export function checkContract({ diff, version, name, changesets }) {
  const needed = requiredLevel(diff, version);
  if (!needed) return [];
  const given = levelFor(changesets, name);
  if (!given) return [`contract/ changed but this pull request adds no changeset for "${name}" (run npx changeset)`];
  if (LEVELS[given] < LEVELS[needed]) {
    const what = needed === LEVELS_FOR_REMOVED(version) ? "removed or changed" : "added";
    return [`contract/ lines were ${what}: needs a "${needed}" changeset for "${name}" at version ${version}; this pull request has "${given}"`];
  }
  return [];
}

/** True when the change reaches the published package. */
export function shipsChange({ changedFiles, basePkg, headPkg }) {
  if (changedFiles.some((f) => f.startsWith("src/") || SHIPPING_FILES.includes(f))) return true;
  const strip = (pkg) => JSON.stringify(Object.fromEntries(Object.entries(pkg).filter(([k]) => !IGNORED_PKG_FIELDS.includes(k))));
  const shipping = (pkg) => JSON.stringify(SHIPPING_SCRIPTS.map((k) => pkg.scripts?.[k] ?? null));
  return strip(basePkg) !== strip(headPkg) || shipping(basePkg) !== shipping(headPkg);
}

export function checkChangeset({ changedFiles, basePkg, headPkg, changesets, labels }) {
  const problems = [];
  const name = headPkg.name;
  if (shipsChange({ changedFiles, basePkg, headPkg }) && !levelFor(changesets, name)) {
    problems.push(`this pull request changes what ships (src/, tsconfig.json, package.json or an install script) but adds no changeset for "${name}" (run npx changeset)`);
  }
  if (isZero(headPkg.version) && levelFor(changesets, name) === "major" && !labels.includes(ALLOW_MAJOR_LABEL)) {
    problems.push(`"major" changeset while ${name} is ${headPkg.version}: breaking changes are "minor" in 0.x; add the "${ALLOW_MAJOR_LABEL}" label only for the 1.0 pull request`);
  }
  return problems;
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

function main() {
  const [mode] = process.argv.slice(2);
  const baseIdx = process.argv.indexOf("--base");
  const base = baseIdx > 0 ? process.argv[baseIdx + 1] : "origin/main";
  if (mode !== "contract" && mode !== "changeset") {
    console.error("usage: node scripts/check-changeset-level.mjs <contract|changeset> --base <ref>");
    process.exit(2);
  }
  const range = `${base}...HEAD`;
  const headPkg = JSON.parse(readFileSync("package.json", "utf8"));
  const added = git("diff", "--name-only", "--diff-filter=A", range, "--", ".changeset/")
    .split("\n")
    .filter((f) => f.endsWith(".md") && !f.endsWith("README.md"));
  const changesets = added.map((f) => parseChangeset(readFileSync(f, "utf8")));

  let problems;
  if (mode === "contract") {
    const diff = git("diff", "--no-color", "-U0", range, "--", "contract/");
    problems = checkContract({ diff, version: headPkg.version, name: headPkg.name, changesets });
  } else {
    const changedFiles = git("diff", "--name-only", range).split("\n").filter(Boolean);
    const basePkg = JSON.parse(git("show", `${base}:package.json`));
    let labels = [];
    try {
      labels = JSON.parse(process.env.PR_LABELS || "[]");
    } catch {
      labels = [];
    }
    problems = checkChangeset({ changedFiles, basePkg, headPkg, changesets, labels });
  }
  if (problems.length) {
    for (const p of problems) console.error(`check-changeset-level (${mode}): ${p}`);
    process.exit(1);
  }
  console.log(`check-changeset-level (${mode}): ok (${added.length} changeset(s) added)`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
