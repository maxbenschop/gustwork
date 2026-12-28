import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { env, ORG_NAME, people, WORKSPACE_NAME } from "../src/env";
import { passkeyPrompt, signInWithPasskey, useVirtualAuthenticator } from "../src/gustwork";
import { expect, test } from "../src/scenario";
import { setupCode } from "../src/stack";

/**
 * A new customer's first ten minutes: the setup code from the server log, the owner account,
 * GitHub, a model, the first repository and a teammate. Every later scenario signs in as the
 * two people this creates, so nothing after this runs if it fails.
 */
test("Fresh install: setup, GitHub, model, repository, teammate", async ({ page, browser, scenario }) => {
  test.setTimeout(10 * 60_000);

  await scenario.step("First-run setup with the code from the server log", async () => {
    await page.goto("/");
    await expect(page).toHaveURL(/\/setup$/);
    let code: string | undefined;
    await expect.poll(() => (code = setupCode()), { message: "the web server logs a setup code", timeout: 60_000 }).toBeTruthy();
    await page.getByLabel("Setup code").fill(code!);
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByLabel("Your name").fill(people.owner.name);
    await page.getByLabel("Work email").fill(people.owner.email);
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByLabel("Organization name").fill(ORG_NAME);
    await page.getByLabel(/^Gustwork URL/).fill(env.baseUrl);
    await page.getByRole("button", { name: "Finish setup" }).click();
    // The owner may add a passkey now (the teammate below does); skipping lands on Home.
    await passkeyPrompt(page);
  });

  await scenario.step("GitHub is connected", async () => {
    await page.goto("/admin/setup");
    await expect(page.getByRole("heading", { level: 1, name: "Set up Gustwork" })).toBeVisible();
    await expect(page.getByText("GitHub is not connected.")).toHaveCount(0);
    // With the App (what CI uses) the step verifies itself; a personal token, for a local try, doesn't.
    if (process.env.GITHUB_APP_ID) await expect(page.locator("li#github")).toHaveAttribute("data-state", "done");
  });

  await scenario.step("Add the model and test the connection", async () => {
    const step = page.locator("li#model");
    await step.getByRole("radio", { name: env.model.protocol === "anthropic" ? "Anthropic" : "OpenAI-compatible", exact: true }).check();
    await step.locator('input[name="name"]').fill(env.model.provider);
    await step.locator('input[name="baseUrl"]').fill(env.model.baseUrl);
    await step.locator('input[name="apiKey"]').fill(env.model.apiKey);
    await step.locator('input[name="models"]').fill(env.model.name);
    await step.getByRole("button", { name: "Test connection" }).click();
    await expect(step.locator(".test-result")).toHaveAttribute("data-ok", "true", { timeout: 30_000 });
    await step.getByRole("button", { name: "Save provider" }).click();
    await expect(step).toHaveAttribute("data-state", "done", { timeout: 30_000 });
    await expect(step).toContainText("1 provider enabled.");
  });

  await scenario.step("Set the organization's monthly budget", async () => {
    // The amount is suggested from the model when Gustwork knows its price; the suite types its own (gustwork#197).
    const step = page.locator("li#budget");
    await step.getByLabel(/^How much may agents spend a month/).fill("200");
    await step.getByRole("button", { name: "Save budget" }).click();
    await expect(step).toHaveAttribute("data-state", "done", { timeout: 30_000 });
    await expect(step).toContainText("Agents may spend $200 a month. Alerts at 80% and 100%; work continues past 100%.");
  });

  await scenario.step("Choose that plans need a teammate's approval", async () => {
    // Later scenarios review and approve plans, so this install answers yes (gustwork#193).
    const step = page.locator("li#approvals");
    await step.getByRole("radio", { name: /^Yes, one teammate approves each plan/ }).check();
    await step.getByRole("button", { name: "Save answer" }).click();
    await expect(step).toHaveAttribute("data-state", "done", { timeout: 30_000 });
    await expect(step).toContainText("Plans need a teammate's approval before an agent starts.");
  });

  await scenario.step("Connect the fixture repository as the first workspace", async () => {
    const step = page.locator("li#workspace");
    // With the App, the repositories it is installed on are listed; with a token, the name is typed.
    const pick = step.locator('select[name="pick"]');
    if (await pick.count()) {
      const value = await pick.locator("option").evaluateAll((options, repo) => (options as HTMLOptionElement[]).find((o) => o.value.startsWith(`${repo}|`))?.value, env.repo);
      expect(value, `the GitHub App can reach ${env.repo}`).toBeTruthy();
      await pick.selectOption(value!);
    } else {
      await step.locator('input[name="repo"]').fill(env.repo);
    }
    await step.locator('input[name="name"]').fill(WORKSPACE_NAME);
    // The team every organization starts with: without one, the teammate below couldn't open the workspace (gustwork#315).
    await expect(step.locator('select[name="teamId"] option:checked')).toHaveText(ORG_NAME);
    await step.getByRole("button", { name: "Create workspace" }).click();
    await expect(step).toHaveAttribute("data-state", "done", { timeout: 30_000 });
    await expect(page.getByRole("navigation", { name: "Workspaces" }).getByRole("link", { name: WORKSPACE_NAME, exact: true })).toBeVisible();
  });

  await scenario.step("Invite a teammate, who accepts, adds a passkey and signs in with it", async () => {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto("/admin/people");
    await page.getByRole("button", { name: /^Invite/ }).first().click();
    const dialog = page.getByRole("dialog", { name: "Invite people" });
    await dialog.getByLabel("Emails").fill(people.reviewer.email);
    await dialog.getByLabel("Emails").press("Enter");
    await dialog.getByRole("radio", { name: /^Member/ }).check();
    await expect(dialog.getByRole("checkbox", { name: ORG_NAME })).toBeChecked();
    await dialog.getByRole("button", { name: "Create invites" }).click();
    // Email isn't set up on a fresh install, so the owner copies the link and sends it.
    await dialog.getByRole("button", { name: "Copy link" }).click();
    const link = await page.evaluate(() => navigator.clipboard.readText());
    expect(link).toMatch(/\/invite\//);
    await dialog.getByRole("button", { name: "Done" }).click();

    const context = await browser.newContext();
    const invited = await context.newPage();
    await invited.goto(link);
    await expect(invited.getByRole("heading", { level: 1, name: `Join ${ORG_NAME}` })).toBeVisible();
    await invited.getByLabel("Your name").fill(people.reviewer.name);
    // No SMTP and no SSO on a fresh install: without a passkey the teammate would need the owner
    // for every sign-in. A virtual authenticator stands in for their fingerprint reader (Chromium).
    const authenticator = await useVirtualAuthenticator(invited);
    await invited.getByRole("button", { name: "Accept invitation" }).click();
    await passkeyPrompt(invited, { add: Boolean(authenticator) });
    if (authenticator) {
      expect(await authenticator.credentials(), "the passkey is on the device").toBe(1);
      // The session ends (as it does after 14 idle days); the passkey signs them in again, without the owner.
      await context.clearCookies();
      await signInWithPasskey(invited);
    }
    await expect(invited.getByRole("navigation", { name: "Workspaces" }).getByRole("link", { name: WORKSPACE_NAME, exact: true })).toBeVisible();
    mkdirSync(dirname(people.reviewer.state), { recursive: true });
    await context.storageState({ path: people.reviewer.state });
    await context.close();
  });

  await scenario.step("Map the Slack channel to the workspace", async () => {
    await page.goto("/admin/integrations");
    await page.getByRole("button", { name: "Map channel" }).first().click();
    const dialog = page.getByRole("dialog", { name: "Map a Slack channel" });
    await dialog.locator('input[name="name"]').fill(env.slack.channelName);
    await dialog.locator('input[name="channelId"]').fill(env.slack.channel);
    await dialog.locator('select[name="workspaceId"]').selectOption({ label: WORKSPACE_NAME });
    await dialog.getByRole("button", { name: "Map channel" }).click();
    await expect(dialog).toBeHidden({ timeout: 30_000 });
    await expect(page.getByRole("main")).toContainText(env.slack.channelName);
  });

  await page.context().storageState({ path: people.owner.state });
});
