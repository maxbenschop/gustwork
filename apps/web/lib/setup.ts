import "server-only";
import { auditEvent, completedSteps, isBitbucket, modelProblem, type CodeHostKind, setupChecklist, setupReadiness, setupRecordedComplete, SETUP_STEPS, SYSTEM_ACTOR, isSetupStepId, type AnyPermission, type ReadinessReport, type SetupFacts, type SetupStepId } from "@gustwork/core";
import { auditEvents, budgets, docSources, identityProviders, invitations, isHosted, onCodeHost, providers, readinessReports, runs, setupSteps, systemReports, users, workspaces } from "@gustwork/db";
import { and, asc, count, desc, eq, gt, inArray, isNotNull, isNull } from "drizzle-orm";
import { cache } from "react";
import { visibleWorkspaceIds } from "./access";
import { organization } from "./auth";
import { db } from "./db";
import { AzureDevOpsCodeHost } from "@gustwork/forge-azure-devops";
import { bitbucketCodeHost } from "@gustwork/forge-bitbucket";
import { GitLabCodeHost } from "@gustwork/forge-gitlab";
import { azureDevOpsConnection, bitbucketConnection, codeHostKind, gitlabConnection } from "./code-host";
import { githubConnection, installedRepos } from "./github";
import { emailSignInAvailable } from "./sign-in";
import { slackConfig } from "./slack";
import { ownership } from "./units";

/** Who may skip, or work on, each step. */
export const STEP_PERMISSION: Record<SetupStepId, AnyPermission> = {
  github: "manage_github",
  model: "manage_models",
  // The organization's own budget, as on Admin → Usage.
  budget: "manage_budgets",
  sign_in: "manage_sign_in",
  // The organization's default plan approval rule; each workspace's own rule needs the same permission.
  approvals: "manage_workspaces",
  invite: "manage_members",
  workspace: "manage_workspaces",
  first_run: "hand_off",
  // Slack and docs sources are managed with workspaces (Admin → Integrations).
  integrations: "manage_workspaces",
};

export const stepTitle = (id: SetupStepId) => SETUP_STEPS.find((s) => s.id === id)!.title;

/** Whether the recorded steps say setup is complete: one cheap read, for the sidebar and /admin (`setupRecordedComplete`). */
export const setupDone = cache(async (): Promise<boolean> => {
  const org = await organization();
  return setupRecordedComplete(await db.select({ step: setupSteps.step, completedAt: setupSteps.completedAt, skippedAt: setupSteps.skippedAt }).from(setupSteps).where(eq(setupSteps.organizationId, org.id)));
});

/** Hand-offs and fixes that end in a pull request: what the first-run step waits for. */
const PR_BLUEPRINTS = ["implement-plan", "implement-stack", "readiness-fix"];

/**
 * Builds the checklist from live data. `checkGitHub` asks GitHub how many repositories
 * the App can reach; it's slow, so only Admin → Setup does it. Elsewhere the GitHub step
 * is "unknown" and falls back to what an earlier check recorded (completed_at).
 * Steps are the organization's, so everyone sees the same ones done; the first workspace and pull
 * request are named only to people who can open them (gustwork#412).
 */
