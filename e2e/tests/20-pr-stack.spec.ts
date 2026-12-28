import { eventsOf } from "../src/db";
import { env } from "../src/env";
import { approvedPlan, expectGreenAndReviewed, PLAN_MINUTES, pullRequestsOfRun } from "../src/flows";
import { pullRequestFiles } from "../src/github";
import { awaitRun, handOff } from "../src/gustwork";
import { ciRounds } from "../src/report";
import { expect, test } from "../src/scenario";

test("Plan handed off as a stack of pull requests", async ({ page, reviewerPage, scenario }) => {
  const { sessionId } = await approvedPlan(
    page,
    reviewerPage,
    scenario,
    "Add percent helpers in a new file src/percent.ts, as a stack of exactly two pull requests. " +
      "PR 1: `formatPercent(ratio)` (0.125 becomes \"12.5%\", at most one decimal) with tests in src/percent.test.ts. " +
      "PR 2, on top of PR 1: `parsePercent(text)` (\"12.5%\" becomes 0.125, throws on anything else) with tests in the same test file.",
  );

  const run = await scenario.step("Hand off as a PR stack; the agent implements it PR by PR", async () => {
    await handOff(page, { execution: "stack" });
    return awaitRun(scenario, "The stack run", sessionId, ["implement-stack"], 0, ["succeeded"], env.scenarioMinutes - PLAN_MINUTES - 2);
  });

  const prs = await scenario.step("Two pull requests, the second based on the first", async () => {
    const opened = await pullRequestsOfRun(run.id);
    expect(opened.length, "the stack has two pull requests").toBe(2);
    const [first, second] = opened as [(typeof opened)[number], (typeof opened)[number]];
    expect(second.base.ref, "PR 2 targets PR 1's branch").toBe(first.head.ref);
    expect(first.title).toMatch(/^\[1\/2\]/);
    expect(second.title).toMatch(/^\[2\/2\]/);
    expect((await pullRequestFiles(first.number)).find((f) => f.path === "src/percent.ts")?.patch).toContain("formatPercent");
    // GitHub shows PR 2 against PR 1, so its diff holds only its own change.
    const patch = (await pullRequestFiles(second.number)).find((f) => f.path === "src/percent.ts")?.patch ?? "";
    expect(patch).toContain("parsePercent");
    expect(patch).not.toMatch(/^\+.*function formatPercent/m);
    return opened;
  });

  await scenario.step("CI is green and the AI review is posted on each pull request", async () => {
    for (const pr of prs) await expectGreenAndReviewed(pr.number);
    const events = await eventsOf(run.id);
    expect(ciRounds(events).rounds, "a CI round per pull request").toBeGreaterThanOrEqual(2);
    expect(events.filter((e) => e.event.type === "review.posted").length).toBe(2);
  });

  await scenario.step("The session shows the stack and where each pull request stands", async () => {
    await page.reload();
    for (const pr of prs) await expect(page.getByRole("main")).toContainText(new RegExp(`#${pr.number}(?!\\d)`));
  });
});
