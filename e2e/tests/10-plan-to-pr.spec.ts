import { eventsOf } from "../src/db";
import { env } from "../src/env";
import { changedPaths, expectGreenAndReviewed, expectLocalChecks, PLAN_MINUTES, pullRequestsOfRun } from "../src/flows";
import { markReadyAndMerge, pullRequest, pullRequestFiles } from "../src/github";
import { approvePlan, awaitRun, commentOnPlan, expectPlanVersion, expectRunStatus, handOff, openRun, revisePlan, sendMessage, startSession } from "../src/gustwork";
import { ciRounds } from "../src/report";
import { expect, test } from "../src/scenario";
import { deliverGitHubEvent } from "../src/webhook";

// The whole flow once, every step by hand: this is the scenario the issue's "nothing proves the
// flow works together" is about.
test("Research, plan, comment, revise, approve, hand off, one pull request, human merge", async ({ page, reviewerPage, scenario }) => {
  const sessionId = await scenario.step("Research: ask a question about the repository", async () => {
    const id = await startSession(page, scenario, "Where is text formatted in this repository, and how do I run the tests for one file? Keep it short.", "research");
    const run = await awaitRun(scenario, "The research run", id, ["research"], 0, ["succeeded"], PLAN_MINUTES);
    const answer = (await eventsOf(run.id)).find((e) => e.event.type === "output" && e.event.kind === "message");
    expect(String(answer?.event.content ?? ""), "the agent answered").toMatch(/src\/text\.ts/);
    await expect(page.getByRole("main")).toContainText("src/text.ts");
    return id;
  });
  const path = new URL(page.url()).pathname;

  await scenario.step("Plan: ask for a change in the same session", async () => {
    await sendMessage(page, "Add `slugify(text)` to src/text.ts: lower case, runs of anything that is not a letter or digit become one dash, no dash at either end. Add tests next to the existing ones.", "plan");
    await awaitRun(scenario, "The plan run", sessionId, ["plan"], 0, ["succeeded"], PLAN_MINUTES);
    await expectPlanVersion(page, 1);
  });

  await scenario.step("Comment on a passage of the plan", async () => {
    await commentOnPlan(page, "Also say what slugify returns for an empty string, and add a test for it.");
  });

  await scenario.step("Revise: the agent writes version 2 from the comment", async () => {
    await revisePlan(page);
    await awaitRun(scenario, "The revision run", sessionId, ["plan"], 1, ["succeeded"], PLAN_MINUTES);
    await expectPlanVersion(page, 2);
  });

  await scenario.step("A teammate approves version 2", async () => {
    await approvePlan(reviewerPage, path, 2);
  });

  const run = await scenario.step("Hand off as one pull request; the agent implements in a sandbox", async () => {
    await page.reload();
    await expectPlanVersion(page, 2);
    await handOff(page, { execution: "single" });
    return awaitRun(scenario, "The implementation run", sessionId, ["implement-plan"], 0, ["succeeded"], env.scenarioMinutes - 2 * PLAN_MINUTES);
  });

  await scenario.step("Local checks and the selected tests ran before the push", async () => {
    const local = await expectLocalChecks(run.id);
    scenario.note("localChecks", `${local.checks} checks, tests: ${local.ran} (${local.count})`);
  });

  const pr = await scenario.step("Pushed as a draft pull request with the change and its tests", async () => {
    const [opened] = await pullRequestsOfRun(run.id);
    expect(opened!.head.ref, "the branch is Gustwork's").toMatch(/^gustwork\//);
    const files = await pullRequestFiles(opened!.number);
    expect(files.map((f) => f.path)).toEqual(expect.arrayContaining(["src/text.ts", "src/text.test.ts"]));
    expect(files.find((f) => f.path === "src/text.ts")!.patch).toContain("slugify");
    return opened!;
  });

  await scenario.step("CI loop ends green and the AI review is posted", async () => {
    const events = await eventsOf(run.id);
    const ci = ciRounds(events);
    expect(ci.rounds, "the run waited for CI").toBeGreaterThan(0);
    scenario.note("ciRounds", String(ci.rounds));
    expect(events.some((e) => e.event.type === "review.posted"), "the run posted a review").toBe(true);
    await expectGreenAndReviewed(pr.number);
    await openRun(page, run.id);
    await expectRunStatus(page, "succeeded");
  });

  await scenario.step("A person takes it out of draft and merges it; Gustwork follows the merge", async () => {
    const { sha } = await markReadyAndMerge(pr.number);
    const merged = await pullRequest(pr.number);
    expect(merged.merged, "merged on GitHub").toBe(true);
    expect(await changedPaths(pr.number)).toContain("src/text.ts");
    // GitHub can't reach an install on a CI runner; the suite delivers the event GitHub would.
    const delivery = await deliverGitHubEvent("pull_request", {
      action: "closed",
      repository: { full_name: env.repo },
      pull_request: { number: pr.number, html_url: pr.html_url, merged: true, merge_commit_sha: sha, merged_at: new Date().toISOString() },
    });
    expect(delivery.status, JSON.stringify(delivery.body)).toBeLessThan(300);
    expect(delivery.body.matchedRun, "Gustwork matched the merge to its run").toBe(run.id);
    await openRun(page, run.id);
    await expect(page.getByRole("main")).toContainText(new RegExp(`Pull request #${pr.number}\\s*merged`));
  });
});
