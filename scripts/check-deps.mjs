#!/usr/bin/env node
// Zero runtime dependencies (FB-0001, FB-0004).
// 1. package.json: dependencies, optionalDependencies and bundleDependencies stay
//    empty; a peer dependency must be on PEER_ALLOWLIST and marked optional; no
//    install lifecycle script (INSTALL_SCRIPTS), since it would run on every host.
// 2. dist: every import/export specifier in built .js files is a relative path,
//    except `react` in the files of the React entry (exports["./react"]) and
//    Node built-ins (`node:*`) in the CLI (package.json `bin` and dist/cli/),
//    which runs only in Node; the library itself stays runtime-neutral.
// Usage: node scripts/check-deps.mjs [packageDir]   (default: cwd, needs a build)
import { readFileSync, readdirSync } from "node:fs";
import { buildSync } from "esbuild";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const PEER_ALLOWLIST = ["react"];
/** Scripts npm runs when the published package is installed (prepare: from git). */
export const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall", "prepare"];

/** Problems in package.json fields, as readable strings. */
export function checkManifest(pkg) {
  const problems = [];
  for (const field of ["dependencies", "optionalDependencies"]) {
    const names = Object.keys(pkg[field] ?? {});
    if (names.length) problems.push(`${field} must be empty, has: ${names.join(", ")}`);
  }
  for (const field of ["bundleDependencies", "bundledDependencies"]) {
    const value = pkg[field];
    if (value === true || (Array.isArray(value) && value.length)) problems.push(`${field} must be empty`);
  }
  for (const name of INSTALL_SCRIPTS) {
    if (pkg.scripts?.[name] !== undefined) problems.push(`scripts.${name} must not exist: it would run on every install`);
  }
  const meta = pkg.peerDependenciesMeta ?? {};
  for (const name of Object.keys(pkg.peerDependencies ?? {})) {
    if (!PEER_ALLOWLIST.includes(name)) problems.push(`peer dependency "${name}" is not allowed (allowed: ${PEER_ALLOWLIST.join(", ")})`);
    else if (meta[name]?.optional !== true) problems.push(`peer dependency "${name}" must be optional in peerDependenciesMeta`);
  }
  return problems;
}

/**
 * Module specifiers a built ES module imports or re-exports, from esbuild's
 * parser: code inside strings and comments does not count, so the CLI can
 * hold the source files `init` writes into a host project.
 */
export function specifiers(code) {
  const result = buildSync({
    stdin: { contents: code, loader: "js" },
    bundle: true,
    write: false,
    metafile: true,
    external: ["*"],
    format: "esm",
    platform: "neutral",
    logLevel: "silent",
  });
  return [...new Set(Object.values(result.metafile.inputs).flatMap((input) => input.imports.map((i) => i.original ?? i.path)))];
}

const isRelative = (s) => s.startsWith("./") || s.startsWith("../");

/** Files (relative to the package dir) that belong to the React entry. */
export function reactEntryFiles(pkg) {
  const entry = pkg.exports?.["./react"];
  if (!entry) return [];
  const targets = typeof entry === "string" ? [entry] : Object.values(entry).filter((v) => typeof v === "string");
  return targets.filter((t) => t.endsWith(".js")).map((t) => t.replace(/^\.\//, ""));
}

/** Whether a built file belongs to the CLI: a `bin` target or under dist/cli/. */
export function isCliFile(pkg, file) {
  const bin = typeof pkg.bin === "string" ? [pkg.bin] : Object.values(pkg.bin ?? {});
  return file.startsWith("dist/cli/") || bin.some((target) => target.replace(/^\.\//, "") === file);
}

/** Problems in built files: bare imports outside the allowance. */
export function checkFiles(files, reactFiles, isCli = () => false) {
  const problems = [];
  for (const [file, code] of Object.entries(files)) {
    for (const spec of specifiers(code)) {
      if (isRelative(spec)) continue;
      if (spec === "react" && reactFiles.includes(file)) continue;
      if (spec.startsWith("node:") && isCli(file)) continue;
      problems.push(`${file} imports "${spec}"`);
    }
  }
  return problems;
}

function jsFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? jsFiles(join(dir, d.name)) : d.name.endsWith(".js") ? [join(dir, d.name)] : [],
  );
}

function main(dir) {
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const files = {};
  for (const f of jsFiles(join(dir, "dist"))) files[relative(dir, f)] = readFileSync(f, "utf8");
  if (!Object.keys(files).length) {
    console.error("check-deps: no .js files in dist/ (run npm run build first)");
    process.exit(1);
  }
  const problems = [...checkManifest(pkg), ...checkFiles(files, reactEntryFiles(pkg), (file) => isCliFile(pkg, file))];
  if (problems.length) {
    console.error(`check-deps: ${pkg.name} must have zero runtime dependencies:`);
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  console.log(`check-deps: ok (${Object.keys(files).length} files in dist, no runtime dependencies)`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(resolve(process.argv[2] ?? "."));
}
