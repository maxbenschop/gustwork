import { defineConfig } from "vitest/config";

// `pnpm test` runs the suite's own unit tests only. The scenarios in tests/ are Playwright's
// (`pnpm e2e`): they need a Gustwork install, a model key and the fixture repository.
export default defineConfig({ test: { include: ["unit/**/*.test.ts"] } });
