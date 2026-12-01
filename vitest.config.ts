import { configDefaults, defineConfig } from "vitest/config";

// Each test starts its own database; give slow or busy machines room.
// test/drivers has its own config (npm run test:drivers) and needs a real Postgres.
export default defineConfig({ test: { testTimeout: 30_000, exclude: [...configDefaults.exclude, "test/drivers/**"] } });
