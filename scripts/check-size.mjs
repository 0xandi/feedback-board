#!/usr/bin/env node
// Size budget of the browser entry points (min+gzip, everything bundled).
// /client must stay under 5 KB with English built in (Client store PRD, D-5);
// /element under 16 KB including the store and its English texts (Web component PRD),
// counting only what every viewer downloads: the operator tools that /element loads
// with import() for operators are a separate chunk with their own 2 KB budget;
// the English locale module under 3 KB (other languages are examples, not shipped).
// /client loads the card context builder with import() on the first card or preview
// (Bug context PRD): its own 1 KB budget.
// Usage: node scripts/check-size.mjs [dir]   (needs a build; reads <dir>/dist/, default .)
// Exits 1 and prints the measured size and the budget of every file over budget.
import { build } from "esbuild";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

export const BUDGETS = {
  "dist/client.js": 5 * 1024,
  "dist/element.js": 16 * 1024,
  "dist/element-operator.js": 2 * 1024,
  "dist/card-context.js": 1024,
  "dist/locales/en.js": 3 * 1024,
};

/**
 * Bundles and minifies `entry` as a host bundler would, with code splitting:
 * modules behind a dynamic import() become separate chunks. Returns the gzip size
 * and the source files of what loading `entry` downloads (its chunk and the chunks
 * it imports statically), and the same for each lazily loaded chunk on top of that.
 */
export async function measure(entry) {
  // esbuild reports entry points by their real path, so compare real paths
  // (on macOS the temp dir is under /var, a symlink to /private/var).
  const real = realpathSync(entry);
  const result = await build({
    entryPoints: [real],
    bundle: true,
    splitting: true,
    outdir: "out",
    minify: true,
    format: "esm",
    target: "es2022",
    write: false,
    metafile: true,
    logLevel: "silent",
  });
  const { outputs } = result.metafile;
  const gzips = new Map(result.outputFiles.map((f) => [f.path, gzipSync(f.contents, { level: 9 }).length]));
  /** The chunk `key` and every chunk it imports statically, minus `skip`. */
  const closure = (key, skip = new Set(), seen = new Set()) => {
    if (seen.has(key) || skip.has(key)) return seen;
    seen.add(key);
    for (const i of outputs[key].imports) if (i.kind === "import-statement") closure(i.path, skip, seen);
    return seen;
  };
  const sum = (keys) => ({
    gzip: [...keys].reduce((n, k) => n + gzips.get(resolve(k)), 0),
    inputs: [...new Set([...keys].flatMap((k) => Object.keys(outputs[k].inputs)))],
  });
  const main = Object.keys(outputs).find((k) => outputs[k].entryPoint && resolve(outputs[k].entryPoint) === real);
  const loaded = closure(main);
  const lazy = [...loaded]
    .flatMap((k) => outputs[k].imports.filter((i) => i.kind === "dynamic-import").map((i) => i.path))
    .map((k) => sum(closure(k, loaded)));
  return { ...sum(loaded), lazy };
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
