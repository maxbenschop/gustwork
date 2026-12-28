import { join } from "node:path";
import { defineConfig } from "@playwright/test";
import { env, paths, people } from "./src/env";

/**
 * The end-to-end acceptance suite (docs/e2e.md). `setup` installs nothing itself: global setup
 * starts a fresh Gustwork, and the setup project walks through first-run setup in the browser the
 * way a new customer does. The scenarios then run side by side as the owner it created.
 */
export default defineConfig({
  testDir: "tests",
  outputDir: join(paths.results, "playwright"),
  globalSetup: "./src/global-setup.ts",
  timeout: env.scenarioMinutes * 60_000,
  expect: { timeout: 15_000 },
  // Real agents and real money: a retry would hide a flaky flow and double the bill.
  retries: 0,
  workers: env.workers,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  reporter: [["list"], ["json", { outputFile: join(paths.results, "playwright.json") }]],
  use: {
    baseURL: env.baseUrl,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    actionTimeout: 20_000,
    navigationTimeout: 45_000,
    viewport: { width: 1500, height: 950 },
  },
  projects: [
    // No trace for setup: it types the model API key, and a trace keeps what was typed and the
    // request bodies, in an artifact anyone with access to the repository can download. The
    // screenshot is safe (a password field), and the step's error and the logs are in the report.
    { name: "setup", testMatch: /00-setup\.spec\.ts/, use: { trace: "off" } },
    { name: "scenarios", testIgnore: /00-setup\.spec\.ts/, dependencies: ["setup"], use: { storageState: people.owner.state } },
  ],
});
