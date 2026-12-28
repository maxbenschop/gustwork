import { defineConfig } from "vitest/config";

// Suites migrate a fresh PGlite in beforeAll; with every migration that takes longer than vitest's
// default 10 s hook timeout on a busy CI runner.
export default defineConfig({
  test: { hookTimeout: 60_000 },
});