export const loadSetup = cache(async (checkGitHub = false) => {
  const org = await organization();
  const now = new Date();
  const [conn, models, [{ n: sso } = { n: 0 }], [{ n: people } = { n: 0 }], [{ n: pending } = { n: 0 }], wsRows, [latest], [firstPr], [{ n: docs } = { n: 0 }], progress, [orgBudget], [system], visible] =
    await Promise.all([
      githubConnection(),
      db.select({ id: providers.id, name: providers.name, unitId: providers.unitId, kind: providers.kind, protocol: providers.protocol, settings: providers.settings }).from(providers).where(eq(providers.enabled, true)).orderBy(asc(providers.createdAt)),
      db.select({ n: count() }).from(identityProviders).where(and(eq(identityProviders.organizationId, org.id), eq(identityProviders.enabled, true))),
      db.select({ n: count() }).from(users).where(and(eq(users.organizationId, org.id), eq(users.status, "active"))),
      db
        .select({ n: count() })
        .from(invitations)
        .where(and(eq(invitations.organizationId, org.id), isNull(invitations.acceptedAt), isNull(invitations.revokedAt), gt(invitations.expiresAt, now))),
      db.select({ id: workspaces.id, name: workspaces.name, teamId: workspaces.teamId }).from(workspaces).orderBy(asc(workspaces.createdAt)),
      db.select({ id: runs.id, status: runs.status }).from(runs).where(inArray(runs.blueprint, PR_BLUEPRINTS)).orderBy(desc(runs.createdAt)).limit(1),
      db.select({ url: runs.prUrl, at: runs.finishedAt, created: runs.createdAt, workspaceId: runs.workspaceId }).from(runs).where(isNotNull(runs.prUrl)).orderBy(asc(runs.createdAt)).limit(1),
      db.select({ n: count() }).from(docSources),
      db.select().from(setupSteps).where(eq(setupSteps.organizationId, org.id)),
      db
        .select({ amountUsd: budgets.amountUsd, alertAt: budgets.alertAt, blocks: budgets.blocks })
        .from(budgets)
        .where(and(eq(budgets.organizationId, org.id), eq(budgets.scope, "org")))
        .orderBy(asc(budgets.createdAt))
        .limit(1),
      // The worker's hourly check already asked each provider; a page load never does. Hosted: the report is the operator's, not an organization's.
      isHosted() ? [] : db.select({ checks: systemReports.checks }).from(systemReports).orderBy(desc(systemReports.createdAt)).limit(1),
      visibleWorkspaceIds(),
    ]);
  const canOpen = (workspaceId: string) => visible === null || visible.includes(workspaceId);
  const firstWs = wsRows[0] && canOpen(wsRows[0].id) ? wsRows[0] : null;
  const [report] = firstWs
    ? await db.select({ report: readinessReports.report }).from(readinessReports).where(eq(readinessReports.workspaceId, firstWs.id)).orderBy(desc(readinessReports.createdAt)).limit(1)
    : [];
  const host = await codeHostKind();
  const gitlab = host === "gitlab" ? await gitlabConnection() : null;
  const bitbucket = isBitbucket(host) ? await bitbucketConnection() : null;
  const azure = host === "azure-devops" ? await azureDevOpsConnection() : null;
  const github = !checkGitHub
    ? { repos: null, error: null }
    : host === "gitlab"
      ? await gitlabProjects()
      : isBitbucket(host)
        ? await bitbucketRepos()
        : host === "azure-devops"
          ? await azureRepos()
          : await installedRepos();
  // A business unit's own provider is named only to who sees it under Models.
  const failed = system?.checks.find((c) => c.id === "models")?.failedProviders;
  const own = modelProblem(models, failed) ? await ownership("manage_models") : null;
  const facts: SetupFacts = {
    host,
    // The other hosts connect with a token or identity: "app" here means connected the way the host is meant to be.
    github: host === "github" ? (conn?.kind ?? "none") : (host === "gitlab" ? gitlab : isBitbucket(host) ? bitbucket : azure) ? "app" : "none",
    installedRepos: github.repos ? github.repos.length : null,
    models: models.length,
    modelProblem: own && (modelProblem(models.filter((p) => own.sees(p.unitId)), failed) ?? "None of the model providers work"),
    orgBudget: orgBudget ?? null,
    signIn: { sso, email: await emailSignInAvailable() },
    people,
    planApprovals: org.planApprovals,
    invites: { pending, link: org.inviteLinkEnabled },
    workspaces: wsRows.length,
    readiness: firstWs && report ? setupReadiness(firstWs.name, report.report as unknown as ReadinessReport) : null,
    firstWorkspaceHidden: wsRows.length > 0 && !firstWs,
    latestRun: latest ?? null,
    firstPr: firstPr?.url ? { url: canOpen(firstPr.workspaceId) ? firstPr.url : null, at: firstPr.at ?? firstPr.created } : null,
    integrations: (slackConfig() ? 1 : 0) + docs,
  };
  const known = progress.filter((p) => isSetupStepId(p.step));
  const skipped = new Set(known.filter((p) => p.skippedAt).map((p) => p.step as SetupStepId));
  const seenDone = new Set(known.filter((p) => p.completedAt).map((p) => p.step as SetupStepId));
  const checklist = setupChecklist(facts, skipped, seenDone);
  return { org, host, gitlab, bitbucket, azure, conn: host === "github" ? conn : null, facts, checklist, firstWorkspace: firstWs, repos: github.repos, reposError: github.error };
});

/**
 * Records when each step was first seen done, with a `setup.step_completed` event by System.
 * Steps are verified from live data (an App installed on GitHub, a PR opened by the worker), so
 * this runs when the checklist is shown rather than in the action that caused it. Only steps
 * decided from live data are recorded: never one that couldn't be checked. Idempotent.
 */
