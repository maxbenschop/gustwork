import { eventsOf, runById } from "../src/db";
import { env } from "../src/env";
import { approvedPlan, handOffAndStart } from "../src/flows";
import { cancelRun, expectRunStatus, openRun } from "../src/gustwork";
import { expect, test } from "../src/scenario";
import { sandboxContainers } from "../src/stack";

test("Cancel a run while the agent is working", async ({ page, reviewerPage, scenario }) => {
  const { sessionId } = await approvedPlan(
    page,
    reviewerPage,
    scenario,
    "Add `formatDuration(ms)` in a new file src/duration.ts (\"1h 02m\", \"3m 05s\", \"12s\") with thorough tests in src/duration.test.ts, including every boundary between units.",
  );
  const run = await handOffAndStart(page, scenario, sessionId, { execution: "single" });

  await scenario.step("Cancel from the run page", async () => {
    await openRun(page, run.id);
    await expectRunStatus(page, "running");
    await cancelRun(page);
    await expectRunStatus(page, "cancelled");
  });

  await scenario.step("The run is cancelled, its sandbox is gone and nothing was pushed", async () => {
    await expect.poll(async () => (await runById(run.id))?.status, { timeout: 60_000 }).toBe("cancelled");
    // Only a compose install's sandboxes are on this machine's Docker.
    if (env.stack === "compose") await expect.poll(() => sandboxContainers(run.id), { message: "the sandbox container is removed", timeout: 90_000 }).toEqual([]);
    const after = await runById(run.id);
    expect(after?.prUrl, "no pull request").toBeNull();
    expect((await eventsOf(run.id)).some((e) => e.event.type === "pr.opened")).toBe(false);
  });

  await scenario.step("The session says so, and the plan can be handed off again", async () => {
    await page.getByRole("link", { name: "Open session" }).click();
    await page.waitForURL(/\/s\/[0-9a-f-]+/);
    await expect(page.getByRole("main")).toContainText(/cancelled the .+ run/);
    await expect(page.getByRole("region", { name: "Plan" }).getByRole("button", { name: "Hand off to agent" })).toBeEnabled();
  });
});
