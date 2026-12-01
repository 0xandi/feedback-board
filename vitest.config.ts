import { defineConfig } from "vitest/config";

// Each test starts its own database; give slow or busy machines room.
export default defineConfig({ test: { testTimeout: 30_000 } });