/** The repositories one code host's connection reaches, for its setup step (any host the install reaches, gustwork#212). */
export async function hostRepos(kind: CodeHostKind): Promise<Awaited<ReturnType<typeof installedRepos>>> {
  if (kind === "gitlab") return gitlabProjects();
  if (isBitbucket(kind)) return bitbucketRepos();
  if (kind === "azure-devops") return azureRepos();
  return installedRepos();
}

export async function recordCompletions(organizationId: string, checklist: ReturnType<typeof setupChecklist>) {
  const done = completedSteps(checklist);
  if (!done.length) return;
  await db.transaction(async (tx) => {
    await tx
      .insert(setupSteps)
      .values(done.map((step) => ({ organizationId, step })))
      .onConflictDoNothing();
    const newly = await tx
      .update(setupSteps)
      .set({ completedAt: new Date() })
      .where(and(eq(setupSteps.organizationId, organizationId), inArray(setupSteps.step, done), isNull(setupSteps.completedAt)))
      .returning({ step: setupSteps.step });
    if (newly.length) {
      await tx
        .insert(auditEvents)
        .values(newly.map(({ step }) => auditEvent({ action: "setup.step_completed", target: { type: "setup_step", id: step, name: stepTitle(step as SetupStepId) } }, { organizationId, actor: SYSTEM_ACTOR })));
    }
  });
}

/** The projects GitLab's token reaches, shaped like the GitHub App's repositories so the workspace step lists either. */
const gitlabProjects = cache(async (): Promise<Awaited<ReturnType<typeof installedRepos>>> => {
  const conn = await gitlabConnection();
  if (!conn) return { repos: null, error: null };
  try {
    const repos = await new GitLabCodeHost(conn.client).repos();
    return { repos: repos.map((r) => ({ fullName: r.repo, defaultBranch: r.defaultBranch, private: false })), error: null };
  } catch (err) {
    return { repos: null, error: `Couldn't list the projects the GitLab token reaches: ${err instanceof Error ? err.message : String(err)}` };
  }
});

/** The repositories Bitbucket's token reaches, shaped like the GitHub App's. Read like the code search sweep reads them (`discover` in the worker). */
const bitbucketRepos = cache(async (): Promise<Awaited<ReturnType<typeof installedRepos>>> => {
  const conn = await bitbucketConnection();
  if (!conn) return { repos: null, error: null };
  try {
    const used = await db.selectDistinct({ repo: workspaces.repo }).from(workspaces).where(onCodeHost({ kind: conn.kind, fallback: await codeHostKind() }));
    const repos = await bitbucketCodeHost(conn, used.map((w) => w.repo)).repos?.();
    if (!repos) {
      const name = conn.source === "env" ? "Set BITBUCKET_WORKSPACE in .env to the part after bitbucket.org/ in its address." : "Disconnect Bitbucket and connect it again.";
      return { repos: null, error: `Bitbucket lists repositories by workspace, and Gustwork doesn't know which one this token is for. ${name}` };
    }
    return { repos: repos.map((r) => ({ fullName: r.repo, defaultBranch: r.defaultBranch, private: false })), error: null };
  } catch (err) {
    return { repos: null, error: `Couldn't list the repositories the Bitbucket token reaches: ${err instanceof Error ? err.message : String(err)}` };
  }
});

/** The repositories Azure DevOps' identity reads in the organization, shaped like the GitHub App's for the workspace step. */
const azureRepos = cache(async (): Promise<Awaited<ReturnType<typeof installedRepos>>> => {
  const conn = await azureDevOpsConnection();
  if (!conn) return { repos: null, error: null };
  try {
    const repos = await new AzureDevOpsCodeHost(conn.client).repos();
    return { repos: repos.map((r) => ({ fullName: r.repo, defaultBranch: r.defaultBranch, private: true })), error: null };
  } catch (err) {
    return { repos: null, error: `Couldn't list the repositories Azure DevOps lets Gustwork read: ${err instanceof Error ? err.message : String(err)}` };
  }
});

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Forgets that GitHub was verified, so Home doesn't show a new or removed App as done
 * (Home can't check installations and falls back to `completed_at`). Admin → Setup
 * records it again once the App is installed. Run it wherever the stored App changes.
 */
export async function forgetGitHubVerified(tx: Tx, organizationId: string) {
  await tx
    .update(setupSteps)
    .set({ completedAt: null })
    .where(and(eq(setupSteps.organizationId, organizationId), eq(setupSteps.step, "github")));
}
