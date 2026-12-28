import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { env, missingSettings, paths } from "./env";
import { resetFixture } from "./github";
import { startSlackMock } from "./slack-mock";
import { down, logs, up } from "./stack";

/**
 * Before any test: check the settings, put the fixture repository back to its known state,
 * start the Slack mock and a fresh Gustwork. The returned function runs after the last test: it
 * saves the full logs for the report and removes the install.
 */
export default async function globalSetup() {
  const missing = missingSettings();
  if (missing.length) throw new Error(`The end-to-end suite needs these settings (docs/e2e.md):\n- ${missing.join("\n- ")}`);

  rmSync(paths.results, { recursive: true, force: true });
  mkdirSync(join(paths.results, "logs"), { recursive: true });
  mkdirSync(paths.stack, { recursive: true });
  const startedAt = new Date().toISOString();
  writeFileSync(join(paths.results, "started.json"), JSON.stringify({ startedAt }));

  const fixture = await resetFixture();
  console.log(`[e2e] ${env.repo} reset to the fixture (${fixture.branch} at ${fixture.sha.slice(0, 8)})`);
  const slack = await startSlackMock();
  try {
    await up();
  } catch (err) {
    saveLogs();
    slack.closeAllConnections();
    slack.close();
    await down();
    throw err;
  }

  return async () => {
    saveLogs();
    slack.closeAllConnections();
    slack.close();
    await down();
  };
}

function saveLogs() {
  for (const service of ["web", "worker"] as const) {
    try {
      writeFileSync(join(paths.results, "logs", `${service}.log`), logs(service));
    } catch {
      // The install never came up: there is nothing to save.
    }
  }
}
