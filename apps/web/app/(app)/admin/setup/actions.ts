"use server";

import { typedSecret } from "@/lib/secret-input";
import { STARTER_TASKS, diffFields, formatUsd, MAX_BUDGET_USD, isSetupStepId, starterPlan, estimateRunCost, formatEstimate, providerNeedsSecret, type ProviderShape } from "@gustwork/core";
import { azureDevOpsConnections, bitbucketConnections, budgets, githubApps, gitlabConnections, openSecret, sealSecret, isHosted, organizationInstallations, organizations, providers, releaseInstallation, runs, setupSteps } from "@gustwork/db";
import { unreachableFromGitHub } from "@gustwork/forge-github";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { randomBytes } from "node:crypto";
import { withAudit } from "@/lib/audit";
import { addAppWebhook, forgetWebhookCheck } from "@/lib/github-webhook";
import { authorize } from "@/lib/auth";
import { db } from "@/lib/db";
import { STEP_PERMISSION, forgetGitHubVerified, stepTitle } from "@/lib/setup";
import { providerFromForm, secretName, storesSecret, testModel } from "@/lib/provider-input";
import { UserError, attempt, describeError } from "@/lib/result";
import { handOffTextFor } from "@/lib/work";

const field = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();
const refresh = () => revalidatePath("/", "layout");

function stepOf(step: string) {
  if (!isSetupStepId(step)) throw new Error("unknown setup step");
  return step;
}

const stepTarget = (step: ReturnType<typeof stepOf>) => ({ type: "setup_step", id: step, name: stepTitle(step) });

/** Skipping needs the same permission as doing the step. */
export async function skipSetupStep(step: string) {
  const actor = await authorize(isSetupStepId(step) ? STEP_PERMISSION[step] : "manage_members");
  const id = stepOf(step);
  const now = new Date();
  await withAudit(
    actor,
    (tx) =>
      tx
        .insert(setupSteps)
        .values({ organizationId: actor.organizationId, step: id, skippedAt: now, skippedBy: actor.id })
        .onConflictDoUpdate({ target: [setupSteps.organizationId, setupSteps.step], set: { skippedAt: now, skippedBy: actor.id } }),
    { action: "setup.step_skipped", target: stepTarget(id) },
  );
  refresh();
}

/**
 * Setup, "Choose how plans are approved" (gustwork#193): "Should plans need a teammate's approval before
 * an agent starts?" Yes stores 1, No stores 0. Workspaces left on Automatic follow it; workspaces with
 * their own number keep it. Can be changed later from the same step.
 */
export async function setPlanApprovals(fd: FormData) {
  const actor = await authorize(STEP_PERMISSION.approvals);
  const answer = fd.get("approvals");
  if (answer !== "yes" && answer !== "no") throw new Error("choose yes or no");
  const required = answer === "yes" ? 1 : 0;
  const [org] = await db.select({ name: organizations.name, planApprovals: organizations.planApprovals }).from(organizations).where(eq(organizations.id, actor.organizationId));
  if (!org) throw new Error("organization not found");
  const label = (v: number | null) => (v === null ? "Not chosen" : v > 0 ? "A teammate's approval" : "No approval");
  await withAudit(
    actor,
    (tx) => tx.update(organizations).set({ planApprovals: required }).where(eq(organizations.id, actor.organizationId)),
    {
      action: "organization.plan_approvals_chosen",
      target: { type: "organization", id: actor.organizationId, name: org.name },
      data: { required },
      changes: diffFields({ "Plans need before an agent starts": label(org.planApprovals) }, { "Plans need before an agent starts": label(required) }),
    },
  );
  // Reviews already under way in Automatic workspaces count against the new number from now on.
  refresh();
}

/**
 * Setup, "Set a monthly budget" (gustwork#197): the organization's budget with alerts at 80% and 100%,
 * not blocking. It is an ordinary budget from then on: Admin → Usage shows and removes it, and a
 * blocking one is created there. An organization that already has one keeps it.
 */
