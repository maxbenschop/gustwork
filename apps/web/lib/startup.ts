import { announceFirstRun } from "./first-run";
import { startGitHubPolling } from "./github-poll";
import { checkSchemaOrExit } from "./schema-check";

/** The wait before the next attempt: 5 seconds at first, then twice as long every time, up to a minute. */
const FIRST_WAIT_MS = 5_000;
const LONGEST_WAIT_MS = 60_000;

/**
 * What the web app does at its start and needs the database for: refuse one it doesn't fit, say how to set
 * Gustwork up, and poll GitHub. Only the first attempt holds up the start. After a reboot the web app can be
 * up before Postgres is, so it keeps trying (gustwork#427); until then pages report their own errors.
 */
export async function startWithDatabase(): Promise<void> {
  if (await start()) return;
  console.error("Gustwork keeps trying to reach its database.");
  tryAgainIn(FIRST_WAIT_MS);
}

function tryAgainIn(ms: number) {
  const timer = setTimeout(async () => {
    if (!(await start())) tryAgainIn(Math.min(ms * 2, LONGEST_WAIT_MS));
  }, ms);
  timer.unref();
}

/** False when the database can't be reached yet. */
async function start(): Promise<boolean> {
  if (!(await checkSchemaOrExit())) return false;
  await announceFirstRun().catch((e: unknown) => console.error(`Gustwork couldn't check first-run setup: ${e instanceof Error ? e.message : e}`));
  // GitHub can't deliver webhooks to an install on localhost: ask GitHub instead (HALL-148).
  startGitHubPolling();
  return true;
}
