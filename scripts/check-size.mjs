#!/usr/bin/env node
// Size budget of the browser entry points (min+gzip, everything bundled).
// /client must stay under 5 KB with English built in (Client store PRD, D-5);
// /element under 12 KB including the store and its English texts (Web component PRD);
// each locale module under 3 KB.
// Usage: node scripts/check-size.mjs   (needs a build; reads dist/)
import { build } from "esbuild";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

export const BUDGETS = {
  "dist/client.js": 5 * 1024,
  "dist/element.js": 12 * 1024,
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

async function main(dir) {
  let failed = false;
  for (const [file, budget] of Object.entries(BUDGETS)) {
    const { gzip } = await measure(join(dir, file));
    const ok = gzip <= budget;
    failed ||= !ok;
    console[ok ? "log" : "error"](`check-size: ${file} ${gzip} B min+gzip (budget ${budget} B)${ok ? "" : " OVER BUDGET"}`);
  }
  if (failed) process.exit(1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main(resolve(process.argv[2] ?? "."));
}