export async function setMonthlyBudget(fd: FormData) {
  return attempt(async () => {
    const actor = await authorize(STEP_PERMISSION.budget);
    const amountUsd = Number(field(fd, "amount"));
    if (!Number.isInteger(amountUsd) || amountUsd <= 0) throw new UserError("The monthly amount must be a whole number of dollars above 0", "amount");
    if (amountUsd > MAX_BUDGET_USD) throw new UserError(`The monthly amount can be at most ${formatUsd(MAX_BUDGET_USD)}`, "amount");
    const alertAt = [80, 100];
    await withAudit(
      actor,
      async (tx) => {
        const [existing] = await tx.select({ id: budgets.id }).from(budgets).where(and(eq(budgets.organizationId, actor.organizationId), eq(budgets.scope, "org"))).limit(1);
        if (existing) return null;
        const [b] = await tx.insert(budgets).values({ organizationId: actor.organizationId, scope: "org", amountUsd, alertAt, blocks: false, setByOrganization: true }).returning({ id: budgets.id });
        return b!;
      },
      (b) => (b ? { action: "budget.created", target: { type: "budget", id: b.id, name: "the organization" }, data: { scope: "org", amount: formatUsd(amountUsd), blocks: false, alertAt, slackWebhook: false, setByOrganization: true, from: "setup" } } : null),
    );
    refresh();
  });
}

export async function reopenSetupStep(step: string) {
  const actor = await authorize(isSetupStepId(step) ? STEP_PERMISSION[step] : "manage_members");
  const id = stepOf(step);
  await withAudit(actor, (tx) => tx.update(setupSteps).set({ skippedAt: null, skippedBy: null }).where(and(eq(setupSteps.organizationId, actor.organizationId), eq(setupSteps.step, id))), {
    action: "setup.step_reopened",
    target: stepTarget(id),
  });
  refresh();
}

/** Hides or shows the checklist on Home for everyone. It stays under Admin → Setup. */
export async function setSetupHidden(hidden: boolean) {
  const actor = await authorize("manage_members");
  await withAudit(actor, (tx) => tx.update(organizations).set({ setupHiddenAt: hidden ? new Date() : null }).where(eq(organizations.id, actor.organizationId)), {
    action: hidden ? "setup.checklist_hidden" : "setup.checklist_shown",
  });
  refresh();
}

/**
 * "Add webhook" (HALL-148): for an App created without a webhook because GitHub couldn't reach
 * Gustwork, points its webhook at Gustwork's saved public address (a tunnel's, say) with a new
 * secret. GitHub's API can't tick Active or the events: the page then says to do that on GitHub.
 * Pressing it again (a quick tunnel's URL changes on every start) replaces the URL and the secret.
 * Polling GitHub goes on for every event GitHub's webhook doesn't deliver yet (lib/github-poll.ts).
 */
export async function addGitHubWebhook() {
  return attempt(async () => {
    const actor = await authorize("manage_github");
    const [row] = await db.select().from(githubApps).where(eq(githubApps.organizationId, actor.organizationId));
    if (!row) throw new UserError("Create the GitHub App on this page first.");
    const [org] = await db.select({ baseUrl: organizations.baseUrl }).from(organizations).where(eq(organizations.id, actor.organizationId));
    const base = (org?.baseUrl || process.env.GUSTWORK_URL || "").replace(/\/+$/, "");
    if (!base || unreachableFromGitHub(base))
      throw new UserError(`GitHub can't reach ${base || "this install"}. Start a tunnel, save its URL as Gustwork's address under Security, then add the webhook.`);
    const secret = randomBytes(32).toString("hex");
    const sealed = await sealSecret(db, actor.organizationId, secret);
    const settingsUrl = await addAppWebhook(base, secret);
    const url = `${base}/api/webhooks/github`;
    await withAudit(
      actor,
      // Polling carries on from where it got to until GitHub delivers each event.
      (tx) => tx.update(githubApps).set({ webhookSecretEnc: sealed, polledUntil: sql`coalesce(${githubApps.polledUntil}, now())` }).where(eq(githubApps.id, row.id)),
      { action: "github.webhook_added", target: { type: "github_app", id: row.appId, name: row.name }, data: { url } },
    );
    forgetWebhookCheck();
    refresh();
    return { settingsUrl };
  });
}

