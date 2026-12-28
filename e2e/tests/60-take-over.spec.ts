import { eventsOf, runById, waitForEvent, waitForRun } from "../src/db";
import { env } from "../src/env";
import { approvedPlan, changedPaths, handOffAndStart, PLAN_MINUTES, pullRequestsOfRun } from "../src/flows";
import { expectRunStatus, handBack, openRun, runInTerminal, takeOver } from "../src/gustwork";
import { expect, test } from "../src/scenario";

test("Take over the sandbox and hand back", async ({ page, reviewerPage, scenario }) => {
  const { sessionId } = await approvedPlan(
    page,
    reviewerPage,
    scenario,
    "Add `clamp(value, min, max)` in a new file src/math.ts with tests in src/math.test.ts, including min > max throwing a RangeError.",
  );
  const run = await handOffAndStart(page, scenario, sessionId, { execution: "single" });

  await scenario.step("Take over: the agent pauses and the person gets the sandbox", async () => {
    await openRun(page, run.id);
    await takeOver(page);
    await expect.poll(async () => (await runById(run.id))?.status, { timeout: 90_000 }).toBe("taken_over");
    await expectRunStatus(page, "taken_over");
    expect((await eventsOf(run.id)).some((e) => e.event.type === "takeover.started")).toBe(true);
  });

  await scenario.step("Work in the sandbox from the browser terminal", async () => {
    await openRun(page, run.id, "terminal");
    // The marker is computed by the shell, so the typed command can't satisfy it.
    await runInTerminal(page, 'echo "Written by a person during a take-over." > TAKEOVER.md && echo "wrote-$((40 + 2))-$(wc -l < TAKEOVER.md | tr -d " ")"', "wrote-42-1");
  });

  await scenario.step("Hand back with a note; the agent continues with the person's change", async () => {
    await handBack(page, "I added TAKEOVER.md at the repository root. Keep it as it is and finish the plan.");
    const ended = await waitForEvent("The take-over ending", run.id, (e) => e.type === "takeover.ended", 3);
    expect(String(ended.event.note)).toContain("TAKEOVER.md");
    await waitForRun("The run after hand-back", () => runById(run.id), ["succeeded"], env.scenarioMinutes - PLAN_MINUTES - 12);
  });

  await scenario.step("The pull request holds the person's file and the agent's work", async () => {
    const [pr] = await pullRequestsOfRun(run.id);
    expect(await changedPaths(pr!.number)).toEqual(expect.arrayContaining(["TAKEOVER.md", "src/math.ts", "src/math.test.ts"]));
  });
});
