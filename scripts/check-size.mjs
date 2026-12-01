#!/usr/bin/env node
// Size budget of the browser entry points (min+gzip, everything bundled).
// /client must stay under 5 KB with English built in (Client store PRD, D-5);
// /element under 16 KB including the store and its English texts (Web component PRD);
// each locale module under 3 KB.
// Usage: node scripts/check-size.mjs [dir]   (needs a build; reads <dir>/dist/, default .)
// Exits 1 and prints the measured size and the budget of every file over budget.
import { build } from "esbuild";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

export const BUDGETS = {
  "dist/client.js": 5 * 1024,
  "dist/element.js": 16 * 1024,
  ...Object.fromEntries(["en", "es", "fr", "pt", "it"].map((code) => [`dist/locales/${code}.js`, 3 * 1024])),
};

/** Bundles and minifies `entry`; returns its gzip size and the files it pulled in. */
export async function measure(entry) {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    minify: true,
    format: "esm",
    target: "es2022",
    write: false,
    metafile: true,
    logLevel: "silent",
  });
  return { gzip: gzipSync(result.outputFiles[0].contents, { level: 9 }).length, inputs: Object.keys(result.metafile.inputs) };
}

/** Measures every budgeted file under `dir`; returns one report line per file and whether all fit. */
export async function checkSizes(dir, budgets = BUDGETS) {
  const lines = [];
  let ok = true;
  for (const [file, budget] of Object.entries(budgets)) {
    const { gzip } = await measure(join(dir, file));
    const fits = gzip <= budget;
    ok &&= fits;
    lines.push({ ok: fits, text: `check-size: ${file} ${gzip} B min+gzip (budget ${budget} B, ${fits ? `${budget - gzip} B left` : `${gzip - budget} B OVER BUDGET`})` });
  }
  return { ok, lines };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { ok, lines } = await checkSizes(resolve(process.argv[2] ?? "."));
  for (const line of lines) console[line.ok ? "log" : "error"](line.text);
  if (!ok) process.exit(1);
}
