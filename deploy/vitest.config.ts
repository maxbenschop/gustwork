import { defineConfig } from "vitest/config";

// These tests run the real install.sh with a shell several times each. That takes a second or two,
// and longer than vitest's 5 seconds when the machine is busy with the other packages' tests.
export default defineConfig({ test: { testTimeout: 30_000, hookTimeout: 30_000 } });
