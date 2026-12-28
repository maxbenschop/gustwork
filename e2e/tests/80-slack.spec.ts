import { sessionsTitled } from "../src/db";
import { env, WORKSPACE_NAME } from "../src/env";
import { PLAN_MINUTES } from "../src/flows";
import { awaitRun, expectPlanVersion } from "../src/gustwork";
import { expect, test } from "../src/scenario";
import { BOT, deliverSlackEvent, gustworkMessages, postAsPerson, SLACK_USER } from "../src/slack-mock";

// Slack itself is the mock (src/slack-mock.ts): Gustwork's real Slack code runs against it, the
// model and the repository are real.
test("Started from Slack (mocked)", async ({ page, scenario }) => {
  const request = "Add a shout helper to src/text.ts that upper-cases text and appends an exclamation mark, with tests";

  const mention = await scenario.step("A person mentions Gustwork in the mapped channel", async () => {
    const message = await postAsPerson(`<@${BOT.userId}> ${request}`);
    const status = await deliverSlackEvent({ type: "app_mention", user: SLACK_USER.id, text: message.text, ts: message.ts, channel: env.slack.channel, event_ts: message.ts });
    expect(status).toBe(200);
    return message;
  });

  const session = await scenario.step("Gustwork replies in the thread and starts a plan session", async () => {
    await expect.poll(async () => (await gustworkMessages(mention.ts))[0]?.history[0], { message: "Gustwork's first message in the thread", timeout: 60_000 }).toContain(`Starting a session in ${WORKSPACE_NAME}`);
    let found: Awaited<ReturnType<typeof sessionsTitled>>[number] | undefined;
    await expect.poll(async () => (found = (await sessionsTitled("Add a shout helper"))[0]), { message: "a session for the Slack request", timeout: 60_000 }).toBeTruthy();
    scenario.follow(found!.id);
    return found!;
  });

  await scenario.step("The plan run finishes and the thread says the plan is ready", async () => {
    await awaitRun(scenario, "The plan run", session.id, ["plan"], 0, ["succeeded"], PLAN_MINUTES);
    await expect.poll(async () => (await gustworkMessages(mention.ts))[0]?.text, { message: "the status message in the thread", timeout: 120_000 }).toMatch(/^Plan ready/);
  });

  await scenario.step("The plan is in Gustwork, started by the person who asked", async () => {
    await page.goto(`/w/${session.workspaceId}/s/${session.id}`);
    await expectPlanVersion(page, 1);
    await expect(page.locator(".plan-doc")).toContainText(/shout/);
  });
});
