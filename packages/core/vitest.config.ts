import { defineConfig } from "vitest/config";

// Many suites here run whole blueprints against real git, which is a process for every command. On a
// busy machine a test then takes longer than vitest's default limit of 5 s (gustwork#437).
export default defineConfig({
  test: { testTimeout: 60_000 },
});
