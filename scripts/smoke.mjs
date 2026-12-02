#!/usr/bin/env node
// Installs a packed tarball into a scratch project and, for every key in the
// tarball's package.json `exports`, (1) imports it in Node and (2) typechecks a
// one-line file importing it with moduleResolution node16 and bundler.
// The package name and subpaths come from the tarball, never from this file.
// Usage: node scripts/smoke.mjs <tarball.tgz>
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

// Entries that do not import in Node yet (none: /element uses a guarded base
// class). Typechecking still runs for these entries, and an entry here that
// starts importing fails the run so the list stays honest.
const NODE_IMPORT_PENDING = new Set([]);

// Entries that import an optional peer. They run last, after the peers (and
// their types) are installed; every other entry is checked without them, so
// "install without React and import /client" stays proven.
const PEER_ENTRIES = { "./react": ["react", "@types/react"] };

const tarball = process.argv[2] && resolve(process.argv[2]);
if (!tarball) {
  console.error("usage: node scripts/smoke.mjs <tarball.tgz>");
  process.exit(2);
}

// The compiler's bin from its package.json; TypeScript 7 no longer exports "./bin/tsc".
const tsPkg = createRequire(import.meta.url).resolve("typescript/package.json");
const tsc = join(dirname(tsPkg), JSON.parse(readFileSync(tsPkg, "utf8")).bin.tsc);
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });

const pkg = JSON.parse(run("tar", ["-xzOf", tarball, "package/package.json"]));
const subpaths = Object.keys(pkg.exports ?? {})
  .filter((k) => !k.includes("*") && k !== "./package.json")
  .sort((a, b) => Number(a in PEER_ENTRIES) - Number(b in PEER_ENTRIES));
const dir = mkdtempSync(join(tmpdir(), "fb-smoke-"));
const failures = [];

try {
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "smoke", private: true, type: "module" }));
  run("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", tarball], dir);

  let peersInstalled = false;
  for (const sub of subpaths) {
    if (sub in PEER_ENTRIES && !peersInstalled) {
      const peers = Object.values(PEER_ENTRIES).flat();
      const range = (name) => pkg.peerDependencies?.[name] ?? pkg.peerDependencies?.[name.replace(/^@types\//, "")] ?? "latest";
      run("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", ...peers.map((p) => `${p}@${range(p)}`)], dir);
      peersInstalled = true;
    }
    const spec = sub === "." ? pkg.name : `${pkg.name}/${sub.slice(2)}`;
    const label = `${spec}`;

    let imported = true;
    let importError = "";
    try {
      run(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(spec)});`], dir);
    } catch (e) {
      imported = false;
      importError = String(e.stderr || e.message).trim().split("\n").slice(0, 6).join("\n");
    }
    if (NODE_IMPORT_PENDING.has(sub)) {
      if (imported) failures.push(`${label}: imports in Node now; remove "${sub}" from NODE_IMPORT_PENDING in scripts/smoke.mjs`);
      else console.log(`skip  ${label}: Node import pending (listed in NODE_IMPORT_PENDING)`);
    } else if (imported) {
      console.log(`ok    ${label}: Node import`);
    } else {
      failures.push(`${label}: Node import failed\n${importError}`);
    }

    for (const resolution of ["node16", "bundler"]) {
      const file = join(dir, "check.ts");
      writeFileSync(file, `import * as entry from ${JSON.stringify(spec)};\nexport const keys: string[] = Object.keys(entry);\n`);
      const tsconfig = {
        compilerOptions: {
          target: "ES2022",
          module: resolution === "node16" ? "Node16" : "ESNext",
          moduleResolution: resolution,
          lib: ["ES2022", "DOM"],
          types: [],
          strict: true,
          noEmit: true,
          skipLibCheck: false,
        },
        files: ["check.ts"],
      };
      writeFileSync(join(dir, "tsconfig.json"), JSON.stringify(tsconfig));
      try {
        run(process.execPath, [tsc, "-p", "tsconfig.json"], dir);
        console.log(`ok    ${label}: types (${resolution})`);
      } catch (e) {
        failures.push(`${label}: types do not resolve (${resolution})\n${String(e.stdout || e.message).trim()}`);
      }
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`\nsmoke: ${failures.length} failure(s) for ${pkg.name}@${pkg.version}:`);
  for (const f of failures) console.error(`- ${f}`);
  process.exit(1);
}
console.log(`\nsmoke: ok, ${subpaths.length} entries of ${pkg.name}@${pkg.version}`);
