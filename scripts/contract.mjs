#!/usr/bin/env node
// Writes the snapshot of the semver'd public contracts to contract/ (checked in).
// Run through `npm run contract`, which builds first.
//
//   contract/api/<entry>.api.md  API Extractor report per key in package.json exports
//   contract/schema.txt          introspected schema after a fresh install (schemaSql on PGlite)
//   contract/routes.txt          "METHOD path" per route          } only when the internal
//   contract/theme.txt           --fb-* tokens and ::part() names  } module dist/contract.js
//   contract/messages.txt        key paths of the English messages } exports them (see below)
//
// dist/contract.js is built from src/contract.ts, an internal module (never in
// package.json exports) that the owning features add to:
//   export const routes: { method: string; path: string }[]      (Server core)
//   export const themeTokens: string[]; export const themeParts: string[]  (Web component)
//   export const messages: Record<string, unknown>               (English messages)
// Each file is written only when its export exists.
import { Extractor, ExtractorConfig, ExtractorLogLevel } from "@microsoft/api-extractor";
import { PGlite } from "@electric-sql/pglite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { introspect } from "./introspect.mjs";

const root = resolve(import.meta.dirname, "..");
const out = join(root, "contract");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const dist = (file) => pathToFileURL(join(root, file)).href;

/** "." -> "index", "./foo/bar" -> "foo-bar" */
export function reportName(subpath) {
  return subpath === "." ? "index" : subpath.slice(2).replaceAll("/", "-");
}

// Release-tag and "(undocumented)" comments change when a doc comment is added,
// which is not a contract change; drop them so the gate sees only the surface.
export function stripDocNoise(report) {
  return report
    .split("\n")
    .filter((line) => !/^\s*\/\/ (@public|@beta|@alpha|@internal)?\s*(\(undocumented\))?\s*$/.test(line))
    .join("\n");
}

function apiReports(tmp) {
  const reportFolder = join(out, "api");
  mkdirSync(reportFolder, { recursive: true });
  for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
    const types = typeof target === "string" ? null : target.types;
    if (!types) throw new Error(`contract: exports["${subpath}"] has no "types"`);
    const config = ExtractorConfig.prepare({
      configObject: {
        projectFolder: root,
        mainEntryPointFilePath: join(root, types),
        compiler: {
          overrideTsconfig: {
            compilerOptions: { target: "ES2022", module: "ES2022", moduleResolution: "Bundler", lib: ["ES2022", "DOM"], strict: true, types: [] },
            include: [join(root, "dist")],
          },
        },
        apiReport: { enabled: true, reportFolder, reportTempFolder: tmp, reportFileName: reportName(subpath) },
        docModel: { enabled: false },
        dtsRollup: { enabled: false },
        tsdocMetadata: { enabled: false },
        newlineKind: "lf",
        messages: {
          extractorMessageReporting: { "ae-missing-release-tag": { logLevel: ExtractorLogLevel.None } },
          tsdocMessageReporting: { default: { logLevel: ExtractorLogLevel.None } },
        },
      },
      configObjectFullPath: join(root, "api-extractor.json"),
      packageJsonFullPath: join(root, "package.json"),
    });
    const result = Extractor.invoke(config, { localBuild: true, showVerboseMessages: false });
    if (result.errorCount > 0) throw new Error(`contract: API Extractor failed for "${subpath}"`);
    const report = join(reportFolder, `${reportName(subpath)}.api.md`);
    writeFileSync(report, stripDocNoise(readFileSync(report, "utf8")));
  }
}

async function schemaText() {
  const { schemaSql } = await import(dist("dist/index.js"));
  const db = new PGlite();
  const sql = (text, params) => db.query(text, params).then((r) => r.rows);
  for (const statement of schemaSql()) await db.exec(statement);
  const text = await introspect(sql, "feedback_board");
  await db.close();
  return text;
}

/** Dotted paths of the leaves (strings or functions) of a nested messages object. */
function keyPaths(tree, prefix = "") {
  return Object.entries(tree).flatMap(([key, value]) =>
    value !== null && typeof value === "object" ? keyPaths(value, `${prefix}${key}.`) : [`${prefix}${key}`],
  );
}

async function internalLists() {
  const file = join(root, "dist/contract.js");
  if (!existsSync(file)) return {};
  const m = await import(dist("dist/contract.js"));
  const files = {};
  if (m.routes) files["routes.txt"] = m.routes.map((r) => `${r.method.toUpperCase()} ${r.path}`);
  if (m.themeTokens || m.themeParts) {
    files["theme.txt"] = [...(m.themeTokens ?? []).map((t) => `token ${t}`), ...(m.themeParts ?? []).map((p) => `part ${p}`)];
  }
  if (m.messages) files["messages.txt"] = keyPaths(m.messages);
  return Object.fromEntries(Object.entries(files).map(([k, v]) => [k, [...new Set(v)].sort().join("\n") + "\n"]));
}

const tmp = mkdtempSync(join(tmpdir(), "fb-contract-"));
try {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  apiReports(tmp);
  writeFileSync(join(out, "schema.txt"), await schemaText());
  for (const [name, text] of Object.entries(await internalLists())) writeFileSync(join(out, name), text);
  console.log(`contract: wrote ${out}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