/** Forgets the App created from the checklist. The App itself stays on GitHub until someone deletes it there. */
export async function disconnectGitHub() {
  const actor = await authorize("manage_github");
  await withAudit(
    actor,
    async (tx) => {
      const rows = await tx.delete(githubApps).where(eq(githubApps.organizationId, actor.organizationId)).returning({ appId: githubApps.appId, name: githubApps.name, htmlUrl: githubApps.htmlUrl });
      await forgetGitHubVerified(tx, actor.organizationId);
      return rows;
    },
    ([row]) => (row ? { action: "github.app_disconnected", target: { type: "github_app", id: row.appId, name: row.name }, data: { htmlUrl: row.htmlUrl } } : null),
  );
  refresh();
}

/** Forgets the Azure DevOps connection. Its service hook subscriptions stay on the projects and are refused from then on; remove them in Azure DevOps. */
export async function disconnectAzureDevOps() {
  const actor = await authorize("manage_github");
  await withAudit(
    actor,
    async (tx) => {
      const rows = await tx
        .delete(azureDevOpsConnections)
        .where(eq(azureDevOpsConnections.organizationId, actor.organizationId))
        .returning({ webUrl: azureDevOpsConnections.webUrl, organization: azureDevOpsConnections.organization, username: azureDevOpsConnections.username });
      await forgetGitHubVerified(tx, actor.organizationId);
      return rows;
    },
    ([row]) => (row ? { action: "azure_devops.disconnected", target: { type: "azure_devops", id: `${row.webUrl}/${row.organization}`, name: `${row.webUrl}/${row.organization}` }, data: { username: row.username } } : null),
  );
  refresh();
  redirect("/admin/setup?notice=azure-devops-disconnected#github");
}

/** Forgets the GitLab connection. The webhooks it added stay on the projects and are refused from then on; remove them in GitLab. */
export async function disconnectGitLab() {
  const actor = await authorize("manage_github");
  await withAudit(
    actor,
    async (tx) => {
      const rows = await tx.delete(gitlabConnections).where(eq(gitlabConnections.organizationId, actor.organizationId)).returning({ webUrl: gitlabConnections.webUrl, username: gitlabConnections.username });
      await forgetGitHubVerified(tx, actor.organizationId);
      return rows;
    },
    ([row]) => (row ? { action: "gitlab.disconnected", target: { type: "gitlab", id: row.webUrl, name: row.webUrl }, data: { username: row.username } } : null),
  );
  // A new page, not a refresh: this request already read the connection (to check permissions), and a refresh would draw it as still connected.
  refresh();
  redirect("/admin/setup?notice=gitlab-disconnected#github");
}

/** Forgets the Bitbucket connection. The webhooks it added stay on the repositories and are refused from then on; remove them in Bitbucket. */
export async function disconnectBitbucket() {
  const actor = await authorize("manage_github");
  await withAudit(
    actor,
    async (tx) => {
      const rows = await tx.delete(bitbucketConnections).where(eq(bitbucketConnections.organizationId, actor.organizationId)).returning({ webUrl: bitbucketConnections.webUrl, username: bitbucketConnections.username });
      await forgetGitHubVerified(tx, actor.organizationId);
      return rows;
    },
    ([row]) => (row ? { action: "bitbucket.disconnected", target: { type: "bitbucket", id: row.webUrl, name: row.webUrl }, data: { username: row.username } } : null),
  );
  refresh();
  redirect("/admin/setup?notice=bitbucket-disconnected#github");
}

/**
 * Hosted (HALL-50): lets go of one of this organization's GitHub App installations. It mints no
 * more tokens for this organization, its workspaces pause, and an owner of the GitHub account can
 * connect it again (here or from another Gustwork organization).
 */
