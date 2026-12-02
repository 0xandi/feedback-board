#!/usr/bin/env node
/** The `feedback-board` bin. Everything lives in ./cli/; see `feedback-board --help`. */
import { main } from "./cli/main.js";

const code = await main(process.argv.slice(2), {
  env: process.env,
  fetch: globalThis.fetch,
  stdout: process.stdout,
  stderr: process.stderr,
});
// Exit explicitly: `migrate` loads the host's database client, whose open pool
// would keep the process alive. Wait until the output is flushed first.
process.stdout.write("", () => process.exit(code));
