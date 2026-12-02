#!/usr/bin/env node
/** The `feedback-board` bin. Everything lives in ./cli/; see `feedback-board --help`. */
import { main } from "./cli/main.js";

process.exitCode = await main(process.argv.slice(2), {
  env: process.env,
  fetch: globalThis.fetch,
  stdout: process.stdout,
  stderr: process.stderr,
});
