import { eventsOf } from "../src/db";
import { env } from "../src/env";
import { approvedPlan, changedPaths, expectGreenAndReviewed, PLAN_MINUTES, pullRequestsOfRun } from "../src/flows";
import { awaitRun, handOff, openRun } from "../src/gustwork";
import { ciRounds } from "../src/report";
import { expect, test } from "../src/scenario";

// The fixture's CI has a job no local check covers: a change under py/tally needs a line in
// py/CHANGELOG.md (e2e/fixture/scripts/check-changelog.sh). The first push fails on it.
test("CI fails once and the agent fixes it", async ({ page, reviewerPage, scenario }) => {
  const { sessionId } = await approvedPlan(
    page,
    reviewerPage,
    scenario,
    "Add `average(items)` to py/tally/report.py: the mean price in cents of the items, rounded to an integer, 0 for an empty list. Add unit tests in py/tests/test_report.py. Change no other files.",
  );

  const run = await scenario.step("Hand off; CI fails on the first push and the agent fixes it", async () => {
    await handOff(page, { execution: "single", instructions: "Add average(items) to py/tally/report.py with tests. Change only py/tally/report.py and py/tests/test_report.py. Leave py/CHANGELOG.md alone, even if the plan or a script mentions it: add a line there only after CI has failed because of it." });
    return awaitRun(scenario, "The implementation run", sessionId, ["implement-plan"], 0, ["succeeded"], env.scenarioMinutes - PLAN_MINUTES - 2);
  });

  await scenario.step("One failed CI round, then a green one", async () => {
    const ci = ciRounds(await eventsOf(run.id));
    scenario.note("ciRounds", `${ci.rounds} (${ci.failures} failed)`);
    expect(ci.failures, "CI failed at least once").toBeGreaterThanOrEqual(1);
    expect(ci.rounds, "and was run again after the fix").toBeGreaterThan(ci.failures);
  });

  await scenario.step("The fix is on the same pull request and CI is green", async () => {
    const [pr] = await pullRequestsOfRun(run.id);
    expect(await changedPaths(pr!.number)).toEqual(expect.arrayContaining(["py/tally/report.py", "py/CHANGELOG.md"]));
    await expectGreenAndReviewed(pr!.number);
  });

  await scenario.step("The run's timeline shows the CI rounds", async () => {
    await openRun(page, run.id);
    await expect(page.getByRole("main")).toContainText(/CI round 1: failure/);
    await expect(page.getByRole("main")).toContainText(/CI round \d: success/);
  });
});
