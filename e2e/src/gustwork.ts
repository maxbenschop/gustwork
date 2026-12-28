import { expect, type Locator, type Page } from "@playwright/test";
import { runsOfSession, waitForRun, type RunRow, type RunStatus } from "./db";
import { env, WORKSPACE_NAME } from "./env";
import type { Scenario } from "./scenario";

/**
 * What a person does in Gustwork, as the suite does it: by the labels on the screen. One place for
 * every selector, so a renamed button is one fix here and not one in each scenario.
 */

export const sessionIdOf = (url: string) => {
  const id = /\/s\/([0-9a-f-]{36})/.exec(url)?.[1];
  if (!id) throw new Error(`Not a session page: ${url}`);
  return id;
};

const modelOption = new RegExp(`^${env.model.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(`);

/** Picks the suite's model in a "Model" dropdown, by the label people see. */
async function pickModel(select: Locator) {
  const value = await select.locator("option").filter({ hasText: modelOption }).first().getAttribute("value");
  if (!value) throw new Error(`The model list doesn't offer ${env.model.name}`);
  await select.selectOption(value);
}

export async function openWorkspace(page: Page) {
  await page.goto("/");
  await page.getByRole("navigation", { name: "Workspaces" }).getByRole("link", { name: WORKSPACE_NAME, exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: WORKSPACE_NAME })).toBeVisible();
}

// ── Sessions ───────────────────────────────────────────────────────────────

export type Mode = "plan" | "research" | "change";
const MODE_LABEL: Record<Mode, string> = { plan: "Write a plan", research: "Ask a question", change: "Make this change" };

/** Workspace → New session. Returns the session's id once its page is open. */
export async function startSession(page: Page, scenario: Scenario, request: string, mode: Mode): Promise<string> {
  await openWorkspace(page);
  await page.getByRole("link", { name: "New session" }).first().click();
  await page.getByLabel("What do you want to know or change?").fill(request);
  await page.getByLabel("Type").selectOption({ label: MODE_LABEL[mode] });
  await pickModel(page.getByLabel("Model"));
  await page.getByRole("button", { name: "Start session" }).click();
  await page.waitForURL(/\/w\/[0-9a-f-]+\/s\/[0-9a-f-]+/);
  const id = sessionIdOf(page.url());
  scenario.follow(id);
  return id;
}

/** The message box at the bottom of a session. */
export async function sendMessage(page: Page, text: string, mode: Exclude<Mode, "change">) {
  const composer = page.locator("form.composer");
  await composer.getByPlaceholder("Ask anything…").fill(text);
  await composer.getByLabel("Type").selectOption({ label: MODE_LABEL[mode] });
  await pickModel(composer.getByLabel("Model"));
  await composer.getByRole("button", { name: /^(Send|Queue)$/ }).click();
  await expect(page.locator(".msg-user", { hasText: text.slice(0, 60) }).last()).toBeVisible();
}

const nthRun = (sessionId: string, blueprints: string[], n: number) => async () => (await runsOfSession(sessionId)).filter((r) => blueprints.includes(r.blueprint)).at(n);

/**
 * Waits for the session's nth run of a kind (0 is the first) to reach a status, and tells the
 * scenario which run it is waiting on.
 */
export async function awaitRun(scenario: Scenario, what: string, sessionId: string, blueprints: string[], n: number, statuses: RunStatus[], minutes: number): Promise<RunRow> {
  const find = nthRun(sessionId, blueprints, n);
  const started = await waitForRun(`${what} to start`, find, ["queued", "running", "taken_over", "succeeded", "failed", "needs_human", "cancelled"], 3);
  scenario.watch(started.id);
  return waitForRun(what, find, statuses, minutes);
}

export const IMPLEMENT = ["implement-plan", "implement-stack"];

// ── Plans ──────────────────────────────────────────────────────────────────

export const planPane = (page: Page) => page.getByRole("region", { name: "Plan" });

/** The plan pane shows this version, and it is the one being read. */
export async function expectPlanVersion(page: Page, version: number) {
  const pane = planPane(page);
  await expect(pane).toBeVisible({ timeout: 30_000 });
  // The session updates live; a reload is the fallback when the push was missed.
  await expect(async () => {
    if (!(await pane.getByLabel("Version", { exact: true }).locator("option", { hasText: `Version ${version}` }).count())) await page.reload();
    await expect(pane.getByLabel("Version", { exact: true }).locator("option", { hasText: `Version ${version}` })).toHaveCount(1);
  }).toPass({ timeout: 60_000 });
  await pane.getByLabel("Version", { exact: true }).selectOption({ label: `Version ${version}` });
  await expect(pane.locator(".plan-doc")).toBeVisible();
}

