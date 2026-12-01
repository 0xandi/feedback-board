import { defineConfig, devices } from "@playwright/test";

// One real-browser smoke for <feedback-board> (Web component PRD): light and
// dark hosts, ::part and token styling, keyboard, axe. Chromium only in CI.
export default defineConfig({
  testDir: ".",
  testMatch: "*.pw.ts",
  timeout: 60_000,
  reporter: "list",
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
