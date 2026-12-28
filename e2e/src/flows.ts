import type { Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { eventsOf, waitForEvent, type RunEvent, type RunRow } from "./db";
import { env } from "./env";
import { checkRuns, prNumberOf, pullRequest, pullRequestFiles, reviews } from "./github";
import { approvePlan, awaitRun, expectPlanVersion, handOff, IMPLEMENT, startSession, type HandOff } from "./gustwork";
import type { Scenario } from "./scenario";

/**
 * The stretches several scenarios share. The golden path (10) walks every step by hand; the
 * others need an approved plan or an implementing agent only as their starting point.
 */

export const PLAN_MINUTES = 15;

export interface Planned {
  sessionId: string;
  /** The session's page, for the second browser. */
  path: string;
}

/** A plan written by the agent and approved by the teammate: ready to hand off. */
export async function approvedPlan(page: Page, reviewerPage: Page, scenario: Scenario, request: string): Promise<Planned> {
  const planned = await scenario.step("Plan the change", async () => {
    const sessionId = await startSession(page, scenario, request, "plan");
    await awaitRun(scenario, "The plan run", sessionId, ["plan"], 0, ["succeeded"], PLAN_MINUTES);
    await expectPlanVersion(page, 1);
    return { sessionId, path: new URL(page.url()).pathname };
  });
  await scenario.step("A teammate approves the plan", async () => {
    await approvePlan(reviewerPage, planned.path, 1);
    await page.reload();
    await expectPlanVersion(page, 1);
  });
  return planned;
}

/** Hands the approved plan off and waits until the agent is working in its sandbox. Returns that run. */
export async function handOffAndStart(page: Page, scenario: Scenario, sessionId: string, opts: HandOff): Promise<RunRow> {
  return scenario.step("Hand off; the agent starts working in a sandbox", async () => {
    await handOff(page, opts);
    const run = await awaitRun(scenario, "The implementation run", sessionId, IMPLEMENT, 0, ["running"], 10);
    await waitForEvent("The agent's first tool call", run.id, (e) => e.type === "tool.call" || (e.type === "agent.activity" && (e.activity as { kind?: string } | undefined)?.kind === "tool"), 15);
    return run;
  });
}

const has = (events: RunEvent[], type: string) => events.filter((e) => e.event.type === type);

/** Local checks ran and passed, and the tests the change touches ran, before anything was pushed. */
export async function expectLocalChecks(runId: string) {
  const events = await eventsOf(runId);
  const checks = has(events, "check.finished").filter((e) => e.event.phase === "check");
  expect(checks.length, "local checks ran in the sandbox").toBeGreaterThan(0);
  const tests = has(events, "tests.finished");
  expect(tests.length, "tests ran in the sandbox").toBeGreaterThan(0);
  const last = tests.at(-1)!.event;
  expect(last.ran, "tests were selected for the change (or the full suite ran)").not.toBe("none");
  expect(last.ok, "the last local test run passed").toBe(true);
  const pushed = events.findIndex((e) => e.event.type === "pr.opened");
  expect(events.findIndex((e) => e.event.type === "tests.finished"), "tests ran before the push").toBeLessThan(pushed);
  return { checks: checks.length, ran: String(last.ran), count: Number(last.count ?? 0) };
}

/** The run's pull requests as GitHub has them, oldest first. */
export async function pullRequestsOfRun(runId: string) {
  const urls = [...new Set(has(await eventsOf(runId), "pr.opened").map((e) => String(e.event.url)))];
  expect(urls.length, "the run opened a pull request").toBeGreaterThan(0);
  // On a GitHub Enterprise Server too: a link to github.com here would be a host Gustwork made up.
  const prefix = `${env.githubWeb}/${env.repo}/pull/`.toLowerCase();
  expect(urls.filter((url) => !url.toLowerCase().startsWith(prefix)), `pull request links start with ${env.githubWeb}/${env.repo}`).toEqual([]);
  return Promise.all(urls.map((url) => pullRequest(prNumberOf(url))));
}

/** CI is green on the pull request's head, and Gustwork's review is on it. */
export async function expectGreenAndReviewed(number: number) {
  const pr = await pullRequest(number);
  expect(pr.html_url).toContain(`/${env.repo}/pull/`);
  const checks = await checkRuns(pr.head.sha);
  expect(checks.length, `CI ran on #${number}`).toBeGreaterThan(0);
  expect(checks.filter((c) => c.conclusion !== "success" && c.conclusion !== "skipped" && c.conclusion !== "neutral").map((c) => `${c.name}: ${c.conclusion ?? c.status}`), `CI is green on #${number}`).toEqual([]);
  const review = (await reviews(number)).find((r) => r.body.includes("<!-- gustwork:review -->"));
  expect(review, `Gustwork's review is on #${number}`).toBeTruthy();
  return pr;
}

export const changedPaths = async (number: number) => (await pullRequestFiles(number)).map((f) => f.path);
