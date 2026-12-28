/**
 * Admin → Setup (HALL-151): each checklist action needs its step's permission. For each, someone
 * without it is refused and nothing changes; with it the change lands; and it is audited. Against a
 * real Postgres (PGlite with Gustwork's migrations and row-level security) with the app's own
 * permission checks, run as a signed-in person (test/admin-actions.ts). GitHub is stubbed.
 *
 * Most of these actions throw on refusal rather than return an ActionResult; setMonthlyBudget and
 * addGitHubWebhook return one.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const gh = vi.hoisted(() => ({ webhooks: [] as { base: string; secret: string }[] }));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", async () => (await import("@/test/admin-actions")).nextHeaders());
vi.mock("next/navigation", async () => (await import("@/test/admin-actions")).nextNavigation());
vi.mock("@/lib/db", async () => (await import("@/test/admin-actions")).requestDb());
vi.mock("@/lib/github-webhook", () => ({
  addAppWebhook: async (base: string, secret: string) => (gh.webhooks.push({ base, secret }), "https://github.com/settings/apps/gustwork-acme"),
  forgetWebhookCheck: () => {},
}));

const { audited, auditRows, expectForbidden, form, notAudited, resetDb, s, signInAs, startDb, system } = await import("@/test/admin-actions");
const { ForbiddenError } = await import("@gustwork/core");
const { and, eq } = await import("drizzle-orm");
const setup = await import("./actions");

type Seed = Awaited<ReturnType<typeof resetDb>>;
let acme: Seed["acme"];
let globex: Seed["globex"];

const org = async () => (await system().select().from(s.organizations).where(eq(s.organizations.id, acme.org.id)))[0]!;
const step = async (id: string, organizationId = acme.org.id) => (await system().select().from(s.setupSteps).where(and(eq(s.setupSteps.organizationId, organizationId), eq(s.setupSteps.step, id))))[0];
const orgBudgets = () => system().select().from(s.budgets).where(and(eq(s.budgets.organizationId, acme.org.id), eq(s.budgets.scope, "org")));
const denied = async () => (await auditRows("access.denied")).map((r) => r.data.permission);

async function addGitHubApp(organizationId = acme.org.id) {
  const [row] = await system()
    .insert(s.githubApps)
    .values({ organizationId, appId: "4242", slug: "gustwork-acme", name: "Gustwork Acme", htmlUrl: "https://github.com/apps/gustwork-acme", owner: "acme", webUrl: "https://github.com", apiUrl: "https://api.github.com", privateKeyEnc: "x" })
    .returning();
  return row!;
}

const keyBefore = process.env.GUSTWORK_SECRET_KEY;
beforeAll(async () => {
  // Webhook secrets are sealed with the install's key (packages/db/src/keys.ts).
  process.env.GUSTWORK_SECRET_KEY ??= Buffer.alloc(32, 7).toString("base64");
  await startDb();
}, 120_000);
afterAll(() => {
  if (keyBefore === undefined) delete process.env.GUSTWORK_SECRET_KEY;
});

beforeEach(async () => {
  ({ acme, globex } = await resetDb());
  gh.webhooks = [];
});

describe("Admin → Setup actions", { timeout: 30_000 }, () => {
  describe("skipping and reopening steps", () => {
    it("refuses an admin skipping the GitHub step (the owner's), records it, and skips nothing", async () => {
      await signInAs(acme.admin);
      await expect(setup.skipSetupStep("github")).rejects.toThrow(ForbiddenError);
      expect(await step("github")).toBeUndefined();
      // manage_github isn't among the permissions whose refusals lib/auth.ts records (SENSITIVE), so no access.denied here.
      await notAudited("setup.step_skipped");
    });

    it("refuses a member skipping the invite step", async () => {
      await signInAs(acme.member);
      await expect(setup.skipSetupStep("invite")).rejects.toThrow(ForbiddenError);
      expect(await step("invite")).toBeUndefined();
    });

    it("skips and reopens a step for someone with its permission, auditing each", async () => {
      await signInAs(acme.admin);
      await setup.skipSetupStep("invite");
      expect(await step("invite")).toMatchObject({ skippedBy: acme.admin.id, skippedAt: expect.any(Date) });
      expect(await audited("setup.step_skipped", acme.admin)).toMatchObject({ targetType: "setup_step", targetId: "invite", targetName: expect.any(String) });

      await setup.reopenSetupStep("invite");
      expect(await step("invite")).toMatchObject({ skippedBy: null, skippedAt: null });
      expect(await audited("setup.step_reopened", acme.admin)).toMatchObject({ targetType: "setup_step", targetId: "invite" });
    });

    it("refuses a member reopening a step", async () => {
      await system().insert(s.setupSteps).values({ organizationId: acme.org.id, step: "invite", skippedAt: new Date(), skippedBy: acme.admin.id });
      await signInAs(acme.member);
      await expect(setup.reopenSetupStep("invite")).rejects.toThrow(ForbiddenError);
      expect((await step("invite"))!.skippedAt).toBeInstanceOf(Date);
      await notAudited("setup.step_reopened");
    });

    it("rejects an unknown step", async () => {
      await signInAs(acme.admin);
      await expect(setup.skipSetupStep("nonsense")).rejects.toThrow("unknown setup step");
      await notAudited("setup.step_skipped");
    });
  });

  describe("setSetupHidden", () => {
    it("refuses a member", async () => {
      await signInAs(acme.member);
      await expect(setup.setSetupHidden(true)).rejects.toThrow(ForbiddenError);
      expect((await org()).setupHiddenAt).toBeNull();
    });

    it("hides and shows the checklist, auditing each", async () => {
      await signInAs(acme.admin);
      await setup.setSetupHidden(true);
      expect((await org()).setupHiddenAt).toBeInstanceOf(Date);
      await audited("setup.checklist_hidden", acme.admin);
      await setup.setSetupHidden(false);
      expect((await org()).setupHiddenAt).toBeNull();
      await audited("setup.checklist_shown", acme.admin);
    });
  });

  describe("setPlanApprovals", () => {
    it("refuses a member", async () => {
      await signInAs(acme.member);
      await expect(setup.setPlanApprovals(form({ approvals: "yes" }))).rejects.toThrow(ForbiddenError);
      expect((await org()).planApprovals).toBeNull();
      expect(await denied()).toEqual(["manage_workspaces"]);
    });

    it("stores the answer and audits the change", async () => {
      await signInAs(acme.admin);
      await setup.setPlanApprovals(form({ approvals: "yes" }));
      expect((await org()).planApprovals).toBe(1);
      expect(await audited("organization.plan_approvals_chosen", acme.admin)).toMatchObject({
        targetType: "organization",
        targetId: acme.org.id,
        data: { required: 1 },
        changes: [{ field: "Plans need before an agent starts", before: "Not chosen", after: "A teammate's approval" }],
      });
    });
  });

  describe("setMonthlyBudget", () => {
    it("refuses a member", async () => {
      await signInAs(acme.member);
      await expectForbidden(await setup.setMonthlyBudget(form({ amount: "500" })), "manage_budgets");
      expect(await orgBudgets()).toEqual([]);
    });

    it("creates the organization's budget and audits it; a second answer keeps the first", async () => {
      await signInAs(acme.admin);
      expect(await setup.setMonthlyBudget(form({ amount: "500" }))).toMatchObject({ ok: true });
      const [b] = await orgBudgets();
      expect(b).toMatchObject({ amountUsd: 500, blocks: false, alertAt: [80, 100], setByOrganization: true });
      expect(await audited("budget.created", acme.admin)).toMatchObject({ targetType: "budget", targetId: b!.id, data: { scope: "org", blocks: false, from: "setup" } });

      expect(await setup.setMonthlyBudget(form({ amount: "900" }))).toMatchObject({ ok: true });
      expect((await orgBudgets()).map((x) => x.amountUsd)).toEqual([500]);
      expect(await auditRows("budget.created")).toHaveLength(1);
    });

    it("rejects an amount that isn't a whole number of dollars", async () => {
      await signInAs(acme.admin);
      expect(await setup.setMonthlyBudget(form({ amount: "12.5" }))).toMatchObject({ ok: false, field: "amount" });
      expect(await orgBudgets()).toEqual([]);
    });
  });

  describe("GitHub", () => {
    it("refuses an admin adding the webhook", async () => {
      await addGitHubApp();
      await signInAs(acme.admin);
      await expectForbidden(await setup.addGitHubWebhook());
      expect(gh.webhooks).toEqual([]);
    });

    it("points the App's webhook at Gustwork for the owner, with a new secret, and audits it", async () => {
      const app = await addGitHubApp();
      await system().update(s.organizations).set({ baseUrl: "https://gustwork.acme.test" }).where(eq(s.organizations.id, acme.org.id));
      await signInAs(acme.owner);
      expect(await setup.addGitHubWebhook()).toMatchObject({ ok: true, data: { settingsUrl: "https://github.com/settings/apps/gustwork-acme" } });
      expect(gh.webhooks).toEqual([{ base: "https://gustwork.acme.test", secret: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
      const [after] = await system().select().from(s.githubApps).where(eq(s.githubApps.id, app.id));
      expect(after!.webhookSecretEnc).toBeTruthy();
      expect(after!.webhookSecretEnc).not.toContain(gh.webhooks[0]!.secret);
      const row = await audited("github.webhook_added", acme.owner);
      expect(row).toMatchObject({ targetType: "github_app", targetId: "4242", targetName: "Gustwork Acme", data: { url: "https://gustwork.acme.test/api/webhooks/github" } });
      expect(JSON.stringify(row)).not.toContain(gh.webhooks[0]!.secret);
    });

    it("refuses an admin disconnecting the App", async () => {
      await addGitHubApp();
      await signInAs(acme.admin);
      await expect(setup.disconnectGitHub()).rejects.toThrow(ForbiddenError);
      expect(await system().select().from(s.githubApps)).toHaveLength(1);
      await notAudited("github.app_disconnected");
    });

    it("forgets the App for the owner, un-ticks the GitHub step, and audits it; another organization's App stays", async () => {
      await addGitHubApp();
      await addGitHubApp(globex.org.id);
      await system().insert(s.setupSteps).values({ organizationId: acme.org.id, step: "github", completedAt: new Date() });
      await signInAs(acme.owner);
      await setup.disconnectGitHub();
      expect((await system().select().from(s.githubApps)).map((a) => a.organizationId)).toEqual([globex.org.id]);
      expect((await step("github"))!.completedAt).toBeNull();
      expect(await audited("github.app_disconnected", acme.owner)).toMatchObject({ targetType: "github_app", targetId: "4242", data: { htmlUrl: "https://github.com/apps/gustwork-acme" } });
    });

    it("refuses an admin releasing an installation", async () => {
      await signInAs(acme.admin);
      await expect(setup.releaseGitHubInstallation(1)).rejects.toThrow(ForbiddenError);
    });
  });

  describe("other code hosts", () => {
    it("forgets GitLab for the owner and audits it", async () => {
      await system().insert(s.gitlabConnections).values({ organizationId: acme.org.id, webUrl: "https://gitlab.acme.test", username: "gustwork", tokenEnc: "x", webhookSecretEnc: "y" });
      await signInAs(acme.owner);
      await expect(setup.disconnectGitLab()).rejects.toThrow("NEXT_REDIRECT /admin/setup?notice=gitlab-disconnected#github");
      expect(await system().select().from(s.gitlabConnections)).toEqual([]);
      expect(await audited("gitlab.disconnected", acme.owner)).toMatchObject({ targetType: "gitlab", targetId: "https://gitlab.acme.test", data: { username: "gustwork" } });
    });

    it("forgets Bitbucket for the owner and audits it", async () => {
      await system().insert(s.bitbucketConnections).values({ organizationId: acme.org.id, webUrl: "https://bitbucket.acme.test", username: "gustwork", tokenEnc: "x", webhookSecretEnc: "y" });
      await signInAs(acme.owner);
      await expect(setup.disconnectBitbucket()).rejects.toThrow("NEXT_REDIRECT /admin/setup?notice=bitbucket-disconnected#github");
      expect(await system().select().from(s.bitbucketConnections)).toEqual([]);
      expect(await audited("bitbucket.disconnected", acme.owner)).toMatchObject({ targetType: "bitbucket", targetId: "https://bitbucket.acme.test" });
    });

    it("forgets Azure DevOps for the owner and audits it", async () => {
      await system().insert(s.azureDevOpsConnections).values({ organizationId: acme.org.id, webUrl: "https://dev.azure.com", organization: "acme", authKind: "pat", username: "gustwork", webhookSecretEnc: "y" });
      await signInAs(acme.owner);
      await expect(setup.disconnectAzureDevOps()).rejects.toThrow("NEXT_REDIRECT /admin/setup?notice=azure-devops-disconnected#github");
      expect(await system().select().from(s.azureDevOpsConnections)).toEqual([]);
      expect(await audited("azure_devops.disconnected", acme.owner)).toMatchObject({ targetType: "azure_devops", targetId: "https://dev.azure.com/acme", data: { username: "gustwork" } });
    });

    it("refuses an admin disconnecting any of them, and keeps the connections", async () => {
      await system().insert(s.gitlabConnections).values({ organizationId: acme.org.id, webUrl: "https://gitlab.acme.test", username: "gustwork", tokenEnc: "x", webhookSecretEnc: "y" });
      await system().insert(s.bitbucketConnections).values({ organizationId: acme.org.id, webUrl: "https://bitbucket.acme.test", username: "gustwork", tokenEnc: "x", webhookSecretEnc: "y" });
      await system().insert(s.azureDevOpsConnections).values({ organizationId: acme.org.id, webUrl: "https://dev.azure.com", organization: "acme", authKind: "pat", username: "gustwork", webhookSecretEnc: "y" });
      await signInAs(acme.admin);
      await expect(setup.disconnectGitLab()).rejects.toThrow(ForbiddenError);
      await expect(setup.disconnectBitbucket()).rejects.toThrow(ForbiddenError);
      await expect(setup.disconnectAzureDevOps()).rejects.toThrow(ForbiddenError);
      expect(await system().select().from(s.gitlabConnections)).toHaveLength(1);
      expect(await system().select().from(s.bitbucketConnections)).toHaveLength(1);
      expect(await system().select().from(s.azureDevOpsConnections)).toHaveLength(1);
    });
  });

  describe("actions that write nothing of their own", () => {
    it("refuses a member testing a model provider", async () => {
      await signInAs(acme.member);
      await expect(setup.testProvider(null, form({ protocol: "openai", baseUrl: "https://api.acme.test/v1", apiKey: "k", models: "m" }))).rejects.toThrow(ForbiddenError);
    });

    it("refuses a viewer handing off the first task, before anything is written", async () => {
      await signInAs(acme.viewer);
      await expect(setup.startFirstRun(form({ task: "readme", model: "m", workspace: "x" }))).rejects.toThrow(ForbiddenError);
      expect(await system().select().from(s.runs)).toEqual([]);
      expect(await denied()).toEqual(["hand_off"]);
    });
  });

  it("turns away someone signed in to another organization", async () => {
    await signInAs(globex.owner);
    await expect(setup.setSetupHidden(true)).rejects.toThrow(/NEXT_REDIRECT \/sign-in/);
    expect((await org()).setupHiddenAt).toBeNull();
  });
});
