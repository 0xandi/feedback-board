import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

// The driver suite (npm run test:drivers): every documented driver recipe
// against the Postgres in TEST_DATABASE_URL. The recipes read DATABASE_URL.
const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("test:drivers needs TEST_DATABASE_URL (a Postgres the tests may create schemas in)");

export default defineConfig({
  resolve: { alias: { "feedback-board": fileURLToPath(new URL("../../src/index.ts", import.meta.url)) } },
  test: {
    root: fileURLToPath(new URL(".", import.meta.url)),
    include: ["*.test.ts"],
    env: { DATABASE_URL: url },
    testTimeout: 60_000,
  },
});