/** Comment mode, select a word of the plan's first paragraph, write the comment. */
export async function commentOnPlan(page: Page, text: string) {
  const pane = planPane(page);
  await pane.getByRole("button", { name: "Comment", exact: true }).click();
  const popover = page.getByRole("dialog", { name: "Comment on this passage" });
  // A double-click selects a word; which word doesn't matter, the plan is the agent's own text.
  await expect(async () => {
    await pane.locator(".plan-doc .prose p").first().dblclick({ position: { x: 40, y: 8 } });
    await expect(popover).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 30_000 });
  await popover.getByLabel("Comment").fill(text);
  await popover.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(popover).toBeHidden();
  await expect(pane.getByRole("button", { name: /^Comments \([1-9]/ })).toBeVisible();
}

/** Plan ⋯ → "Revise plan with n open threads". */
export async function revisePlan(page: Page) {
  const pane = planPane(page);
  await pane.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menu").getByRole("button", { name: /^Revise plan/ }).click();
}

/** As the reviewer: open the session and approve the version on screen. */
export async function approvePlan(reviewerPage: Page, sessionPath: string, version: number) {
  await reviewerPage.goto(sessionPath);
  await expectPlanVersion(reviewerPage, version);
  await reviewerPage.getByRole("region", { name: "Your review" }).getByRole("button", { name: `Approve version ${version}` }).click();
  await expect(planPane(reviewerPage).getByText("Approved", { exact: true }).first()).toBeVisible();
}

export interface HandOff {
  execution: "single" | "stack";
  instructions?: string;
}

/** "Hand off to agent" on the plan, then the dialog. The gate must already be met (an approved version). */
export async function handOff(page: Page, opts: HandOff) {
  await planPane(page).getByRole("button", { name: "Hand off to agent" }).click();
  const dialog = page.getByRole("dialog", { name: "Hand off plan to an agent" });
  await expect(dialog).toBeVisible();
  if (opts.instructions) await dialog.getByLabel("Instructions for the agent").fill(opts.instructions);
  await dialog.getByRole("radio", { name: opts.execution === "stack" ? /^As a PR stack/ : /^As one pull request/ }).check();
  await pickModel(dialog.getByLabel("Model"));
  await dialog.getByRole("button", { name: "Hand off", exact: true }).click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });
}

/** The agent's question card in the session, answered. */
export async function answerQuestion(page: Page, answer: string) {
  const card = page.locator(".question-card").filter({ hasText: "The agent needs an answer to continue" }).last();
  await expect(async () => {
    if (!(await card.count())) await page.reload();
    await expect(card).toBeVisible({ timeout: 5000 });
  }).toPass({ timeout: 60_000 });
  await card.getByLabel("Your answer").fill(answer);
  await card.getByRole("button", { name: "Send answer" }).click();
  await expect(page.locator(".question-card").filter({ hasText: /Answered by you/ }).last()).toBeVisible({ timeout: 30_000 });
}

// ── Runs ───────────────────────────────────────────────────────────────────

const STATUS_WORD: Partial<Record<RunStatus, RegExp>> = {
  succeeded: /Succeeded/,
  cancelled: /Cancell?ed/,
  needs_human: /Needs you/,
  running: /Running/,
  taken_over: /Taken over/,
};

export async function openRun(page: Page, runId: string, tab?: "terminal") {
  await page.goto(`/runs/${runId}${tab ? `?tab=${tab}` : ""}`);
  await expect(page.getByRole("navigation", { name: "Run" })).toBeVisible();
}

/** The status in the run page's heading. The page refreshes itself while a run is live. */
export async function expectRunStatus(page: Page, status: RunStatus, timeout = 60_000) {
  await expect(page.getByRole("heading", { level: 1 })).toContainText(STATUS_WORD[status] ?? status, { timeout });
}

export async function cancelRun(page: Page) {
  await page.getByRole("button", { name: "Cancel run" }).click();
  const dialog = page.getByRole("dialog", { name: "Cancel this run?" });
  await dialog.getByRole("button", { name: "Cancel run" }).click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });
}

export async function takeOver(page: Page) {
  await page.getByRole("button", { name: "Take over" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Take over this run?" });
  await dialog.getByRole("button", { name: "Take over", exact: true }).click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });
}

/**
 * Types one command into the browser terminal of a taken-over run. `marker` is text only the
 * command's output contains (not the command as typed), so seeing it means the command ran.
 */
export async function runInTerminal(page: Page, command: string, marker: string) {
  const terminal = page.locator(".terminal");
  // The shell is ready once the status line says who has control.
  await expect(terminal.getByRole("status")).toContainText("You have control", { timeout: 90_000 });
  await terminal.getByLabel("Sandbox terminal").click();
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
  await expect(terminal.getByLabel("Sandbox terminal")).toContainText(marker, { timeout: 30_000 });
}

export async function handBack(page: Page, note: string) {
  await page.getByRole("button", { name: "Hand back" }).click();
  const dialog = page.getByRole("dialog", { name: "Hand back to the agent" });
  await dialog.getByLabel("What should the agent know?").fill(note);
  await dialog.getByRole("button", { name: "Hand back", exact: true }).click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });
}

// ── Sign-in ────────────────────────────────────────────────────────────────

/**
 * After setup and after accepting an invitation, a new account is asked to add a passkey (where
 * passkeys work: https, or localhost). Lands on Home either way. `add`: add one with the virtual
 * authenticator (`useVirtualAuthenticator`) instead of skipping.
 */
export async function passkeyPrompt(page: Page, opts: { add?: boolean } = {}) {
  const prompt = page.getByRole("heading", { level: 1, name: "Add a passkey" });
  const home = page.getByRole("heading", { level: 1, name: "Home" });
  await expect(prompt.or(home)).toBeVisible({ timeout: 60_000 });
  if (await prompt.isVisible()) {
    if (opts.add) await page.getByRole("button", { name: "Add a passkey" }).click();
    else await page.getByRole("link", { name: "Skip for now" }).click();
  }
  await expect(home).toBeVisible({ timeout: 60_000 });
}

/**
 * A software passkey authenticator in Chromium (DevTools' WebAuthn domain): it confirms every
 * prompt as if the person touched the fingerprint reader. Null in other browsers.
 */
export async function useVirtualAuthenticator(page: Page): Promise<{ credentials(): Promise<number> } | null> {
  if (page.context().browser()?.browserType().name() !== "chromium") return null;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  return { credentials: async () => (await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials.length };
}

/** "Sign in with a passkey" on the sign-in page, then Home. */
export async function signInWithPasskey(page: Page) {
  await page.goto("/sign-in");
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Home" })).toBeVisible({ timeout: 60_000 });
}