export async function releaseGitHubInstallation(installationId: number) {
  const actor = await authorize("manage_github");
  if (!isHosted() || !Number.isSafeInteger(installationId)) throw new Error("installation not found");
  const mine = (await organizationInstallations(db)).find((i) => i.installationId === installationId);
  if (!mine) throw new Error("installation not found");
  await withAudit(
    actor,
    (tx) => releaseInstallation(tx, installationId),
    (released) => (released ? { action: "github.installation_released", target: { type: "github_installation", id: String(installationId), name: mine.account } } : null),
  );
  refresh();
  redirect("/admin/setup?notice=github-released#github");
}

export interface ConnectionTest {
  ok: boolean;
  message: string;
}

/**
 * "Test connection": one tiny call to the model, the way an agent will make it (testModel), with the
 * key as typed (not saved yet), or with a saved provider's key when `providerId` is given.
 */
export async function testProvider(_prev: ConnectionTest | null, fd: FormData): Promise<ConnectionTest> {
  await authorize("manage_models");
  const model = field(fd, "models").split(",")[0]?.trim() ?? "";
  const providerId = field(fd, "providerId");
  try {
    let shape: ProviderShape;
    let secret = "";
    if (providerId) {
      const [p] = await db.select().from(providers).where(eq(providers.id, providerId));
      if (!p) return { ok: false, message: "That provider no longer exists." };
      shape = p;
      try {
        if (p.apiKeyEnc) secret = await openSecret(db, p.organizationId, p.apiKeyEnc, `The saved key of ${p.name}`);
      } catch (e) {
        return { ok: false, message: describeError(e).error };
      }
    } else {
      shape = providerFromForm(fd);
      try {
        // A reference typed in the key field: test with the secret it names, as a run would use it.
        secret = await typedSecret(field(fd, "apiKey"), "apiKey");
      } catch (e) {
        return { ok: false, message: e instanceof Error ? e.message : String(e) };
      }
    }
    if (!storesSecret(shape)) secret = "";
    else if (providerNeedsSecret(shape) && !secret) return { ok: false, message: `Enter the ${secretName(shape)}.` };
    const message = await testModel(shape, model, secret);
    const cost = estimateRunCost(model);
    return { ok: true, message: cost ? `${message} A plan costs about ${formatEstimate(cost.plan)} and an implementation run up to about ${formatEstimate(cost.implement)} on ${model}, before prompt caching.` : message };
  } catch (err) {
    if (err instanceof UserError) return { ok: false, message: err.message };
    throw err;
  }
}

/**
 * The checklist's "Hand off a first task": hands a small starter task to an agent. It skips the
 * workspace's plan approval rule (gustwork#193), so a new organization's first run never waits for a
 * reviewer: the plan is one of Gustwork's fixed starter tasks, never text someone typed. That holds
 * until Gustwork's first pull request opens, the step's own end; after that it goes through the
 * rule like any hand-off. Team access to the model, budgets and the organization's Minimum plan
 * approvals still apply (handOffTextFor).
 */
export async function startFirstRun(fd: FormData) {
  const actor = await authorize("hand_off");
  const task = STARTER_TASKS.find((t) => t.id === field(fd, "task"));
  if (!task) throw new Error("pick a starter task");
  const model = field(fd, "model");
  if (!model) throw new Error("pick a model");
  const [firstPr] = await db.select({ id: runs.id }).from(runs).where(isNotNull(runs.prUrl)).limit(1);
  const { run, session, ws } = await handOffTextFor(
    actor,
    field(fd, "workspace"),
    { plan: starterPlan(task), title: task.title, request: `First task from setup: ${task.title}`, model, environmentId: field(fd, "environment") || null, stacked: false },
    "web",
    { starter: !firstPr },
  );
  refresh();
  redirect(run ? `/runs/${run.id}` : `/w/${ws.id}/s/${session.id}`);
}
