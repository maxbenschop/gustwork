import { eventsOf } from "../src/db";
import { env } from "../src/env";
import { approvedPlan, expectGreenAndReviewed, PLAN_MINUTES, pullRequestsOfRun } from "../src/flows";
import { pullRequestFiles } from "../src/github";
import { answerQuestion, awaitRun, handOff } from "../src/gustwork";
import { expect, test } from "../src/scenario";

test("Agent asks a question and continues on the same branch", async ({ page, reviewerPage, scenario }) => {
  const { sessionId } = await approvedPlan(
    page,
    reviewerPage,
    scenario,
    "Export a `DEFAULT_CURRENCY` constant (an ISO 4217 code) from src/money.ts and make it the default for `formatMoney`'s currency argument. " +
      "Which currency it is has not been decided yet: the plan must leave it as an open question for the implementer to ask.",
  );

  const asked = await scenario.step("Hand off; the agent stops and asks which currency", async () => {
    await handOff(page, {
      execution: "single",
      instructions: "Make DEFAULT_CURRENCY the default currency of formatMoney. Nobody has told you which currency it is: ask me before you write any code, and do not guess.",
    });
    const run = await awaitRun(scenario, "The implementation run (until it asks)", sessionId, ["implement-plan"], 0, ["needs_human"], 20);
    const question = (await eventsOf(run.id)).find((e) => e.event.type === "question");
    expect(String(question?.event.text ?? ""), "the agent asked about the currency").toMatch(/currenc/i);
    return run;
  });

  const run = await scenario.step("Answer in the session; the agent continues and finishes", async () => {
    await page.reload();
    await answerQuestion(page, "EUR. Use the euro everywhere.");
    return awaitRun(scenario, "The run after the answer", sessionId, ["implement-plan"], 1, ["succeeded"], env.scenarioMinutes - PLAN_MINUTES - 22);
  });

  await scenario.step("Same branch, one pull request, the answer is in the code", async () => {
    expect(run.branch, "the continuation uses the branch the first run started").toBe(asked.branch);
    const [pr] = await pullRequestsOfRun(run.id);
    expect(pr!.head.ref).toBe(run.branch);
    const patch = (await pullRequestFiles(pr!.number)).find((f) => f.path === "src/money.ts")?.patch ?? "";
    expect(patch).toMatch(/DEFAULT_CURRENCY[^\n]*["'`]EUR["'`]/);
    await expectGreenAndReviewed(pr!.number);
  });
});
