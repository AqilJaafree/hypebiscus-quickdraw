import { defineConfig } from "vitest/config";

// Each test boots its own in-process Postgres, which takes seconds on a busy machine.
export default defineConfig({ test: { testTimeout: 30_000 } });
