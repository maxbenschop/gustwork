"use server";

import { newAttachToken, SSH_TOKEN_TTL_MS, TERMINAL_TOKEN_TTL_MS } from "@gustwork/attach/token";
import {
  ALERT_LEVELS,
  assertAllowed,
  READINESS_FIX_TITLE,
  READINESS_FIXES,
  readinessFixInstructions,
  type ReadinessFix,
  AUTO_REVIEW_MODES,
  type AutoReviewMode,
  carryApprovals,
  can,
  check,
  formatUsd,
  MAX_BUDGET_USD,
  runCapProblem,
  parseAutoReviewMode,
  investigationQuestion,
  isBadDeploy,
  checkApprove,
  checkCancelRun,
  checkTakeOverRun,
  checkHandOffOverride,
  diffFields,
  confluenceSpaceKeys,
  gdriveFolderIds,
  githubDocsConfig,
  typedDocSource,
  type DocsCredentials,
  ForbiddenError,
  canAnywhere,
  checkTeamDefaults,
  isHandoffExecution,
  parseTeamDefaults,
  type TeamDefaults,
  type AnyPermission,
  keyLast4,
  hostsOverCeiling,
  approvalRuleProblem,
  budgetFloorDeleteProblem,
  budgetFloorGuestProblem, budgetFloorMoveProblem,
  unitImageProblem,
  listValue,
  normalizeSandboxFiles,
  unitEgressCeiling,
  unitProviderProblem,
  usesAgent,
  urlOverCeiling,
  type SandboxFile,
  MAX_REQUIRED_APPROVALS,
  mentionedPeople,
  notificationRecipients,
  revisionNotes,
  addedSteps,
  afterClosePending,
  awaitingAfterClose,
  planRestack,
  prList,
  STACK_BLUEPRINTS,
  stackItemFromRow,
  type StackItem,
  parseBlueprint,
  REPO_BLUEPRINT_PREFIX,
  type Blueprint,
  SERVER_NAME,
  CODE_SEARCH_SERVER,
  toolCallKey,
  imageProblem,
  imageRegistries, generateSigningKey, signingKeyFingerprint, type CodeHostKind, type CodeHostTerms, changeRef, codeHostTerms, isBitbucket, isRepoPath, repoPathHint, storedWorkspaceCodeHost, providerKindLabel, cloudEndpoint, checkBranchPattern, providerNeedsSecret, type ProviderShape, fallbackGaps, fallbackGapSentence, MAX_CI_FIXES, parseIgnoredChecks, parseReviewCap, reviewCapLabel, isRestackMode, RESTACK_MODE_LABELS, isIssueStarters, ISSUE_STARTERS_LABELS, effectiveIssueStarters, parseWorkspacePaths, parseSubmoduleRepos, checkPushFork, FORK_HOST_KINDS, MAX_LINKED_WORKSPACES, changeOf, stepsOfLeg, stepsOutside, withSteps, isSeverity, MAX_REVIEW_COMMENTS, reviewLimits, type ReviewConfig, type Severity, checkWorkspaceWork, GUEST_LEVEL_LABELS, isGuestLevel, parsePathScopes, describeScopes, type GuestLevel, heldSentence, parseScopeRetention, RETENTION_INFO, SCOPED_RETENTION_KINDS, scopeRetentionLabel } from "@gustwork/core";
import {
  budgets,
  carryThread,
  claimQuestion,
  businessUnits,
  comments,
  defaultEnvironmentId,
  deployments,
  docSources,
  encryptSecret,
  slackWebhookProblem,
  openSecret,
  readStoredSecret,
  sealSecret,
  environments,
  environmentFiles,
  mcpServers,
  messages,
  planReviews,
  notifySession,
  organizations,
  planVersions,
  plans,
  providers,
  pullRequests,
  queueAnswer,
  requestReviews,
  runEvents,
  runs,
  sandboxSessions,
  sessionOfPlanVersion,
  sessions,
  stackItems,
  takeovers,
  startNextTurn as dispatchTurn,
  activeSessionRuns,
  deleteSessionData,
  sessionHold,
  workspaceHold,
  teamMembers,
  teams,
  users,
  workspaceBlueprints,
  workspaces,
  workspaceGuests,
  type QueuedRequest,
  isHosted,
  loadTeamAccess,
  releaseHeldHandoffs,
  startHeldHandoff,
  closeMonth,
  isMonth,
  monthOf,
  reopenMonth,
} from "@gustwork/db";
import { DEFAULT_ALLOWED_HOSTS, normalizeAllowlist } from "@gustwork/egress/allowlist";
import { allowedHostsProblem, tenantUrlProblem } from "@gustwork/egress/guard";
import { presetsAdded } from "@gustwork/egress/presets";
import { notify as record, resolveNotifications, type NotifyInput } from "@gustwork/notify/inbox";
import { formatPrices, parsePrices } from "@gustwork/gateway/pricing";
import { and, asc, count, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { authorizeUrl, OAUTH_DOC_KINDS, revokeCredentials, type OAuthDocKind } from "@gustwork/docs-connectors/oauth";
import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { assertWorkspace, isUuid, workspaceOfComment, workspaceOfPlan, workspaceOfPlanVersion, workspaceOfRun, workspacePeople, workspaceOfSession, type WorkspaceRow } from "@/lib/access";
import { approvalState, members, ruleFor, ruleInputs } from "@/lib/approvals";
import { redaction } from "@/lib/redaction";
import { installCaps } from "@/lib/run-cap";
import { audit, withAudit } from "@/lib/audit";
import { authorize, authorizeAnywhere, currentUser, enforce, enforceIn, organization, type CurrentUser } from "@/lib/auth";
import { organizationBranchPattern, runBranch } from "@/lib/branches";
import { db } from "@/lib/db";
import { assertConnected, codeHostKinds, hostTerms, onHostOf, repoOnOtherHost, workspaceHostKind } from "@/lib/code-host";
import { assertRepoReachable } from "@/lib/github";
import { accessChange, assertRepoUsable } from "@/lib/units";
import { visibleWorkspaces } from "@/lib/cli";
import { assertNotManagedByRule } from "@/lib/ownership";
import { assertBaseBranch, hostDefaultBranch, suggestBranches } from "@/lib/base-branch";
import { addGitLabWebhooks } from "@/lib/gitlab-webhooks";
import { addBitbucketWebhooks } from "@/lib/bitbucket-webhooks";
import { addAzureDevOpsWebhooks } from "@/lib/azure-devops-webhooks";
import { blueprintLabel, isLive } from "@/lib/labels";
import { parseModel } from "@/lib/models";
import { enabledProviders, modelOptions, orgPolicy, runTarget, teamAccess, teamDefaultsOf } from "@/lib/policy";
import { enqueueBlueprintSync, enqueueDocsSync, enqueueDoctorAfterChange, enqueueReadiness, enqueueRun } from "@/lib/queue";
import { latestReadiness } from "@/lib/readiness";
import { docsOAuthApp, docsRedirectUri, DOCS_OAUTH_COOKIE, newState, OAUTH_CALLBACK_PATH, type DocsOAuthPending } from "@/lib/docs-oauth";
import { baseUrl } from "@/lib/sign-in";
import { githubLinkAvailable } from "@/lib/sign-in-options";
import { reviewerChoices, reviewersFor } from "@/lib/reviewers";
import {
  answerQuestionFor,
  askAboutPassageFor,
  cancelRunFor,
  continueStack,
  handOffFor,
  runBaseOf,
  loadVersion,
  notifySafely,
  permissionForUse,
  queueMessage,
  sendMessageFor,
  stackOf,
  stackOwner,
  startSessionFor,
  type AnswerResult,
  type Mode,
  type StartMode,
} from "@/lib/work";
import { addressFeedbackFor } from "@/lib/feedback";
import { listProviderModels } from "@/lib/provider-models";
import { assertUsableSecret, providerFromForm, secretName, settingsView, storesSecret, testModel } from "@/lib/provider-input";
import { type ActionResult, attempt, UserError } from "@/lib/result";
import { sealInput, typedSecret } from "@/lib/secret-input";
import { assertSecretStaysHome } from "@/lib/secret-origin";

export type { AnswerResult };

const field = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();
const required = (fd: FormData, k: string) => {
  const v = field(fd, k);
  if (!v) throw new Error(`${k} is required`);
  return v;
};
const sessionPath = (workspaceId: string, sessionId: string) => `/w/${workspaceId}/s/${sessionId}`;

/*
 * Every exported action checks permissions on the server before it reads input
 * or writes anything (docs/permissions.md). The UI also disables controls, but
 * that is only a convenience. app/actions.test.ts fails if an action skips this.
 *
 * Anything inside a workspace also checks the person may see that workspace
 * (it belongs to one of their teams, or they manage workspaces), and every
 * write records who did it.
 *
 * Settings a business unit may own (workspaces, models, tools, environments, team budgets;
 * docs/business-units.md) start with `authorizeAnywhere`, which lets a unit admin in, and then
 * call `enforceIn` with the owner as soon as it is known, before anything is written: a unit
 * admin changes only what their own unit owns. The same test calls every action as one.
 *
 * Sensitive actions (settings, hand-offs, cancellations) also write an audit
 * event in the same transaction as the change (docs/audit-log.md). The same
 * test fails if a new action doesn't say whether it is audited.
 */

// ── Workspaces ──────────────────────────────────────────────────────────────

/** The team a form names, checked to be in the actor's organization. Empty means no team (admins only). */
async function teamFromForm(actor: CurrentUser, fd: FormData) {
  const teamId = field(fd, "teamId");
  if (!teamId) return null;
  const [t] = isUuid(teamId) ? await db.select({ id: teams.id }).from(teams).where(and(eq(teams.id, teamId), eq(teams.organizationId, actor.organizationId))) : [];
  if (!t) throw new Error("team not found");
  return t.id;
}

/** For workspace settings: the workspace, once the person is known to manage it (their role, or as an admin of its team's business unit). */
async function managedWorkspace(workspaceId: string) {
  const actor = await authorizeAnywhere("manage_workspaces");
  const ws = await assertWorkspace(actor, workspaceId);
  await enforceIn(actor, "manage_workspaces", { teamId: ws.teamId });
  return { actor, ws };
}

export async function createWorkspace(fd: FormData) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_workspaces");
    // A business unit's admin creates workspaces for the unit's teams only; one without a team is the organization's.
    const teamId = await teamFromForm(actor, fd);
    await enforceIn(actor, "manage_workspaces", { teamId });
    // The setup checklist sends "owner/name|branch" from the list of repositories the App can reach.
    const [picked, pickedBranch] = field(fd, "pick").split("|");
    if (picked) {
      fd.set("repo", picked);
      if (!field(fd, "baseBranch") && pickedBranch) fd.set("baseBranch", pickedBranch);
    }
    const repo = required(fd, "repo");
    // With several code hosts (gustwork#212) the form says which; otherwise the install's one.
    const hosts = await codeHostKinds();
    const host = formCodeHost(fd, hosts);
    if (!isRepoPath(host, repo)) throw new UserError(`Enter the repository as ${repoPathHint(host)}.`, "repo");
    // The same path on two hosts would share one pull request record per number (gustwork#212): refused for now.
    const elsewhere = hosts.length > 1 ? await repoOnOtherHost(repo, host) : null;
    if (elsewhere) {
      throw new UserError(`A workspace on ${codeHostTerms(elsewhere).name} already uses ${repo}. Gustwork can't yet tell two repositories with the same path apart on two code hosts.`, "repo");
    }
    // Hosted: only a repository one of this organization's own GitHub App installations covers (HALL-50).
    if (host === "github") await assertRepoReachable(repo);
    // Another business unit's repository, or one the organization doesn't share with the team's unit (gustwork#186).
    await assertRepoUsable(repo, teamId, "repo");
    // The base branch (gustwork#207): what was typed, else the repository's default branch on the host
    // (master, trunk, develop...). A branch the host doesn't have is refused here, not at the first clone.
    const baseBranch = field(fd, "baseBranch") || (await hostDefaultBranch(repo, host)) || "main";
    await assertBaseBranch(repo, baseBranch, "baseBranch", host);
    // GitLab, Bitbucket and Azure DevOps have no install-wide webhook: each project or repository gets Gustwork's own (lib/gitlab-webhooks.ts, lib/bitbucket-webhooks.ts, lib/azure-devops-webhooks.ts).
    const base = host === "github" ? "" : (await organization()).baseUrl || process.env.GUSTWORK_URL || "";
    const hooks = host === "gitlab" ? await addGitLabWebhooks([repo], base) : isBitbucket(host) ? await addBitbucketWebhooks([repo], base) : host === "azure-devops" ? await addAzureDevOpsWebhooks([repo], base) : null;
    const ws = await withAudit(
      actor,
      async (tx) =>
        (await tx.insert(workspaces).values({ name: field(fd, "name") || repo, repo, codeHost: storedWorkspaceCodeHost(host, hosts), baseBranch, teamId, autoReview: parseAutoReviewMode(field(fd, "autoReview")), createdBy: actor.id }).returning())[0]!,
      (ws) => ({ action: "workspace.created", target: { type: "workspace", id: ws.id, name: ws.name }, data: { repo: ws.repo, ...(ws.codeHost ? { codeHost: ws.codeHost } : {}), baseBranch: ws.baseBranch, teamId, autoReview: ws.autoReview } }),
    );
    await enqueueBlueprintSync(ws.id);
    // The setup checklist creates the workspace and stays on the checklist, where its readiness report shows.
    if (field(fd, "next") === "/admin/setup") {
      await enqueueReadiness(ws.id);
      revalidatePath("/", "layout");
      redirect(hooks?.failed.length ? `/admin/setup?error=${encodeURIComponent(webhookNote(hooks.reason, host))}#workspace` : "/admin/setup#workspace");
    }
    // Anywhere else the workspace opens, and says there what it is missing: without the webhook nothing would.
    redirect(hooks?.cause ? `/w/${ws.id}?webhook=${hooks.cause}` : `/w/${ws.id}`);
  });
}

/** The code host a form chose (`codeHost`), one of the install's; the default when it names none. */
function formCodeHost(fd: FormData, hosts: readonly CodeHostKind[]): CodeHostKind {
  const chosen = field(fd, "codeHost");
  if (!chosen) return hosts[0]!;
  const found = hosts.find((k) => k === chosen);
  if (!found) throw new UserError("Choose one of the code hosts this install is connected to.", "codeHost");
  return found;
}

const webhookNote = (reason: string, host: CodeHostKind) =>
  (host === "azure-devops"
    ? `The workspace was created, but Gustwork couldn't add its service hooks to the project, so pull requests aren't reviewed automatically and work items don't start work: ${reason}`
    : `The workspace was created, but Gustwork couldn't add its webhook to the ${host === "gitlab" ? "project" : "repository"}, so ${codeHostTerms(host).changes} aren't reviewed automatically and issues don't start work: ${reason}`
  ).slice(0, 300);

/** Moves a workspace to another team. Its sessions, plans and runs move with it. */
export async function setWorkspaceTeam(workspaceId: string, fd: FormData) {
  return attempt(async () => {
    const { actor, ws } = await managedWorkspace(workspaceId);
    const teamId = await teamFromForm(actor, fd);
    await enforceIn(actor, "manage_workspaces", { teamId });
    if (teamId !== ws.teamId) await assertNotManagedByRule(ws, "teamId");
    // The repository stays: the new team must be allowed to use it (gustwork#186).
    if (teamId !== ws.teamId) await assertRepoUsable(ws.repo, teamId, "teamId");
    // So do its submodule repositories: each is one the workspace's runs can read (gustwork#208).
    if (teamId !== ws.teamId) for (const repo of ws.submoduleRepos ?? []) await assertRepoUsable(repo, teamId, "teamId");
    // And the fork its runs push to, which they may also fetch (gustwork#213).
    if (teamId !== ws.teamId && ws.pushFork) await assertRepoUsable(ws.pushFork, teamId, "teamId");
    if (teamId !== ws.teamId) await assertBudgetFloorsHeld(actor, ws.teamId, teamId);
    const [next] = teamId ? await db.select({ name: teams.name }).from(teams).where(eq(teams.id, teamId)) : [];
    const changes = diffFields({ Team: ws.teamName ?? null }, { Team: next?.name ?? null });
    await withAudit(
      actor,
      (tx) => tx.update(workspaces).set({ teamId }).where(eq(workspaces.id, ws.id)),
      // Saved unchanged: nothing to record.
      () => (teamId === ws.teamId ? null : { action: "workspace.team_changed", target: { type: "workspace", id: ws.id, name: ws.name }, changes }),
    );
    revalidatePath("/", "layout");
  });
}

// ── Guest teams (gustwork#221) ─────────────────────────────────────────────

/** The guest team a form names: in the organization, not the workspace's own team, and one the actor may manage. */
async function guestTeamFromForm(actor: CurrentUser, ws: WorkspaceRow, fd: FormData) {
  const teamId = await teamFromForm(actor, fd);
  if (!teamId) throw new UserError("Choose a team.", "teamId");
  if (teamId === ws.teamId) throw new UserError(`${ws.teamName ?? "That team"} owns this workspace already.`, "teamId");
  // A business unit's admin adds only their own unit's teams.
  await enforceIn(actor, "manage_workspaces", { teamId });
  const [t] = await db.select({ id: teams.id, name: teams.name }).from(teams).where(eq(teams.id, teamId));
  return t!;
}

function guestForm(fd: FormData) {
  const level = field(fd, "level") || "view";
  if (!isGuestLevel(level)) throw new UserError("Choose View or Plan and hand off.", "level");
  const parsed = parsePathScopes(field(fd, "paths"));
  if ("error" in parsed) throw new UserError(parsed.error, "paths");
  return { level, paths: parsed.scopes };
}

const guestAudit = (team: string, g: { level: GuestLevel; paths: readonly string[] }) => ({ team, level: GUEST_LEVEL_LABELS[g.level], paths: g.paths.length ? describeScopes(g.paths) : "Whole repository" });

/** "Add guest team": its members see the workspace; at Plan and hand off they may also start work, billed to their team. */
export async function addWorkspaceGuest(workspaceId: string, fd: FormData) {
  return attempt(async () => {
    const { actor, ws } = await managedWorkspace(workspaceId);
    const team = await guestTeamFromForm(actor, ws, fd);
    const g = guestForm(fd);
    if (ws.guests.some((x) => x.teamId === team.id)) throw new UserError(`${team.name} is a guest team here already.`, "teamId");
    // Its runs check out and push this repository under the guest team's own Access (gustwork#186).
    await assertRepoUsable(ws.repo, team.id, "teamId");
    if (g.level === "hand_off") await assertBudgetFloorsHeld(actor, ws.teamId, team.id, "guest");
    await withAudit(
      actor,
      (tx) => tx.insert(workspaceGuests).values({ workspaceId: ws.id, teamId: team.id, level: g.level, paths: g.paths, addedBy: actor.id }),
      { action: "workspace.guest_added", target: { type: "workspace", id: ws.id, name: ws.name }, data: guestAudit(team.name, g) },
    );
    revalidatePath("/", "layout");
  });
}

/** Change a guest team's level or paths. Runs already started keep the paths they were given. */
export async function updateWorkspaceGuest(workspaceId: string, teamId: string, fd: FormData) {
  return attempt(async () => {
    const { actor, ws } = await managedWorkspace(workspaceId);
    const before = ws.guests.find((x) => x.teamId === teamId);
    if (!before) throw new Error("guest team not found");
    await enforceIn(actor, "manage_workspaces", { teamId });
    const g = guestForm(fd);
    if (g.level === "hand_off" && before.level !== "hand_off") await assertBudgetFloorsHeld(actor, ws.teamId, teamId, "guest");
    const changes = diffFields(
      { Level: GUEST_LEVEL_LABELS[before.level], Paths: before.paths.length ? describeScopes(before.paths) : "Whole repository" },
      { Level: GUEST_LEVEL_LABELS[g.level], Paths: g.paths.length ? describeScopes(g.paths) : "Whole repository" },
    );
    await withAudit(
      actor,
      (tx) => tx.update(workspaceGuests).set({ level: g.level, paths: g.paths }).where(and(eq(workspaceGuests.workspaceId, ws.id), eq(workspaceGuests.teamId, teamId))),
      () => (changes.length ? { action: "workspace.guest_changed", target: { type: "workspace", id: ws.id, name: ws.name }, data: guestAudit(before.teamName ?? "", g), changes } : null),
    );
    revalidatePath("/", "layout");
  });
}

/** "Remove": the team's members no longer see the workspace. Its runs already started finish. */
export async function removeWorkspaceGuest(workspaceId: string, teamId: string, _fd?: FormData) {
  return attempt(async () => {
    const { actor, ws } = await managedWorkspace(workspaceId);
    const before = ws.guests.find((x) => x.teamId === teamId);
    if (!before) return;
    await enforceIn(actor, "manage_workspaces", { teamId });
    await withAudit(
      actor,
      (tx) => tx.delete(workspaceGuests).where(and(eq(workspaceGuests.workspaceId, ws.id), eq(workspaceGuests.teamId, teamId))),
      { action: "workspace.guest_removed", target: { type: "workspace", id: ws.id, name: ws.name }, data: guestAudit(before.teamName ?? "", before) },
    );
    revalidatePath("/", "layout");
  });
}

/**
 * Budget floors (gustwork#190): spend follows a workspace's team, so a business unit's admin may move
 * one off a team the organization set a budget on only to a team the organization holds at least as
 * tightly. Someone who manages budgets for the whole organization may move it anywhere. A guest team
 * at "Plan and hand off" is held to the same rule (`as: "guest"`): its runs here are billed to it.
 */
async function assertBudgetFloorsHeld(actor: CurrentUser, from: string | null, to: string | null, as: "move" | "guest" = "move") {
  if (!from || check(actor, "manage_budgets").allowed) return;
  const ids = to ? [from, to] : [from];
  const rows = await db
    .select({ teamId: budgets.teamId, amountUsd: budgets.amountUsd, blocks: budgets.blocks, setByOrganization: budgets.setByOrganization })
    .from(budgets)
    .where(and(eq(budgets.organizationId, actor.organizationId), eq(budgets.scope, "team"), inArray(budgets.teamId, ids)));
  const fromBudgets = rows.filter((b) => b.teamId === from);
  if (!fromBudgets.some((b) => b.setByOrganization)) return;
  const names = await db.select({ id: teams.id, name: teams.name }).from(teams).where(inArray(teams.id, ids));
  const nameOf = (id: string | null) => (id ? (names.find((t) => t.id === id)?.name ?? "the other team") : "no team");
  const problem = (as === "guest" ? budgetFloorGuestProblem : budgetFloorMoveProblem)({ name: nameOf(from), budgets: fromBudgets }, { name: nameOf(to), budgets: rows.filter((b) => b.teamId === to) });
  if (problem) throw new UserError(problem, "teamId");
}

/**
 * The repository's default branch on the code host, for the new-workspace dialog to propose
 * (gustwork#207). Null when it can't be read; refused for anyone who couldn't create that workspace.
 */
export async function repoDefaultBranch(repo: string, teamId: string, codeHost = "") {
  return attempt(async (): Promise<string | null> => {
    const actor = await authorizeAnywhere("manage_workspaces");
    const fd = new FormData();
    fd.set("teamId", teamId);
    fd.set("codeHost", typeof codeHost === "string" ? codeHost : "");
    const team = await teamFromForm(actor, fd);
    await enforceIn(actor, "manage_workspaces", { teamId: team });
    const host = formCodeHost(fd, await codeHostKinds());
    if (typeof repo !== "string" || !isRepoPath(host, repo)) return null;
    if (host === "github") await assertRepoReachable(repo);
    await assertRepoUsable(repo, team, "repo");
    return hostDefaultBranch(repo, host);
  });
}

/** Branches of the workspace's repository to suggest as a base branch, narrowed by what was typed. Empty when the host can't be asked. */
export async function branchSuggestions(workspaceId: string, query: string) {
  return attempt(async (): Promise<string[]> => {
    const ws = await assertWorkspace(await currentUser(), workspaceId);
    return suggestBranches(ws.repo, typeof query === "string" ? query : "", ws);
  });
}

/** Rename a workspace or change its base branch. The repository stays: connect another one as a new workspace. */
export async function updateWorkspace(workspaceId: string, fd: FormData) {
  return attempt(async () => {
    const { actor, ws } = await managedWorkspace(workspaceId);
    const name = field(fd, "name");
    if (!name) throw new UserError("Give the workspace a name.", "name");
    const baseBranch = field(fd, "baseBranch");
    if (!baseBranch || /\s/.test(baseBranch)) throw new UserError("Enter the branch agents start from, like main.", "baseBranch");
    // Asked of the code host only when it changes (gustwork#207): renaming the workspace never waits on the host.
    if (baseBranch !== ws.baseBranch) await assertBaseBranch(ws.repo, baseBranch, "baseBranch", ws);
    // Agent branch names (#183): empty uses the organization's pattern. Runs already started keep their branch and prefix.
    const typedPattern = field(fd, "branchPattern");
    let branchPattern: string | null = null;
    if (typedPattern) {
      const checked = checkBranchPattern(typedPattern, { parentPrefix: (await organizationBranchPattern(ws.organizationId)).prefix, baseBranch });
      if (!checked.ok) throw new UserError(checked.error, "branchPattern");
      branchPattern = typedPattern;
    }
    const changes = diffFields(
      { Name: ws.name, "Base branch": ws.baseBranch, "Agent branch names": ws.branchPattern ?? "Organization's pattern" },
      { Name: name, "Base branch": baseBranch, "Agent branch names": branchPattern ?? "Organization's pattern" },
    );
    await withAudit(
      actor,
      (tx) => tx.update(workspaces).set({ name, baseBranch, branchPattern }).where(eq(workspaces.id, ws.id)),
      // Saved unchanged: nothing to record.
      () => (changes.length ? { action: "workspace.updated", target: { type: "workspace", id: ws.id, name }, changes } : null),
    );
    revalidatePath("/", "layout");
  });
}

/**
 * Deletes a workspace and, through the foreign keys, its sessions, plans, comments and runs.
 * Refused while an agent is working in it, so no run loses its rows (or leaves a sandbox behind) mid-flight.
 */
export async function deleteWorkspace(workspaceId: string, _fd?: FormData) {
  return attempt(async () => {
    const { actor, ws } = await managedWorkspace(workspaceId);
    // The rule would only make it again at the next App sync.
    await assertNotManagedByRule(ws);
    await withAudit(
      actor,
      async (tx) => {
        // Lock the workspace first: inserting a run takes a key-share lock on this row, so a run
        // queued at the same moment either commits before the count below or fails once the row is gone.
        await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, ws.id)).for("update");
        const [active] = await tx
          .select({ n: count() })
          .from(runs)
          .where(and(eq(runs.workspaceId, ws.id), inArray(runs.status, ["queued", "running", "taken_over"])));
        const n = active?.n ?? 0;
        if (n > 0) throw new UserError(`${n === 1 ? "A run is" : `${n} runs are`} still queued or running in this workspace. Wait for ${n === 1 ? "it" : "them"} to finish or cancel ${n === 1 ? "it" : "them"}, then delete the workspace.`);
        // Legal holds (gustwork#223): nothing a hold covers is deleted, the workspace's sessions included.
        const hold = await workspaceHold(tx, actor.organizationId, ws.id);
        if (hold) throw new UserError(heldSentence("This workspace", hold, { details: can(actor, "manage_organization") }));
        await tx.delete(workspaces).where(eq(workspaces.id, ws.id));
      },
      { action: "workspace.deleted", target: { type: "workspace", id: ws.id, name: ws.name }, data: { repo: ws.repo } },
    );
    revalidatePath("/", "layout");
    redirect("/");
  });
}

/**
 * Deletes one session with its messages, plans, comments and runs (gustwork#223, docs/data.md
 * "Deleting a session"), for a conversation that quoted something it shouldn't have. Workspace
 * managers only; refused while a run of it is queued or running, as for a workspace, and while a
 * legal hold covers it. Audited with its title, in the same transaction as the delete.
 */
export async function deleteSession(sessionId: string, _fd?: FormData) {
  return attempt(async () => {
    const workspaceId = await workspaceOfSession(sessionId);
    if (!workspaceId) throw new Error("session not found");
    const { actor, ws } = await managedWorkspace(workspaceId);
    await withAudit(
      actor,
      async (tx) => {
        // Lock the session first: queueing a run takes a key-share lock on this row, so a run queued
        // at the same moment either commits before the count below or fails once the row is gone.
        const [s] = await tx.select({ id: sessions.id, title: sessions.title }).from(sessions).where(eq(sessions.id, sessionId)).for("update");
        if (!s) throw new Error("session not found");
        const n = await activeSessionRuns(tx, sessionId);
        if (n > 0) throw new UserError(`${n === 1 ? "A run is" : `${n} runs are`} still queued or running in this session. Wait for ${n === 1 ? "it" : "them"} to finish or cancel ${n === 1 ? "it" : "them"}, then delete the session.`);
        const hold = await sessionHold(tx, actor.organizationId, sessionId);
        if (hold) throw new UserError(heldSentence("This session", hold, { details: can(actor, "manage_organization") }));
        return { title: s.title, ...(await deleteSessionData(tx, sessionId)) };
      },
      (r) => ({ action: "session.deleted", target: { type: "session", id: sessionId, name: r.title }, data: { workspace: ws.name, messages: r.messages, plans: r.plans, runs: r.runs } }),
    );
    // Anyone with the session open sees it go.
    await notifySession(db, sessionId);
    revalidatePath(`/w/${ws.id}`);
    redirect(`/w/${ws.id}`);
  });
}

/**
 * Workspace settings, "Retention" (gustwork#223): the workspace's own periods, shorter than its
 * business unit's or the organization's (longer only where Admin → Data allows it). Empty follows them.
 */
export async function setWorkspaceRetention(workspaceId: string, fd: FormData) {
  return attempt(async () => {
    const { actor, ws } = await managedWorkspace(workspaceId);
    const [o] = await db.select({ retention: organizations.retention, longer: organizations.retentionScopesLonger }).from(organizations).where(eq(organizations.id, actor.organizationId));
    const { settings, problem } = parseScopeRetention((k) => fd.get(k) as string | null, o?.retention, o?.longer ?? false);
    if (problem) throw new UserError(problem.message, problem.kind);
    const before = ws.retention ?? {};
    const changes = SCOPED_RETENTION_KINDS.filter((k) => before[k] !== settings[k]).map((k) => ({ field: RETENTION_INFO[k].label, before: scopeRetentionLabel(before[k]), after: scopeRetentionLabel(settings[k]) }));
    if (!changes.length) return;
    await withAudit(actor, (tx) => tx.update(workspaces).set({ retention: Object.keys(settings).length ? settings : null }).where(eq(workspaces.id, ws.id)), {
      action: "workspace.retention_changed",
      target: { type: "workspace", id: ws.id, name: ws.name },
      changes,
      data: { retention: settings },
    });
    revalidatePath(`/w/${ws.id}`);
  });
}

/** Workspace settings, "Plan approvals": how many approvals a version needs before hand-off, and who may skip that. */
export async function setApprovalRule(workspaceId: string, fd: FormData) {
  return attempt(async () => {
    const { actor, ws } = await managedWorkspace(workspaceId);
    const raw = field(fd, "requiredApprovals");
    const n = Number(raw);
    if (raw !== "auto" && !(Number.isInteger(n) && n >= 0 && n <= MAX_REQUIRED_APPROVALS)) throw new Error(`required approvals must be automatic or 0 to ${MAX_REQUIRED_APPROVALS}`);
    const next = { requiredApprovals: raw === "auto" ? null : n, authorCanApprove: fd.get("authorCanApprove") === "on", allowApprovalOverride: fd.get("allowApprovalOverride") === "on" };
    // Minimum plan approvals (gustwork#190): a business unit's workspace stays at or above the organization's floor.
    const [team] = ws.teamId ? await db.select({ unitId: teams.unitId }).from(teams).where(eq(teams.id, ws.teamId)) : [];
    const belowFloor = approvalRuleProblem(await orgPolicy(), team?.unitId, next);
    if (belowFloor) throw new UserError(belowFloor.message, belowFloor.field);
    const label = (v: number | null) => (v === null ? "Automatic" : v === 0 ? "None" : String(v));
    const yesNo = (b: boolean) => (b ? "On" : "Off");
    const changes = diffFields(
      { "Required approvals": label(ws.requiredApprovals), "Authors can approve": yesNo(ws.authorCanApprove), "Admins can hand off without approval": yesNo(ws.allowApprovalOverride) },
      { "Required approvals": label(next.requiredApprovals), "Authors can approve": yesNo(next.authorCanApprove), "Admins can hand off without approval": yesNo(next.allowApprovalOverride) },
    );
    // Reviews already under way say "Rule changed to 2 approvals" when what counts changes.
    const ruleChanged = ws.requiredApprovals !== next.requiredApprovals || ws.authorCanApprove !== next.authorCanApprove;
    await withAudit(
      actor,
      (tx) => tx.update(workspaces).set({ ...next, ...(ruleChanged ? { approvalsUpdatedAt: new Date() } : {}) }).where(eq(workspaces.id, ws.id)),
      () => (changes.length ? { action: "workspace.approvals_changed", target: { type: "workspace", id: ws.id, name: ws.name }, changes } : null),
    );
    revalidatePath(`/w/${ws.id}`, "layout");
  });
}

// ── Docs sources ───────────────────────────────────────────────────────────

/** A docs source and its workspace, after checking the person may see that workspace. */
async function docSourceFor(actor: CurrentUser, sourceId: string) {
  if (!isUuid(sourceId)) throw new Error("docs source not found");
  const [source] = await db.select().from(docSources).where(eq(docSources.id, sourceId));
  if (!source) throw new Error("docs source not found");
  return { source, ws: await assertWorkspace(actor, source.workspaceId) };
}

/**
 * Connects a docs folder in a GitHub repository to a workspace. A worker indexes it;
 * research and plan runs in this workspace then search it. Records who connected it.
 */
export async function connectDocsSource(workspaceId: string, fd: FormData) {
  return attempt(async () => {
    const { actor, ws } = await managedWorkspace(workspaceId);
    const config = githubDocsConfig({ repo: required(fd, "repo"), path: field(fd, "path"), ref: field(fd, "ref") });
    await assertRepoUsable(config.repo, ws.teamId, "repo");
    const name = field(fd, "name") || (config.path ? `${config.repo}/${config.path}` : config.repo);
    const source = await withAudit(
      actor,
      async (tx) => (await tx.insert(docSources).values({ workspaceId: ws.id, kind: "github", name, config, connectedBy: actor.id }).returning())[0]!,
      (source) => ({ action: "workspace.docs_connected", target: { type: "workspace", id: ws.id, name: ws.name }, data: { source: source.name, kind: "github", repo: config.repo, path: config.path, ref: config.ref } }),
    );
    await enqueueDocsSync(source.id);
    revalidatePath(`/w/${ws.id}`, "layout");
  });
}

export async function resyncDocsSource(sourceId: string) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_workspaces");
    const { source, ws } = await docSourceFor(actor, sourceId);
    await enforceIn(actor, "manage_workspaces", { teamId: ws.teamId });
    await db.update(docSources).set({ status: "syncing", error: null, errorKind: null }).where(eq(docSources.id, source.id));
    await enqueueDocsSync(source.id);
    revalidatePath(`/w/${ws.id}`, "layout");
  });
}

/**
 * Starts connecting Notion, Confluence or Google Drive: checks the form, then sends the
 * browser to the service to sign in. The callback (api/docs/oauth/callback) creates the
 * source, records `workspace.docs_connected` and queues the first sync.
 */
export async function connectOAuthDocsSource(workspaceId: string, kind: string, fd: FormData) {
  return attempt(async () => {
    const { actor, ws } = await managedWorkspace(workspaceId);
    if (!(OAUTH_DOC_KINDS as readonly string[]).includes(kind)) throw new Error("unknown docs source kind");
    const k = kind as OAuthDocKind;
    const request =
      k === "confluence" ? { spaces: confluenceSpaceKeys(required(fd, "spaces")), site: field(fd, "site") || undefined } : k === "gdrive" ? { folders: gdriveFolderIds(required(fd, "folders")) } : {};
    await beginDocsOAuth({ kind: k, workspaceId: ws.id, userId: actor.id, name: field(fd, "name").slice(0, 200), request });
  });
}

/** Signs in to a Notion, Confluence or Drive source again (an expired or revoked token, missing access). Keeps its index. */
export async function reconnectDocsSource(sourceId: string) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_workspaces");
    const { source, ws } = await docSourceFor(actor, sourceId);
    await enforceIn(actor, "manage_workspaces", { teamId: ws.teamId });
    const s = typedDocSource(source);
    if (s.kind === "github") throw new Error("GitHub folders are read with the Gustwork GitHub App: re-index instead");
    const request = s.kind === "confluence" ? { spaces: s.config.spaces, site: s.config.site } : s.kind === "gdrive" ? { folders: s.config.folders } : {};
    await beginDocsOAuth({ kind: s.kind, workspaceId: ws.id, userId: actor.id, sourceId: s.id, name: s.name, request });
  });
}

/** Remembers the request in an encrypted cookie and sends the browser to the service. */
async function beginDocsOAuth(input: Omit<DocsOAuthPending, "state" | "at">) {
  const setup = docsOAuthApp(input.kind);
  if ("missing" in setup) throw new Error(setup.missing);
  const org = await organization();
  const base = await baseUrl(org);
  const pending: DocsOAuthPending = { ...input, state: newState(), at: Date.now() };
  // SameSite=Lax: the service's redirect back is a top-level GET, which carries it.
  (await cookies()).set(DOCS_OAUTH_COOKIE, encryptSecret(JSON.stringify(pending)), { httpOnly: true, sameSite: "lax", secure: base.startsWith("https://"), path: OAUTH_CALLBACK_PATH, maxAge: 600 });
  redirect(authorizeUrl(input.kind, setup.app, docsRedirectUri(base), pending.state));
}

/**
 * Disconnecting revokes the source's tokens where the service allows it (Google, Notion;
 * Atlassian has no endpoint for it) and deletes the source and, through the foreign key,
 * every page indexed from it.
 */
export async function disconnectDocsSource(sourceId: string) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_workspaces");
    const { source, ws } = await docSourceFor(actor, sourceId);
    await enforceIn(actor, "manage_workspaces", { teamId: ws.teamId });
    let revoked: boolean | null = null;
    if (source.kind !== "github" && source.credentialsEnc) {
      const setup = docsOAuthApp(source.kind);
      try {
        revoked = "app" in setup ? await revokeCredentials(source.kind, setup.app, JSON.parse(await openSecret(db, source.organizationId, source.credentialsEnc)) as DocsCredentials) : false;
      } catch {
        revoked = false;
      }
    }
    await withAudit(
      actor,
      (tx) => tx.delete(docSources).where(eq(docSources.id, source.id)),
      { action: "workspace.docs_disconnected", target: { type: "workspace", id: ws.id, name: ws.name }, data: { source: source.name, kind: source.kind, pages: source.pageCount, ...(revoked === null ? {} : { revoked }) } },
    );
    revalidatePath(`/w/${ws.id}`, "layout");
  });
}

/** What the review settings form calls each threshold; the audit log uses the same words. */
const REVIEW_THRESHOLD_LABEL: Record<Severity, string> = { blocking: "Blocking findings only", should_fix: "Blocking and should-fix findings", nit: "Every finding, nits included" };

/** Which reviewers run on this repository's pull requests, how loud they are, and whether they may request changes. */
export async function updateReviewSettings(workspaceId: string, fd: FormData) {
  return attempt(async () => {
    const { actor, ws } = await managedWorkspace(workspaceId);
    // The organization's reviewers and the workspace's own business unit's; never another unit's (gustwork#220).
    const offered = new Set((await reviewersFor((await teamDefaultsOf(ws.teamId)).unitId)).map((r) => r.name));
    const asked = fd.getAll("reviewers").map(String);
    const reviewers = asked.filter((r) => offered.has(r));
    if (asked.length !== reviewers.length) throw new Error("unknown reviewer");
    // A form without these fields (an older client, the API) keeps what the workspace had.
    const before = reviewLimits(ws.review);
    const threshold = field(fd, "minSeverity");
    if (threshold && !isSeverity(threshold)) throw new UserError("Pick which findings get a line comment", "minSeverity");
    const cap = field(fd, "maxComments");
    const maxComments = cap === "" ? before.maxComments : Number(cap);
    if (!(Number.isInteger(maxComments) && maxComments >= 0 && maxComments <= MAX_REVIEW_COMMENTS)) throw new UserError(`Enter a whole number from 0 to ${MAX_REVIEW_COMMENTS}`, "maxComments");
    const next: ReviewConfig = { reviewers, requestChanges: fd.get("requestChanges") === "on", minSeverity: isSeverity(threshold) ? threshold : before.minSeverity, maxComments };
    const show = (r: ReviewConfig) => ({
      Reviewers: r.reviewers?.length ? r.reviewers.join(", ") : "Blueprint default",
      "Request changes on blocking findings": r.requestChanges ? "On" : "Off",
      "Line comments for": REVIEW_THRESHOLD_LABEL[reviewLimits(r).minSeverity],
      "Line comments per review": String(reviewLimits(r).maxComments),
    });
    const changes = diffFields(show(ws.review), show(next));
    await withAudit(
      actor,
      (tx) => tx.update(workspaces).set({ review: next }).where(eq(workspaces.id, ws.id)),
      () => (changes.length ? { action: "workspace.review_changed", target: { type: "workspace", id: ws.id, name: ws.name }, changes } : null),
    );
    revalidatePath(`/w/${ws.id}`, "layout");
  });
}

const autoReviewLabels = (t: CodeHostTerms): Record<AutoReviewMode, string> => ({ all: `Every ${t.change}`, agent: `Only ${t.changes} from agents`, none: "None" });
const isAutoReviewMode = (v: string): v is AutoReviewMode => (AUTO_REVIEW_MODES as readonly string[]).includes(v);

/** Which pull requests get an automatic review when GitHub reports them (lib/auto-review.ts). */
export async function setAutoReview(workspaceId: string, fd: FormData) {
  return attempt(async () => {
    const { actor, ws } = await managedWorkspace(workspaceId);
    const mode = field(fd, "autoReview");
    const t = await hostTerms(ws);
    if (!isAutoReviewMode(mode)) throw new Error(`pick which ${t.changes} to review`);
    const model = field(fd, "model");
    // Only a model the workspace's team may use. Budgets are checked when a review is queued.
    const { options } = await modelOptions(actor, ws, "review");
    if (model && model !== ws.autoReviewModel && !options.some((o) => o.value === model)) throw new ForbiddenError("This workspace's team can't use that model. Pick another one.");
    const next = { autoReview: mode, autoReviewDrafts: fd.has("drafts"), autoReviewBots: fd.has("bots"), autoReviewModel: model || null };
    const onOff = (b: boolean) => (b ? "On" : "Off");
    const show = (r: typeof next) => ({
      Review: autoReviewLabels(t)[r.autoReview],
      Model: r.autoReviewModel ? (options.find((o) => o.value === r.autoReviewModel)?.label ?? r.autoReviewModel.split("::")[1] ?? r.autoReviewModel) : "First available model",
      "Review drafts": onOff(r.autoReviewDrafts),
      [`Review ${t.changes} from bots`]: onOff(r.autoReviewBots),
    });
    const changes = diffFields(show(ws), show(next));
    await withAudit(
      actor,
      (tx) => tx.update(workspaces).set(next).where(eq(workspaces.id, ws.id)),
      () => (changes.length ? { action: "workspace.auto_review_changed", target: { type: "workspace", id: ws.id, name: ws.name }, changes } : null),
    );
    revalidatePath(`/w/${ws.id}`, "layout");
  });
}

/** Whether runs wait for CI, the cap on CI fix pushes per run (gustwork#196) and the checks the CI loop ignores (gustwork#210): CiSettings in @gustwork/core. */
export async function setCiSettings(workspaceId: string, fd: FormData) {
  return attempt(async () => {
    const { actor, ws } = await managedWorkspace(workspaceId);
    const cap = field(fd, "maxFixes");
    const maxFixes = cap === "" || cap === "none" ? null : Number(cap);
    if (maxFixes !== null && !(Number.isInteger(maxFixes) && maxFixes >= 0 && maxFixes <= MAX_CI_FIXES)) throw new UserError(`Pick a number from 0 to ${MAX_CI_FIXES}, or No limit`, "maxFixes");
    let ciIgnoreChecks: string[];
    try {
      ciIgnoreChecks = parseIgnoredChecks(field(fd, "ignoreChecks"));
    } catch (err) {
      throw new UserError(err instanceof Error ? err.message : String(err), "ignoreChecks");
    }
    const next = { ciWait: !fd.has("dontWait"), ciMaxFixes: maxFixes, ciIgnoreChecks };
    const show = (r: typeof next) => ({
      "Wait for CI": r.ciWait ? "On" : "Off",
      "CI fix pushes per run": r.ciMaxFixes === null ? "No limit" : String(r.ciMaxFixes),
      "Checks to ignore": r.ciIgnoreChecks?.length ? r.ciIgnoreChecks.join(", ") : "None",
    });
    const changes = diffFields(show(ws), show(next));
    await withAudit(
      actor,
      (tx) => tx.update(workspaces).set(next).where(eq(workspaces.id, ws.id)),
      () => (changes.length ? { action: "workspace.ci_changed", target: { type: "workspace", id: ws.id, name: ws.name }, changes } : null),
    );
    revalidatePath(`/w/${ws.id}`, "layout");
  });
}

/**
 * The directories of the repository a workspace covers, whether its clones leave file contents for later (gustwork#206),
 * and the other repositories its submodules may be fetched from (gustwork#208).
 */
export async function setCheckoutSettings(workspaceId: string, fd: FormData) {
  return attempt(async () => {
    const { actor, ws } = await managedWorkspace(workspaceId);
    let paths: string[];
    try {
      paths = parseWorkspacePaths(field(fd, "paths"));
    } catch (err) {
      throw new UserError(err instanceof Error ? err.message : "Enter one directory per line, like services/payments", "paths");
    }
    let submoduleRepos: string[];
    try {
      // The workspace's own repository is always allowed: listing it changes nothing, so it is not stored.
      submoduleRepos = parseSubmoduleRepos(field(fd, "submodules"), await workspaceHostKind(ws)).filter((r) => r.toLowerCase() !== ws.repo.toLowerCase());
    } catch (err) {
      throw new UserError(err instanceof Error ? err.message : "Enter one repository per line", "submodules");
    }
    // Every run of the workspace may read these, so each must be one its team may use, as the workspace's
    // own repository must (gustwork#186). The worker checks again before each run.
    for (const repo of submoduleRepos) await assertRepoUsable(repo, ws.teamId, "submodules");
    const next = { paths, partialClone: fd.has("partial"), submoduleRepos };
    const show = (r: typeof next) => ({
      Directories: r.paths.length ? r.paths.join(", ") : "Whole repository",
      "Download file contents on demand": r.partialClone ? "On" : "Off",
      "Submodule repositories": r.submoduleRepos.length ? r.submoduleRepos.join(", ") : "None",
    });
    const changes = diffFields(show({ paths: ws.paths ?? [], partialClone: ws.partialClone, submoduleRepos: ws.submoduleRepos ?? [] }), show(next));
    await withAudit(
      actor,
      (tx) => tx.update(workspaces).set(next).where(eq(workspaces.id, ws.id)),
      () => (changes.length ? { action: "workspace.checkout_changed", target: { type: "workspace", id: ws.id, name: ws.name }, changes } : null),
    );
    revalidatePath(`/w/${ws.id}`, "layout");
  });
}

/**
 * The workspaces whose repositories a plan written here may also change, and the fork this
 * workspace's runs push to (gustwork#213).
 */
export async function setRepositorySettings(workspaceId: string, fd: FormData) {
  return attempt(async () => {
    const { actor, ws } = await managedWorkspace(workspaceId);
    const kind = await workspaceHostKind(ws);
    // Only workspaces this person may open: a link is no way to reach another team's repository.
    const visible = new Map((await visibleWorkspaces(actor)).map((w) => [w.id, w]));
    const picked = [...new Set(fd.getAll("linked").map(String))].filter((id) => id !== ws.id);
    const kept = (ws.linkedWorkspaces ?? []).filter((id) => !visible.has(id));
    const chosen = picked.flatMap((id) => (visible.has(id) ? [visible.get(id)!] : []));
    if (chosen.length + kept.length > MAX_LINKED_WORKSPACES) throw new UserError(`Link at most ${MAX_LINKED_WORKSPACES} workspaces.`, "linked");
    const twice = chosen.find((w) => w.repo.toLowerCase() === ws.repo.toLowerCase()) ?? chosen.find((w, i) => chosen.some((o, j) => j < i && o.repo.toLowerCase() === w.repo.toLowerCase()));
    if (twice) throw new UserError(`Link one workspace per repository: ${twice.repo} is ${twice.repo.toLowerCase() === ws.repo.toLowerCase() ? "this workspace's own" : "picked twice"}.`, "linked");
    // One change stays on one code host (gustwork#212): its pull requests are linked, and its other
    // repositories read, with this workspace's host connection.
    const here = new Set((await onHostOf(ws, chosen)).map((w) => w.id));
    const elsewhere = chosen.find((w) => !here.has(w.id));
    if (elsewhere) {
      throw new UserError(`${elsewhere.name} (${elsewhere.repo}) is on ${codeHostTerms(await workspaceHostKind(elsewhere)).name}, and this workspace on ${codeHostTerms(kind).name}. Link workspaces on the same code host: one change can't span two yet.`, "linked");
    }
    // Runs of a change here may read these repositories, so each must be one this workspace's team may use (gustwork#186).
    for (const w of chosen) await assertRepoUsable(w.repo, ws.teamId, "linked");
    const typed = field(fd, "fork").trim();
    const problem = checkPushFork(ws.repo, typed);
    if (problem) throw new UserError(problem, "fork");
    if (typed && !FORK_HOST_KINDS.includes(kind)) throw new UserError(`Gustwork can't open ${(await hostTerms(ws)).changes} from a fork on ${codeHostTerms(kind).name} yet.`, "fork");
    // Every run of the workspace may fetch the fork and push to it, so it must be one the workspace's team may
    // use, as its own repository must (gustwork#186). Checked on every save, and by the worker before each run.
    if (typed) await assertRepoUsable(typed, ws.teamId, "fork");
    if (typed && typed.toLowerCase() !== (ws.pushFork ?? "").toLowerCase() && kind === "github") await assertRepoReachable(typed);
    // Links to workspaces this person can't see stay as they are: they could not have picked or dropped them.
    const next = { linkedWorkspaces: [...kept, ...chosen.map((w) => w.id)], pushFork: typed || null };
    const names = async (ids: string[]) => {
      if (!ids.length) return "None";
      const rows = await db.select({ id: workspaces.id, name: workspaces.name, repo: workspaces.repo }).from(workspaces).where(inArray(workspaces.id, ids)).orderBy(asc(workspaces.name));
      return rows.map((w) => `${w.name} (${w.repo})`).join(", ") || "None";
    };
    const changes = diffFields(
      { "Linked workspaces": await names(ws.linkedWorkspaces ?? []), "Push to a fork": ws.pushFork ?? "Off" },
      { "Linked workspaces": await names(next.linkedWorkspaces), "Push to a fork": next.pushFork ?? "Off" },
    );
    await withAudit(
      actor,
      (tx) => tx.update(workspaces).set(next).where(eq(workspaces.id, ws.id)),
      () => (changes.length ? { action: "workspace.repositories_changed", target: { type: "workspace", id: ws.id, name: ws.name }, changes } : null),
    );
    revalidatePath(`/w/${ws.id}`, "layout");
  });
}

/**
 * What a run does with its own draft pull request before a person is asked to look: fix blocking findings
 * once (gustwork#16), and mark it ready once CI passed and Gustwork's review has none (gustwork#204).
 */
export async function setReadySettings(workspaceId: string, fd: FormData) {
  return attempt(async () => {
    const { actor, ws } = await managedWorkspace(workspaceId);
    const next = { fixFindings: fd.has("fixFindings"), readyWhenGreen: fd.has("whenGreen") };
    const show = (r: typeof next) => ({
      "Fix blocking findings once before asking for review": r.fixFindings ? "On" : "Off",
      "Mark ready when CI passes and the review has no blocking findings": r.readyWhenGreen ? "On" : "Off",
    });
    const changes = diffFields(show(ws), show(next));
    await withAudit(
      actor,
      (tx) => tx.update(workspaces).set(next).where(eq(workspaces.id, ws.id)),
      () => (changes.length ? { action: "workspace.ready_changed", target: { type: "workspace", id: ws.id, name: ws.name }, changes } : null),
    );
    revalidatePath(`/w/${ws.id}`, "layout");
  });
}

/**
 * Starts waiting hand-offs that now fit (gustwork#214): after a cap was raised or turned off. The
 * worker does the same every few seconds; this makes it immediate.
 */
async function releaseWaiting() {
  for (const { runId, sessionId } of await releaseHeldHandoffs(db)) {
    await enqueueRun(runId);
    if (sessionId) await notifySession(db, sessionId);
    revalidatePath(`/runs/${runId}`);
  }
}

/**
 * "Open agent pull requests awaiting review" (gustwork#214, docs/access-and-budgets.md): at most this many
 * agent pull requests open and not approved (a stack counts once) before new hand-offs wait. Empty: off,
 * which starts everything waiting here (unless its team's cap still holds it).
 */
export async function setReviewCap(workspaceId: string, fd: FormData) {
  return attempt(async () => {
    const { actor, ws } = await managedWorkspace(workspaceId);
    let reviewCap: number | null;
    try {
      reviewCap = parseReviewCap(field(fd, "reviewCap"));
    } catch (err) {
      throw new UserError(err instanceof Error ? err.message : String(err), "reviewCap");
    }
    const show = (r: { reviewCap: number | null }) => ({ "Open agent pull requests awaiting review": reviewCapLabel(r.reviewCap) });
    const changes = diffFields(show(ws), show({ reviewCap }));
    await withAudit(
      actor,
      (tx) => tx.update(workspaces).set({ reviewCap }).where(eq(workspaces.id, ws.id)),
      () => (changes.length ? { action: "workspace.review_cap_changed", target: { type: "workspace", id: ws.id, name: ws.name }, changes } : null),
    );
    await releaseWaiting();
    revalidatePath(`/w/${ws.id}`, "layout");
  });
}

/**
 * "Start anyway" on a hand-off waiting for review capacity: needs "Start hand-offs over the review cap"
 * and a reason, which goes to the audit log, the run's timeline and the session.
 */
export async function startHandoffAnyway(runId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("hand_off_over_review_cap");
    const ws = await assertWorkspace(actor, await workspaceOfRun(runId));
    const reason = field(fd, "reason").slice(0, 1000);
    if (!reason) throw new UserError("Say why this can't wait.", "reason");
    const [run] = isUuid(runId) ? await db.select({ id: runs.id, blueprint: runs.blueprint }).from(runs).where(eq(runs.id, runId)) : [];
    if (!run) throw new Error("run not found");
    const started = await withAudit(
      actor,
      (tx) => startHeldHandoff(tx, run.id, actor.name, reason),
      (started) =>
        started
          ? { action: "run.review_cap_override", target: { type: "run", id: run.id, name: `the ${blueprintLabel(run.blueprint).toLowerCase()} run` }, data: { reason, workspaceId: ws.id, sessionId: started.sessionId } }
          : null,
    );
    if (!started) throw new Error("This hand-off isn't waiting any more: it started or was cancelled.");
    await enqueueRun(started.id);
    if (started.sessionId) {
      await notifySession(db, started.sessionId);
      revalidatePath(sessionPath(started.workspaceId, started.sessionId));
    }
    revalidatePath(`/runs/${started.id}`);
  });
}

/** How a restack moves the pull requests above a merged one: rebase and force-push, or merge the new base in (gustwork#205). */
export async function setRestackSettings(workspaceId: string, fd: FormData) {
  return attempt(async () => {
    const { actor, ws } = await managedWorkspace(workspaceId);
    const mode = field(fd, "mode");
    if (!isRestackMode(mode)) throw new UserError("Pick how to restack", "mode");
    const next = { restackMode: mode };
    const show = (r: typeof next) => ({ "Restack by": RESTACK_MODE_LABELS[r.restackMode] });
    const changes = diffFields(show(ws), show(next));
    await withAudit(
      actor,
      (tx) => tx.update(workspaces).set(next).where(eq(workspaces.id, ws.id)),
      () => (changes.length ? { action: "workspace.restack_changed", target: { type: "workspace", id: ws.id, name: ws.name }, changes } : null),
    );
    revalidatePath(`/w/${ws.id}`, "layout");
  });
}

/**
 * Who can start work from this workspace's GitHub issues (gustwork#225): the organization's default,
 * anyone GitHub trusts, or only people with a linked Gustwork account. GitHub workspaces only:
 * no other host's accounts can be linked.
 */
export async function setIssueStarters(workspaceId: string, fd: FormData) {
  return attempt(async () => {
    const { actor, ws } = await managedWorkspace(workspaceId);
    const choice = field(fd, "starters");
    if (choice && !isIssueStarters(choice)) throw new UserError("Pick who can start work", "starters");
    if ((await workspaceHostKind(ws)) !== "github") throw new UserError(`This applies to repositories on GitHub. ${ws.name} is on another code host.`, "starters");
    // The page disables the stricter choice where nobody can link (hosted, or an App without a client secret); a posted form gets the same answer. Kept where it is already the choice.
    if (choice === "linked" && ws.issueStarters !== "linked" && !(await githubLinkAvailable({ id: actor.organizationId }))) throw new UserError(`Nobody can link a GitHub account on this Gustwork yet, so this would stop all work from GitHub issues.`, "starters");
    const next = { issueStarters: isIssueStarters(choice) ? choice : null };
    const [org] = await db.select({ issueStarters: organizations.issueStarters }).from(organizations).where(eq(organizations.id, actor.organizationId));
    const show = (r: { issueStarters: string | null }) => ({
      "Who can start work from GitHub issues": isIssueStarters(r.issueStarters) ? ISSUE_STARTERS_LABELS[r.issueStarters] : `Organization's setting (${ISSUE_STARTERS_LABELS[effectiveIssueStarters(null, org?.issueStarters)]})`,
    });
    const changes = diffFields(show(ws), show(next));
    await withAudit(
      actor,
      (tx) => tx.update(workspaces).set(next).where(eq(workspaces.id, ws.id)),
      () => (changes.length ? { action: "workspace.issue_starters_changed", target: { type: "workspace", id: ws.id, name: ws.name }, changes } : null),
    );
    revalidatePath(`/w/${ws.id}`, "layout");
  });
}

const EMAIL = /^[^\s<>@]+@[^\s<>@]+$/;

/** Who agent commits come from, and their co-author and sign-off trailers (docs/commit-identity.md). */
export async function setCommitSettings(workspaceId: string, fd: FormData) {
  return attempt(async () => {
    const { actor, ws } = await managedWorkspace(workspaceId);
    const name = field(fd, "authorName").replace(/[<>\n\r]/g, "").slice(0, 200);
    const email = field(fd, "authorEmail").slice(0, 254);
    if (Boolean(name) !== Boolean(email)) throw new UserError("Enter both a name and an email, or leave both empty for the code host's bot account", name ? "authorEmail" : "authorName");
    if (email && !EMAIL.test(email)) throw new UserError("Enter an email address like bot@example.com", "authorEmail");
    const next = { commitAuthorName: name || null, commitAuthorEmail: email || null, commitCoAuthor: fd.has("coAuthor"), commitSignOff: fd.has("signOff") };
    const onOff = (b: boolean) => (b ? "On" : "Off");
    const show = (r: typeof next) => ({
      Author: r.commitAuthorName ? `${r.commitAuthorName} <${r.commitAuthorEmail}>` : "Code host's bot account",
      "Co-authored-by": onOff(r.commitCoAuthor),
      "Signed-off-by": onOff(r.commitSignOff),
    });
    const changes = diffFields(show(ws), show(next));
    await withAudit(
      actor,
      (tx) => tx.update(workspaces).set(next).where(eq(workspaces.id, ws.id)),
      () => (changes.length ? { action: "workspace.commits_changed", target: { type: "workspace", id: ws.id, name: ws.name }, changes } : null),
    );
    revalidatePath(`/w/${ws.id}`, "layout");
  });
}

/**
 * A new signing key for the workspace's commits. The private key is sealed and only the worker opens
 * it; people see the public key, to add to the bot account. Replaces the key there was.
 */
export async function createCommitSigningKey(workspaceId: string) {
  return attempt(async () => {
    const { actor, ws } = await managedWorkspace(workspaceId);
    const key = generateSigningKey(`gustwork ${ws.repo}`);
    const sealed = await sealSecret(db, ws.organizationId, key.privateKey);
    await withAudit(
      actor,
      (tx) => tx.update(workspaces).set({ commitSigningKeyEnc: sealed, commitSigningPublicKey: key.publicKey }).where(eq(workspaces.id, ws.id)),
      () => ({ action: "workspace.signing_key_created", target: { type: "workspace", id: ws.id, name: ws.name }, data: { fingerprint: signingKeyFingerprint(key.publicKey), replaced: Boolean(ws.commitSigningPublicKey) } }),
    );
    revalidatePath(`/w/${ws.id}`, "layout");
  });
}

/** Stops signing the workspace's commits and deletes the key. */
export async function removeCommitSigningKey(workspaceId: string) {
  return attempt(async () => {
    const { actor, ws } = await managedWorkspace(workspaceId);
    const fingerprint = ws.commitSigningPublicKey ? signingKeyFingerprint(ws.commitSigningPublicKey) : null;
    await withAudit(
      actor,
      (tx) => tx.update(workspaces).set({ commitSigningKeyEnc: null, commitSigningPublicKey: null }).where(eq(workspaces.id, ws.id)),
      () => (fingerprint ? { action: "workspace.signing_key_removed", target: { type: "workspace", id: ws.id, name: ws.name }, data: { fingerprint } } : null),
    );
    revalidatePath(`/w/${ws.id}`, "layout");
  });
}

// ── Sessions & research ────────────────────────────────────────────────────

const parseMode = (fd: FormData): Mode => (field(fd, "mode") === "plan" ? "plan" : "research");
const parseStartMode = (fd: FormData): StartMode => (field(fd, "mode") === "change" ? "change" : parseMode(fd));

export async function startSession(workspaceId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await currentUser();
    const { session } = await startSessionFor(actor, workspaceId, { mode: parseStartMode(fd), question: required(fd, "question"), model: required(fd, "model") });
    redirect(sessionPath(workspaceId, session.id));
  });
}

export async function sendMessage(sessionId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await currentUser();
    const { session } = await sendMessageFor(actor, sessionId, { mode: parseMode(fd), question: required(fd, "question"), model: required(fd, "model") });
    revalidatePath(sessionPath(session.workspaceId, sessionId));
  });
}

/** Still waiting, and an ordinary message: a queued plan revision or answer is a turn of its own and can't be changed or taken back. */
const editableInQueue = sql`${messages.status} = 'queued' and ${messages.meta}->'queued'->>'prompt' is null`;

/** A queued message, after checking `actor` may see its workspace. */
async function queuedMessage(actor: CurrentUser, messageId: string) {
  const [m] = isUuid(messageId) ? await db.select({ sessionId: messages.sessionId }).from(messages).where(eq(messages.id, messageId)) : [];
  if (!m) throw new Error("This message was already sent to the agent.");
  const ws = await assertWorkspace(actor, await workspaceOfSession(m.sessionId));
  return { sessionId: m.sessionId, ws };
}

/** Change a message that is still waiting for the agent. Only its author can, and only until it is sent. */
export async function editQueuedMessage(messageId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("start_sessions");
    const content = required(fd, "question");
    const { sessionId, ws } = await queuedMessage(actor, messageId);
    const [m] = await db
      .update(messages)
      .set({ content: (await redaction()).text(content) })
      .where(and(eq(messages.id, messageId), eq(messages.authorId, actor.id), editableInQueue))
      .returning({ id: messages.id });
    if (!m) throw new Error("This message was already sent to the agent.");
    await notifySession(db, sessionId);
    revalidatePath(sessionPath(ws.id, sessionId));
  });
}

/** Take back a message that is still waiting for the agent. Only its author can. */
export async function removeQueuedMessage(messageId: string) {
  return attempt(async () => {
    const actor = await authorize("start_sessions");
    const { sessionId, ws } = await queuedMessage(actor, messageId);
    const [m] = await db
      .delete(messages)
      .where(and(eq(messages.id, messageId), eq(messages.authorId, actor.id), editableInQueue))
      .returning({ id: messages.id });
    if (!m) throw new Error("This message was already sent to the agent.");
    await notifySession(db, sessionId);
    revalidatePath(sessionPath(ws.id, sessionId));
  });
}

/** "Annotate": ask the agent about one passage of the plan. */
export async function askAboutPassage(sessionId: string, quote: string, question: string, modelValue: string) {
  return attempt(async () => {
    const s = await askAboutPassageFor(await currentUser(), sessionId, quote, question, modelValue);
    if (s) revalidatePath(sessionPath(s.workspaceId, sessionId));
  });
}

/**
 * Answer a question the agent asked mid-run (lib/work.ts). The first answer wins. A second one
 * is not sent; the page keeps its text as a draft.
 */
export async function answerQuestion(messageId: string, fd: FormData): Promise<ActionResult<AnswerResult>> {
  return attempt(async () => {
    const actor = await authorize("start_sessions");
    const r = await answerQuestionFor(actor, messageId, { text: field(fd, "answer"), decision: field(fd, "decision") === "approve" ? "approve" : "deny" });
    if (!r.ok) return r;
    revalidatePath(sessionPath(r.workspaceId, r.sessionId));
    return { ok: true };
  });
}

// ── Plans ──────────────────────────────────────────────────────────────────

const MAX_QUOTE = 500;
const MAX_BODY = 10_000;

const cleanBody = (body: string) => {
  const b = body.trim();
  if (b.length > MAX_BODY) throw new Error(`Comments can be at most ${MAX_BODY} characters.`);
  return b;
};

/** A thread's first comment, after checking `actor` may see its workspace. */
async function loadThread(actor: CurrentUser, threadId: string) {
  const ws = await assertWorkspace(actor, await workspaceOfComment(threadId));
  const [root] = await db.select().from(comments).where(and(eq(comments.id, threadId), isNull(comments.parentId)));
  if (!root) throw new Error("thread not found");
  return { root, ws };
}

/** Who may be mentioned in, and notified about, a workspace's threads. */
async function audience(ws: WorkspaceRow) {
  const people = await workspacePeople(ws);
  return { people, ids: new Set(people.map((p) => p.id)) };
}

/** A notification problem never fails the action that caused it. */
/** Records one inbox event (and its email and Slack sends; docs/notifications.md). `to` is filtered to people who can open the workspace. */
const tell = (input: NotifyInput) => notifySafely(() => record(db, input));

/**
 * Tells the people a comment mentions, the thread's author about a reply, and, for a
 * new thread, whoever wrote that plan version. Only people who can open the workspace:
 * a notification shows the plan's title and an excerpt.
 */
async function notify(
  actor: CurrentUser,
  ws: WorkspaceRow,
  comment: typeof comments.$inferSelect,
  root: typeof comments.$inferSelect | null,
  mentioned: string[],
  canSee: Set<string>,
  opts: { newThread?: boolean } = {},
) {
  const [v] = await db.select().from(planVersions).where(eq(planVersions.id, comment.planVersionId));
  const [plan] = v ? await db.select().from(plans).where(eq(plans.id, v.planId)) : [];
  const [s] = plan ? await db.select().from(sessions).where(eq(sessions.id, plan.sessionId)) : [];
  if (!v || !plan || !s) return;
  const recipients = notificationRecipients({ writer: actor.id, mentioned, threadAuthor: root?.authorId, canSee });
  const author = opts.newThread && v.createdBy && v.createdBy !== actor.id && canSee.has(v.createdBy) && !recipients.some((r) => r.userId === v.createdBy) ? v.createdBy : null;
  if (!recipients.length && !author) return;
  const threadId = root?.id ?? comment.id;
  const where = `Version ${v.version} of "${plan.title}"`;
  const base = {
    actorId: actor.id,
    workspaceId: ws.id,
    sessionId: s.id,
    runId: null,
    commentId: comment.id,
    title: s.title,
    body: comment.kind === "strike" ? `"${comment.quote.slice(0, 200)}"` : comment.body.slice(0, 500),
    href: `${sessionPath(s.workspaceId, s.id)}?plan=${plan.id}&thread=${threadId}`,
  };
  const mentions = recipients.filter((r) => r.reason === "mentioned").map((r) => r.userId);
  const replies = recipients.filter((r) => r.reason === "replied").map((r) => r.userId);
  if (mentions.length) await tell({ ...base, event: "mention", to: mentions, latest: `${actor.name} mentioned you on ${where}` });
  if (replies.length) await tell({ ...base, event: "reply", to: replies, latest: `${actor.name} replied to your thread on ${where}` });
  if (author) {
    const latest = comment.kind === "strike" ? `${actor.name} struck a passage in ${where}` : `${actor.name} commented on ${where}`;
    await tell({ ...base, event: "plan_comment", to: [author], latest });
  }
}

/**
 * Brings a thread that is open again on an older version onto the plan's latest version,
 * re-anchored, so it shows there, goes to the agent with the next revision and keeps being
 * carried over. A thread whose passage is gone is marked outdated and stays where it is
 * (the latest version still lists it).
 */
async function bringToLatest(root: typeof comments.$inferSelect) {
  if (root.anchor === "outdated") return;
  const [from] = await db.select().from(planVersions).where(eq(planVersions.id, root.planVersionId));
  if (!from) return;
  const [latest] = await db.select().from(planVersions).where(eq(planVersions.planId, from.planId)).orderBy(desc(planVersions.version)).limit(1);
  if (!latest || latest.id === from.id) return;
  await db.transaction((tx) => carryThread(tx, root, from, latest));
}

/** Threads show up live for everyone reading the plan. */
async function threadsChanged(planVersionId: string) {
  const sessionId = await sessionOfPlanVersion(db, planVersionId);
  if (sessionId) await notifySession(db, sessionId);
  revalidatePath("/", "layout");
}

/** Starts a thread on a passage of a plan version. Returns the new thread's id. */
export async function addComment(planVersionId: string, quote: string, body: string) {
  return attempt(async () => {
    const actor = await authorize("comment");
    const ws = await assertWorkspace(actor, await workspaceOfPlanVersion(planVersionId));
    const text = cleanBody(body);
    if (!text || !quote.trim()) return null;
    const { people, ids } = await audience(ws);
    const mentions = mentionedPeople(text, people).map((p) => p.id);
    const [c] = await db
      .insert(comments)
      .values({ planVersionId, kind: "comment", quote: quote.slice(0, MAX_QUOTE), body: text, author: actor.name, authorId: actor.id, mentions })
      .returning();
    if (c) await notify(actor, ws, c, null, mentions, ids, { newThread: true });
    await threadsChanged(planVersionId);
    return c?.id ?? null;
  });
}

/** "Strike": a thread suggesting the passage be removed or rewritten. */
export async function addStrike(planVersionId: string, quote: string) {
  return attempt(async () => {
    const actor = await authorize("comment");
    const ws = await assertWorkspace(actor, await workspaceOfPlanVersion(planVersionId));
    if (!quote.trim()) return null;
    const [c] = await db.insert(comments).values({ planVersionId, kind: "strike", quote: quote.slice(0, MAX_QUOTE), body: "", author: actor.name, authorId: actor.id }).returning();
    if (c) await notify(actor, ws, c, null, [], (await audience(ws)).ids, { newThread: true });
    await threadsChanged(planVersionId);
    return c?.id ?? null;
  });
}

/** Replies to a thread. Replying to a resolved thread reopens it (and brings it to the latest version). */
export async function replyToThread(threadId: string, body: string) {
  return attempt(async () => {
    const actor = await authorize("comment");
    const { root, ws } = await loadThread(actor, threadId);
    const text = cleanBody(body);
    if (!text) return null;
    const { people, ids } = await audience(ws);
    const mentions = mentionedPeople(text, people).map((p) => p.id);
    const [c] = await db
      .insert(comments)
      .values({ planVersionId: root.planVersionId, parentId: root.id, kind: "comment", quote: root.quote, body: text, author: actor.name, authorId: actor.id, mentions })
      .returning();
    if (root.resolved) {
      await db.update(comments).set({ resolved: false, resolvedBy: null, resolvedAt: null }).where(eq(comments.id, root.id));
      await bringToLatest(root);
    }
    if (c) await notify(actor, ws, c, root, mentions, ids);
    await threadsChanged(root.planVersionId);
    return c?.id ?? null;
  });
}

/** Your own comments only. New mentions are notified; people already mentioned are not notified again. */
export async function editComment(commentId: string, body: string) {
  return attempt(async () => {
    const actor = await authorize("comment");
    const ws = await assertWorkspace(actor, await workspaceOfComment(commentId));
    const text = cleanBody(body);
    const [c] = await db.select().from(comments).where(eq(comments.id, commentId));
    if (!c || c.deletedAt) throw new Error("comment not found");
    if (c.authorId !== actor.id) throw new ForbiddenError("You can only edit your own comments.");
    if (!text && c.kind !== "strike") throw new Error("A comment can't be empty. Delete it instead.");
    const { people, ids } = await audience(ws);
    const mentions = mentionedPeople(text, people).map((p) => p.id);
    const [updated] = await db.update(comments).set({ body: text, mentions, editedAt: new Date() }).where(eq(comments.id, c.id)).returning();
    const [root] = c.parentId ? await db.select().from(comments).where(eq(comments.id, c.parentId)) : [c];
    // Only new mentions; an edit is not a new reply, so the thread's author isn't notified again.
    if (updated) await notify(actor, ws, updated, root ? { ...root, authorId: null } : null, mentions.filter((id) => !c.mentions.includes(id)), ids);
    await threadsChanged(c.planVersionId);
  });
}

/** Your own comments only. A thread's first comment with replies stays as "Comment deleted". */
export async function deleteComment(commentId: string) {
  return attempt(async () => {
    const actor = await authorize("comment");
    await assertWorkspace(actor, await workspaceOfComment(commentId));
    const [c] = await db.select().from(comments).where(eq(comments.id, commentId));
    if (!c || c.deletedAt) return;
    if (c.authorId !== actor.id) throw new ForbiddenError("You can only delete your own comments.");
    const [reply] = c.parentId ? [] : await db.select({ id: comments.id }).from(comments).where(eq(comments.parentId, c.id)).limit(1);
    if (reply) await db.update(comments).set({ body: "", mentions: [], deletedAt: new Date() }).where(eq(comments.id, c.id));
    else await db.delete(comments).where(eq(comments.id, c.id));
    await threadsChanged(c.planVersionId);
  });
}

/** Resolve or reopen a thread. Reopening one left on an older version brings it to the latest. */
export async function setThreadResolved(threadId: string, resolved: boolean) {
  return attempt(async () => {
    const actor = await authorize("comment");
    const { root } = await loadThread(actor, threadId);
    await db
      .update(comments)
      .set(resolved ? { resolved: true, resolvedBy: actor.id, resolvedAt: new Date() } : { resolved: false, resolvedBy: null, resolvedAt: null })
      .where(eq(comments.id, root.id));
    if (!resolved) await bringToLatest(root);
    await threadsChanged(root.planVersionId);
  });
}

/**
 * Sends the current plan plus every open thread (with its replies) back to the planning
 * agent; the result is the next version. Threads stay open: they move to the new version,
 * where the agent replies "Addressed in Version N" and people resolve them.
 */
export async function revisePlan(planId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("write_plans");
    const ws = await assertWorkspace(actor, await workspaceOfPlan(planId));
    const [plan] = await db.select().from(plans).where(eq(plans.id, planId));
    if (!plan) throw new Error("plan not found");
    const [s] = await db.select().from(sessions).where(eq(sessions.id, plan.sessionId));
    const [latest] = await db.select().from(planVersions).where(eq(planVersions.planId, planId)).orderBy(desc(planVersions.version)).limit(1);
    if (!s || !latest) throw new Error("plan has no versions");
    const all = await db.select().from(comments).where(eq(comments.planVersionId, latest.id)).orderBy(asc(comments.createdAt));
    const open = all.filter((c) => !c.parentId && !c.resolved && c.anchor !== "outdated");
    const notes = revisionNotes(
      open.map((t) => ({
        kind: t.kind,
        quote: t.quote,
        comments: [t, ...all.filter((r) => r.parentId === t.id)].filter((c) => !c.deletedAt).map((c) => ({ author: c.author, body: c.body })),
      })),
    );
    const question = `Revise the plan below. Address every review thread, keep what works, and rewrite .gustwork/plan.md in full.\n\nCurrent plan (version ${latest.version}):\n\n${latest.content}\n\nReview threads:\n${notes}`;
    const target = await runTarget(actor, ws, required(fd, "model"));
    // A revision is a turn like any other: it waits if the agent is busy, and is never merged with other messages.
    await queueMessage(actor.id, s.id, open.length ? `Revise the plan with ${open.length} open ${open.length === 1 ? "thread" : "threads"}.` : "Revise the plan.", {
      mode: "plan",
      providerId: target.providerId,
      model: target.model,
      prompt: question,
      planId,
      threadIds: open.map((t) => t.id),
    });
    revalidatePath(sessionPath(s.workspaceId, s.id));
  });
}

const listNames = (names: string[]) => (names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/**
 * "Hand off to agent" (lib/work.ts): the version must meet the workspace's approval rule, unless
 * someone allowed to skip it gives a reason, which goes to the audit log and the run's timeline.
 */
export async function handOff(planVersionId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("hand_off");
    const { session } = await handOffFor(actor, planVersionId, {
      model: required(fd, "model"),
      environmentId: field(fd, "environment") || null,
      stacked: field(fd, "execution") !== "single",
      harness: field(fd, "harness") || "auto",
      instructions: field(fd, "instructions"),
      base: field(fd, "base") || undefined,
      override: field(fd, "override") === "1" ? { reason: field(fd, "reason") } : undefined,
      confirmOlder: field(fd, "confirmOlder") === "on",
    });
    revalidatePath(sessionPath(session.workspaceId, session.id));
  });
}

// ── PR stacks ──────────────────────────────────────────────────────────────

/**
 * Loads a stacked run that someone wants to continue (retry a step, take a plan change), after
 * checking they may hand off in its workspace. Only the newest run on the branch owns the stack.
 */
async function loadStackRun(actor: CurrentUser, runId: string) {
  const ws = await assertWorkspace(actor, await workspaceOfRun(runId));
  // A guest team at the View level reads and comments only (gustwork#221). Restacks and retries skip
  // runTarget (they call no model), so this is where they are checked.
  assertAllowed(checkWorkspaceWork(actor, ws));
  const [run] = isUuid(runId) ? await db.select().from(runs).where(eq(runs.id, runId)) : [];
  if (!run?.branch || !STACK_BLUEPRINTS.has(run.blueprint)) throw new Error(`This run has no ${(await hostTerms(ws)).abbr} stack.`);
  if (isLive(run.status)) throw new Error("This stack is still running. Wait for it to stop first.");
  return { run, ws };
}

/** A stack's session shows its runs, steps and notes: reload it for everyone who has it open. */
async function stackChanged(run: { workspaceId: string; sessionId: string | null }) {
  if (!run.sessionId) return;
  await notifySession(db, run.sessionId);
  revalidatePath(sessionPath(run.workspaceId, run.sessionId));
}

/** "Retry step": runs a failed or stuck step of a stack again, keeping the steps that are done. */
export async function retryStackStep(runId: string, position: number) {
  return attempt(async () => {
    const actor = await authorize("hand_off");
    const { run: prev, ws } = await loadStackRun(actor, runId);
    const [step] = await db.select().from(stackItems).where(and(eq(stackItems.runId, prev.id), eq(stackItems.position, position)));
    if (!step || (step.state !== "failed" && step.state !== "needs_you")) throw new Error("Only a step that failed or needs you can be retried.");
    const stack = await stackOf(prev.id);
    const closed = awaitingAfterClose(stack);
    if (closed && closed.position < position) {
      const t = await hostTerms(ws);
      throw new Error(`${t.abbr} ${closed.position} was closed on ${t.name}. Say whether the later steps still apply first.`);
    }
    // Open PRs still sitting on a merged one (a restack failed or never ran) must move first:
    // redoing the step on its old branch would carry the merged PR's original commits along.
    // The same goes for a choice made after a PR was closed by hand that hasn't been carried out.
    const restack = planRestack(stack, runBaseOf(prev, ws)).length > 0 || afterClosePending(stack);
    // Implementing the step again calls the model; a restack doesn't, so it may run whatever the budget says.
    if (!restack) await runTarget(actor, ws, { providerId: prev.providerId, model: prev.model }, prev.environmentId);
    const note = restack
      ? `${actor.name} retried step ${position} of the stack, “${step.title}”, by restacking it onto the merged changes first.`
      : `${actor.name} retried step ${position} of the stack, “${step.title}”.`;
    const run = await db.transaction(async (tx) => {
      const run = await continueStack(tx, actor, prev, { note, blueprint: restack ? "restack-stack" : "implement-stack" });
      // It starts a run that pushes to the code host (gustwork#217).
      await audit(actor, { action: "run.retried", target: auditRun(prev), data: { position, step: step.title, restack, runId: run.id, workspaceId: prev.workspaceId, sessionId: prev.sessionId } }, tx);
      return run;
    });
    await enqueueRun(run.id);
    await stackChanged(prev);
    redirect(`/runs/${run.id}`);
  });
}

/**
 * "Address feedback" on a step of a stack: asks the agent to work through the open review threads
 * on the step's pull request. The request is a message in the session and waits its turn there.
 */
export async function addressFeedback(runId: string, position: number) {
  return attempt(async () => {
    const actor = await authorize("hand_off");
    const { sessionId, workspaceId } = await addressFeedbackFor(actor, runId, position);
    revalidatePath(`/runs/${runId}`);
    redirect(sessionPath(workspaceId, sessionId));
  });
}

/** The session note for each answer; `then` is what happens next, or "" when it happens now. */
const AFTER_CLOSE_CHOICES = {
  drop: { note: (who: string, pr: number, above: string, t: CodeHostTerms) => `${who} chose to drop ${t.abbr} ${pr}'s changes from ${above}.`, now: (t: CodeHostTerms) => `Restacking them onto the ${t.abbr} below it.` },
  keep: { note: (who: string, pr: number, above: string, t: CodeHostTerms) => `${who} chose to keep ${t.abbr} ${pr}'s changes in ${above}.`, now: (t: CodeHostTerms) => `Pointing the next ${t.abbr} at the ${t.abbr} below it.` },
  close: { note: (who: string, pr: number, above: string, t: CodeHostTerms) => `${who} chose to close ${above}, which were built on ${t.abbr} ${pr}.`, now: () => "" },
} as const;
export type AfterCloseChoice = keyof typeof AFTER_CLOSE_CHOICES;

/**
 * The answer to "PR n was closed on GitHub without merging. Do the later steps still apply?".
 * `runId` is any run of the stack (the question's, or the run page's): the stack's newest run
 * carries it out, in a restack run that changes the PRs above on GitHub.
 */
export async function chooseAfterClose(runId: string, position: number, choice: AfterCloseChoice) {
  return attempt(async () => {
    const actor = await authorize("hand_off");
    if (!Object.hasOwn(AFTER_CLOSE_CHOICES, choice)) throw new Error("Unknown choice.");
    const [asked] = isUuid(runId) ? await db.select().from(runs).where(eq(runs.id, runId)) : [];
    const [askedWs] = asked ? await db.select({ codeHost: workspaces.codeHost }).from(workspaces).where(eq(workspaces.id, asked.workspaceId)) : [];
    const t = await hostTerms(askedWs ?? null);
    if (!asked?.branch) throw new Error(`This run has no ${t.abbr} stack.`);
    const owner = await stackOwner(asked);
    const { run: prev } = await loadStackRun(actor, owner.id);
    const stack = await stackOf(prev.id);
    const closed = stack.find((i) => i.position === position);
    if (!closed || closed.state !== "skipped" || closed.afterClose !== "ask") throw new Error(`This was already answered, or the ${t.abbr} is no longer closed.`);
    const above = prList(stack.filter((i) => i.position > position && i.pr && i.state !== "merged" && i.state !== "skipped").map((i) => i.position), t) || `the later ${t.abbrs}`;
    // A closed PR above it still waiting holds the restack back (closing the later PRs settles it).
    const waiting = choice === "close" ? undefined : awaitingAfterClose(stack.filter((i) => i.position > position));
    const then = waiting
      ? `This happens once someone answers about ${t.abbr} ${waiting.position}, which was closed too and sits above it.`
      : AFTER_CLOSE_CHOICES[choice].now(t);
    const run = await db.transaction(async (tx) => {
      const run = await continueStack(tx, actor, prev, {
        blueprint: "restack-stack",
        note: [AFTER_CLOSE_CHOICES[choice].note(actor.name, position, above, t), then].filter(Boolean).join(" "),
        edit: (items) => items.map((i) => (i.position === position ? { ...i, afterClose: choice } : i)),
      });
      // The question may have been asked by an earlier run on the branch: answer it wherever it is.
      await tx
        .update(messages)
        .set({ meta: sql`${messages.meta} || ${JSON.stringify({ answeredBy: run.id, choice })}::jsonb` })
        .where(
          and(
            eq(messages.kind, "question"),
            sql`(${messages.meta}->>'closedStep')::int = ${position}`,
            sql`${messages.meta}->>'answeredBy' is null`,
            inArray(messages.runId, tx.select({ id: runs.id }).from(runs).where(and(eq(runs.workspaceId, prev.workspaceId), eq(runs.branch, prev.branch!)))),
          ),
        );
      // The restack run it starts changes the pull requests above on the code host (gustwork#217).
      await audit(actor, { action: "stack.after_close_chosen", target: auditRun(prev), data: { position, choice, runId: run.id, workspaceId: prev.workspaceId, sessionId: prev.sessionId } }, tx);
      return run;
    });
    await enqueueRun(run.id);
    revalidatePath(`/runs/${prev.id}`);
    await stackChanged(prev);
  });
}

/**
 * "Accept" on "Plan changed": the stack takes a newer version of its plan and implements the
 * steps it adds. It is a hand-off of that version, so it needs the version approved.
 */
export async function acceptPlanChange(runId: string, planVersionId: string) {
  return attempt(async () => {
    const actor = await authorize("hand_off");
    const { run: prev, ws } = await loadStackRun(actor, runId);
    await runTarget(actor, ws, { providerId: prev.providerId, model: prev.model }, prev.environmentId);
    const { v, plan } = await loadVersion(actor, planVersionId);
    const [from] = prev.planVersionId ? await db.select({ planId: planVersions.planId, version: planVersions.version }).from(planVersions).where(eq(planVersions.id, prev.planVersionId)) : [];
    if (!from || from.planId !== v.planId || v.version <= from.version) throw new Error("That isn't a newer version of this stack's plan.");
    const { status } = await approvalState(ws, v);
    if (!status.met) throw new ForbiddenError(`${status.title}. ${status.detail}`);
    // A leg of a change across repositories takes the new steps of its own repository only (gustwork#213).
    const change = changeOf(prev.inputs);
    const fresh = addedSteps(await stackOf(prev.id), v.content);
    const added = stepsOfLeg(change, fresh);
    if (!added.length) throw new Error(`Version ${v.version} adds no steps to this stack.`);
    const steps = `${added.length} ${added.length === 1 ? "step" : "steps"}`;
    // New steps in a repository that had no part in the change at hand-off have no run to implement them: say so.
    const outside = change ? stepsOutside(change, fresh) : [];
    const left = outside.length ? ` Not handed off: ${outside.map((o) => `PR ${o.number} (${o.repo})`).join(", ")}. This change was handed off without ${outside.length === 1 ? "that repository" : "those repositories"}.` : "";
    const run = await withAudit(
      actor,
      async (tx) => {
        const run = await continueStack(tx, actor, prev, { planVersionId: v.id, inputs: { plan: v.content, ...(change ? { change: withSteps(change, added.map((a) => a.number)) } : {}) }, note: `${actor.name} updated the stack to version ${v.version}, which adds ${steps}.${left}` });
        await tx.update(plans).set({ status: "handed_off" }).where(eq(plans.id, plan.id));
        return run;
      },
      (run) => ({
        action: "plan.handed_off",
        target: { type: "plan", id: plan.id, name: plan.title },
        data: { version: v.version, planVersionId: v.id, runId: run.id, workspaceId: prev.workspaceId, sessionId: prev.sessionId, blueprint: "implement-stack", branch: prev.branch, stepsAdded: added.length, continues: prev.id },
      }),
    );
    await enqueueRun(run.id);
    await stackChanged(prev);
    redirect(`/runs/${run.id}`);
  });
}

/** "Ignore" on "Plan changed": the stack stays on its version. Recorded on the run, so the notice stays gone. */
export async function ignorePlanChange(runId: string, planVersionId: string) {
  return attempt(async () => {
    const actor = await authorize("hand_off");
    const { run } = await loadStackRun(actor, runId);
    const { v } = await loadVersion(actor, planVersionId);
    const [from] = run.planVersionId ? await db.select({ planId: planVersions.planId }).from(planVersions).where(eq(planVersions.id, run.planVersionId)) : [];
    if (!from || from.planId !== v.planId) throw new Error("That isn't a version of this stack's plan.");
    await db.insert(runEvents).values({ runId: run.id, event: { type: "stack.plan_ignored", version: v.version, by: actor.name } });
    revalidatePath(`/runs/${run.id}`);
    await stackChanged(run);
  });
}

// ── Plan reviews ───────────────────────────────────────────────────────────

/** "Request review": asks teammates who can approve plans to review one version. */
export async function requestReview(planVersionId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("write_plans");
    const ids = [...new Set(fd.getAll("reviewer").map(String))];
    if (!ids.length) throw new Error("Choose at least one reviewer.");
    const note = field(fd, "note").slice(0, 2000);
    const { v, plan, s, ws } = await loadVersion(actor, planVersionId);
    const { people, rule } = await ruleInputs(ws);
    const chosen = people.filter((p) => ids.includes(p.id));
    if (chosen.length !== ids.length) throw new Error("Some reviewers aren't in this organization.");
    const refused = chosen.find((p) => !p.canApprove || (!rule.authorCanApprove && p.id === v.createdBy));
    if (refused) throw new Error(refused.canApprove ? `${refused.name} started this version, so they can't approve it.` : `${refused.name} can't approve plans in this workspace.`);
    const names = listNames(chosen.map((p) => p.name));
    await withAudit(
      actor,
      async (tx) => {
        // Never overwrites a verdict: approvals and "Changes requested" (with the reviewer's comment) stay.
        const result = await requestReviews(tx, { planVersionId: v.id, reviewers: chosen.map((p) => ({ id: p.id, name: p.name })), note, requestedBy: actor.id });
        await tx.insert(messages).values({ sessionId: s.id, role: "user", kind: "event", content: `Review of Version ${v.version} requested from ${names}.`, authorId: actor.id });
        return result;
      },
      (result) => ({
        action: "plan.review_requested",
        target: { type: "plan", id: plan.id, name: plan.title },
        // `previous` keeps each reviewer's earlier verdict on the record, e.g. a re-request after "changes_requested".
        data: { version: v.version, planVersionId: v.id, reviewers: names, requests: result.map((r) => ({ reviewer: r.reviewerName, previous: r.previous })) },
      }),
    );
    await tell({
      event: "review_requested",
      to: chosen.map((p) => p.id),
      actorId: actor.id,
      workspaceId: ws.id,
      sessionId: s.id,
      runId: null,
      title: s.title,
      latest: `${actor.name} asked you to review Version ${v.version} of "${plan.title}"`,
      body: note,
      href: `${sessionPath(s.workspaceId, s.id)}?plan=${plan.id}`,
    });
    await notifySession(db, s.id);
    revalidatePath(sessionPath(s.workspaceId, s.id));
  });
}

async function recordReview(planVersionId: string, state: "approved" | "changes_requested", body: string) {
  const actor = await authorize("approve_plans");
  const { v, plan, s, ws } = await loadVersion(actor, planVersionId);
  // A guest team at the View level reads and comments only (gustwork#221).
  assertAllowed(checkWorkspaceWork(actor, ws));
  const people = await members(ws);
  assertAllowed(checkApprove(actor, ruleFor(ws, people.length), v.createdBy));
  const content = state === "approved" ? `${actor.name} approved Version ${v.version}.` : `${actor.name} requested changes to Version ${v.version}: ${body}`;
  await withAudit(
    actor,
    async (tx) => {
      await tx
        .insert(planReviews)
        .values({ planVersionId: v.id, reviewerId: actor.id, reviewerName: actor.name, state, body })
        .onConflictDoUpdate({ target: [planReviews.planVersionId, planReviews.reviewerId], set: { state, body, reviewerName: actor.name, updatedAt: new Date() } });
      await tx.insert(messages).values({ sessionId: s.id, role: "user", kind: "event", content, authorId: actor.id });
    },
    { action: state === "approved" ? "plan.approved" : "plan.changes_requested", target: { type: "plan", id: plan.id, name: plan.title }, data: { version: v.version, planVersionId: v.id } },
  );
  await tell({
    event: "plan_reviewed",
    to: [v.createdBy],
    actorId: actor.id,
    workspaceId: ws.id,
    sessionId: s.id,
    runId: null,
    title: s.title,
    latest: state === "approved" ? `${actor.name} approved Version ${v.version}` : `${actor.name} requested changes to Version ${v.version}`,
    body,
    href: `${sessionPath(s.workspaceId, s.id)}?plan=${plan.id}`,
  });
  // Reviewing answers the request: it leaves the reviewer's inbox.
  await notifySafely(() => resolveNotifications(db, { sessionId: s.id, events: ["review_requested"], userId: actor.id }));
  await notifySession(db, s.id);
  revalidatePath(sessionPath(s.workspaceId, s.id));
}

/** "Approve version 3". */
export async function approvePlanVersion(planVersionId: string) {
  return attempt(async () => {
    await recordReview(planVersionId, "approved", "");
  });
}

/** "Request changes": blocks the hand-off until this reviewer approves or the plan is revised. A comment is required. */
export async function requestChanges(planVersionId: string, fd: FormData) {
  return attempt(async () => {
    await authorize("approve_plans");
    const body = field(fd, "body").slice(0, 4000);
    if (!body) throw new Error("Say what needs to change.");
    await recordReview(planVersionId, "changes_requested", body);
  });
}

// ── Reviews ────────────────────────────────────────────────────────────────

export async function reviewPullRequest(workspaceId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("review_pull_requests");
    const scope = await assertWorkspace(actor, workspaceId);
    const prNumber = Number(required(fd, "prNumber"));
    if (!Number.isInteger(prNumber) || prNumber <= 0) throw new Error(`${(await hostTerms(scope)).Change} number must be a positive integer`);
    const { providerId, model, environmentId } = await runTarget(actor, scope, required(fd, "model"), await defaultEnvironmentId(db, { workspaceId, createdBy: actor.id }), "review");
    const [ws] = await db.select({ name: workspaces.name, repo: workspaces.repo }).from(workspaces).where(eq(workspaces.id, workspaceId));
    if (!ws) throw new Error("workspace not found");
    // Before the transaction: looking the host up in it would wait for a second connection.
    const branch = changeRef(await workspaceHostKind(scope), prNumber);
    const run = await withAudit(
      actor,
      async (tx) =>
        (await tx
          .insert(runs)
          .values({ workspaceId, blueprint: "review-pr", inputs: { prNumber }, providerId, environmentId, model, harness: "auto", branch, createdBy: actor.id })
          .returning())[0]!,
      (run) => ({ action: "run.review_started", target: { type: "pull_request", id: `${ws.repo}#${prNumber}`, name: `${ws.repo}#${prNumber}` }, data: { prNumber, repo: ws.repo, runId: run.id, model } }),
    );
    await enqueueRun(run.id);
    redirect(`/runs/${run.id}`);
  });
}

// ── Repository blueprints ──────────────────────────────────────────────────

/** Re-read `.gustwork/blueprints/` from the repo, e.g. after a team pushed a change to one. */
export async function refreshBlueprints(workspaceId: string) {
  return attempt(async () => {
    const actor = await authorize("start_sessions");
    const ws = await assertWorkspace(actor, workspaceId);
    await enqueueBlueprintSync(ws.id);
    revalidatePath(`/w/${ws.id}`);
  });
}

/**
 * Runs a blueprint a team keeps in the workspace's repository. The run carries
 * a copy of the YAML as synced, so it follows exactly what the starter saw.
 */
export async function runRepoBlueprint(blueprintId: string, fd: FormData) {
  return attempt(async () => {
    // The permission depends on what the blueprint does, so check the floor first.
    const actor = await authorize("start_sessions");
    const [row] = isUuid(blueprintId) ? await db.select().from(workspaceBlueprints).where(eq(workspaceBlueprints.id, blueprintId)) : [];
    if (!row || row.problems.length) throw new Error("blueprint not found or invalid");
    const ws = await assertWorkspace(actor, row.workspaceId);
    const bp = parseBlueprint(row.source, { origin: "repo" });
    assertAllowed(check(actor, permissionForUse(bp.use)));
    await assertConnected(ws);
    // Redacted once, here: it goes into the message, the session title and the run's inputs, which the agent reads.
    const instructions = (await redaction()).text(required(fd, "instructions"));
    const { providerId, model, environmentId } = await runTarget(actor, ws, required(fd, "model"), field(fd, "environment") || null, usesAgent(bp) ? "agent" : "review");
    const inputs: Record<string, unknown> = { instructions, question: instructions, blueprintSource: row.source, blueprintUse: bp.use, blueprintPath: row.path };

    let branch: string | null = null;
    let branchPrefix: string | null = null;
    let sessionId: string | null = null;
    if (bp.use === "review") {
      const prNumber = Number(required(fd, "prNumber"));
      if (!Number.isInteger(prNumber) || prNumber <= 0) throw new Error(`${(await hostTerms(ws)).Change} number must be a positive integer`);
      inputs.prNumber = prNumber;
      branch = changeRef(await workspaceHostKind(ws), prNumber);
    } else {
      // Research, plans and implementations run in a session, where the agent's questions can be answered.
      if (bp.use === "implement") {
        ({ branch, branchPrefix } = await runBranch(ws, bp.name));
        // Stored with the run, so a later change to the workspace's base branch doesn't move its pull request.
        inputs.base = ws.baseBranch;
      }
      const [s] = await db.insert(sessions).values({ workspaceId: row.workspaceId, title: `${bp.name}: ${instructions}`.slice(0, 80), createdBy: actor.id }).returning();
      await db.insert(messages).values({ sessionId: s!.id, role: "user", content: instructions, authorId: actor.id });
      sessionId = s!.id;
    }
    const run = await withAudit(
      actor,
      async (tx) =>
        (await tx
          .insert(runs)
          .values({ workspaceId: row.workspaceId, sessionId, blueprint: `${REPO_BLUEPRINT_PREFIX}${bp.name}`, inputs, providerId, environmentId, model, harness: "auto", branch, branchPrefix, createdBy: actor.id })
          .returning())[0]!,
      (run) => ({ action: "run.blueprint_started", target: { type: "workspace", id: ws.id, name: ws.name }, data: { blueprint: bp.name, path: row.path, use: bp.use, runId: run.id, model } }),
    );
    if (sessionId && branch) {
      await db.insert(messages).values({ sessionId, role: "assistant", content: `Started \`${bp.name}\` on \`${branch}\`.`, runId: run.id });
    }
    await enqueueRun(run.id);
    redirect(sessionId ? sessionPath(row.workspaceId, sessionId) : `/runs/${run.id}`);
  });
}

// ── Readiness ──────────────────────────────────────────────────────────────

/** "Refresh" on the Readiness tab: the worker recomputes the report from GitHub and Gustwork's runs. */
export async function refreshReadiness(workspaceId: string) {
  return attempt(async () => {
    const actor = await authorize("start_sessions");
    const ws = await assertWorkspace(actor, workspaceId);
    await enqueueReadiness(ws.id);
    revalidatePath(`/w/${ws.id}`);
  });
}

/**
 * A fix button on the Readiness tab: an agent run that opens a PR fixing one gate.
 * It writes code and opens a PR, so it needs the same permission as a hand-off.
 * The instructions come from the stored report, never from the form.
 */
export async function startReadinessFix(workspaceId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("hand_off");
    const ws = await assertWorkspace(actor, workspaceId);
    const fix = required(fd, "fix") as ReadinessFix;
    if (!READINESS_FIXES.includes(fix)) throw new Error("unknown readiness fix");
    const { providerId, model, environmentId } = await runTarget(actor, ws, required(fd, "model"), field(fd, "environment") || null);
    const latest = await latestReadiness(ws.id);
    if (!latest) throw new Error("no readiness report yet; refresh it first");
    const { branch, branchPrefix } = await runBranch(ws, `readiness-${fix.replace(/_/g, "-")}`);
    const run = await withAudit(
      actor,
      async (tx) =>
        (await tx
          .insert(runs)
          .values({
            workspaceId: ws.id,
            blueprint: "readiness-fix",
            inputs: { plan: READINESS_FIX_TITLE[fix], instructions: readinessFixInstructions(fix, latest.report), fix, base: ws.baseBranch },
            providerId,
            environmentId,
            model,
            harness: "auto",
            branch,
            branchPrefix,
            createdBy: actor.id,
          })
          .returning())[0]!,
      (run) => ({ action: "run.readiness_fix_started", target: { type: "workspace", id: ws.id, name: ws.name }, data: { fix, runId: run.id, model } }),
    );
    await enqueueRun(run.id);
    redirect(`/runs/${run.id}`);
  });
}

export async function cancelRun(runId: string) {
  return attempt(async () => {
    // Fail fast for people who can't cancel anything, before looking the run up.
    const actor = await authorize("cancel_runs");
    await cancelRunFor(actor, runId);
    revalidatePath(`/runs/${runId}`);
  });
}

// ── Attaching to a run's sandbox ────────────────────────────────────────────

/*
 * A shell in a sandbox can read and change everything the agent can, and push to
 * the run's branch. Every action below therefore checks "Take over runs" for this
 * run first, and each credential it issues is a `sandbox_sessions` row: who, which
 * run, how, and when it was used. The worker only accepts credentials found there.
 */

/** The run, once the current person is known to be allowed to take it over. */
async function attachable(runId: string, { work = true }: { work?: boolean } = {}) {
  // Fail fast for people who can't take over anything, before looking the run up.
  const actor = await authorize("take_over_runs");
  // The run's workspace must be one this person may open (their organization, their teams).
  const ws = await assertWorkspace(actor, await workspaceOfRun(runId));
  // A take-over gives a shell that can push: starting work, which a View guest may not (gustwork#221).
  // Handing back is not, so someone whose team lost the level can still end their take-over.
  if (work) assertAllowed(checkWorkspaceWork(actor, ws));
  const [run] = await db.select().from(runs).where(eq(runs.id, runId));
  if (!run) throw new Error("run not found");
  const creatorTeams = run.createdBy ? (await db.select({ teamId: teamMembers.teamId }).from(teamMembers).where(eq(teamMembers.userId, run.createdBy))).map((t) => t.teamId) : [];
  await enforce(actor, checkTakeOverRun(actor, { createdBy: run.createdBy, creatorTeams }), "take_over_runs");
  return { actor, run };
}

/** The take-over in progress, if any: asked for and not handed back. At most one per run (`takeovers_one_open`). */
async function openTakeover(runId: string) {
  const [t] = await db
    .select()
    .from(takeovers)
    .where(and(eq(takeovers.runId, runId), isNull(takeovers.handedBackAt), isNull(takeovers.endedAt)))
    .orderBy(asc(takeovers.requestedAt))
    .limit(1);
  return t;
}

const SANDBOX_GONE = "This sandbox was removed when the run ended.";
const auditRun = (run: { id: string; blueprint: string }) => ({ type: "run", id: run.id, name: `the ${blueprintLabel(run.blueprint).toLowerCase()} run` });

/** "Take over": the agent stops after what it is doing, and waits until `handBackRun`. */
export async function takeOverRun(runId: string) {
  return attempt(async () => {
    const { actor, run } = await attachable(runId);
    if (run.status !== "running" || !run.sandboxId) throw new Error("Only a running run can be taken over.");
    // The database allows one open take-over per run: of two people asking at once, one gets it.
    const inserted = await withAudit(
      actor,
      (tx) => tx.insert(takeovers).values({ runId, userId: actor.id, userName: actor.name }).onConflictDoNothing().returning({ id: takeovers.id }),
      (rows) => (rows.length ? { action: "run.taken_over", target: auditRun(run), data: { workspaceId: run.workspaceId, startedBy: run.createdBy } } : null),
    );
    if (!inserted.length) {
      const current = await openTakeover(runId);
      if (current && current.userId !== actor.id) throw new ForbiddenError(`${current.userName} is driving this run.`);
    }
    revalidatePath(`/runs/${runId}`);
  });
}

/** "Hand back": the agent continues, and is told the note and what changed. */
export async function handBackRun(runId: string, fd: FormData) {
  return attempt(async () => {
    const { actor, run } = await attachable(runId, { work: false });
    const current = await openTakeover(runId);
    if (!current) throw new Error("No one has taken over this run.");
    // Someone else's take-over can be ended by whoever may take over any run (the person may have gone home).
    if (current.userId !== actor.id) await enforce(actor, check(actor, "take_over_any_run"), "take_over_any_run");
    await withAudit(
      actor,
      (tx) =>
        tx
          .update(takeovers)
          .set({ handedBackAt: new Date(), note: field(fd, "note").slice(0, 4000) })
          .where(and(eq(takeovers.id, current.id), isNull(takeovers.handedBackAt)))
          .returning({ id: takeovers.id }),
      (rows) =>
        rows.length
          ? { action: "run.handed_back", target: auditRun(run), data: { workspaceId: run.workspaceId, ...(current.userId !== actor.id ? { onBehalfOf: current.userName } : {}) } }
          : null,
    );
    revalidatePath(`/runs/${runId}`);
  });
}

/**
 * A one-time credential for the browser terminal. A shell is offered while you
 * drive the run, or after the run has ended and its sandbox is being kept.
 */
export async function openTerminal(runId: string): Promise<ActionResult<{ url: string; token: string }>> {
  return attempt(async () => {
    const { actor, run } = await attachable(runId);
    if (!run.sandboxId || !run.sandboxEndpoints) throw new Error(SANDBOX_GONE);
    if (run.status === "running" || run.status === "taken_over") {
      const current = await openTakeover(runId);
      if (current?.userId !== actor.id) throw new ForbiddenError(current ? `${current.userName} is driving this run.` : "Take over the run to get a shell.");
      // Not before the agent has stopped: what you change earlier would be missing from what the agent is told.
      if (run.status !== "taken_over") throw new Error("The agent has not stopped yet. The shell opens as soon as it has.");
    }
    const { token, hash } = newAttachToken();
    await db.insert(sandboxSessions).values({ runId, userId: actor.id, userName: actor.name, userEmail: actor.email, via: "terminal", tokenHash: hash, expiresAt: new Date(Date.now() + TERMINAL_TOKEN_TTL_MS) });
    return { url: run.sandboxEndpoints.terminal, token };
  });
}

/** A short-lived credential for `ssh` and editors: the token is the SSH user name. */
export async function createSshAccess(runId: string): Promise<ActionResult<{ user: string; host: string; port: number; fingerprint: string; expiresAt: string }>> {
  return attempt(async () => {
    const { actor, run } = await attachable(runId);
    if (!run.sandboxId || !run.sandboxEndpoints) throw new Error(SANDBOX_GONE);
    const ssh = run.sandboxEndpoints.ssh;
    if (!ssh) throw new Error("SSH access is turned off on this worker.");
    const { token, hash } = newAttachToken();
    const expiresAt = new Date(Date.now() + SSH_TOKEN_TTL_MS);
    await db.insert(sandboxSessions).values({ runId, userId: actor.id, userName: actor.name, userEmail: actor.email, via: "ssh", tokenHash: hash, expiresAt });
    return { user: token, host: ssh.host, port: ssh.port, fingerprint: ssh.fingerprint, expiresAt: expiresAt.toISOString() };
  });
}

/** "Keep for 1 hour": a finished run's sandbox is removed an hour from now instead. */
export async function keepSandbox(runId: string) {
  return attempt(async () => {
    await attachable(runId);
    const until = new Date(Date.now() + 60 * 60_000);
    await db
      .update(runs)
      .set({ sandboxExpiresAt: sql`greatest(${runs.sandboxExpiresAt}, ${until.toISOString()}::timestamptz)` })
      .where(and(eq(runs.id, runId), sql`${runs.sandboxExpiresAt} is not null`));
    revalidatePath(`/runs/${runId}`);
  });
}

// ── Deploys ────────────────────────────────────────────────────────────────

/**
 * "Investigate with an agent" on a failed or rolled-back deploy (docs/deploys.md): a plan turn in
 * the run's session (or a new session), seeded with the PR, the merge commit, the deploy links and
 * the plan, that ends in a proposed fix plan. It goes through the session's turn queue like any
 * message, with the same model and budget checks. It never redeploys; a person hands the fix off.
 */
export async function investigateDeploy(deploymentId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("write_plans");
    if (!isUuid(deploymentId)) throw new Error("deploy not found");
    const [row] = await db
      .select({ d: deployments, pr: pullRequests, run: runs })
      .from(deployments)
      .innerJoin(pullRequests, eq(deployments.pullRequestId, pullRequests.id))
      .innerJoin(runs, eq(pullRequests.runId, runs.id))
      .where(eq(deployments.id, deploymentId));
    if (!row) throw new Error("deploy not found");
    const { d, pr, run } = row;
    const ws = await assertWorkspace(actor, run.workspaceId);
    if (!isBadDeploy(d.status)) throw new Error("Only failed or rolled back deploys can be investigated.");
    const model = required(fd, "model");
    const [version] = run.planVersionId ? await db.select().from(planVersions).where(eq(planVersions.id, run.planVersionId)) : [];
    const [plan] = version ? await db.select().from(plans).where(eq(plans.id, version.planId)) : [];
    const question = investigationQuestion({
      repo: ws.repo,
      pr: { number: pr.number, url: pr.url, mergeSha: pr.mergeSha },
      deploy: { environment: d.environment, status: d.status, url: d.url, logUrl: d.logUrl, description: d.description, at: d.updatedAt },
      planTitle: plan?.title ?? null,
    });
    const prompt = version ? `${question}\n\nThe plan the change implemented${plan ? ` ("${plan.title}", version ${version.version})` : ""}:\n${version.content.slice(0, 6000)}` : question;
    const t = await hostTerms(ws);
    const ask = `Investigate why ${t.change} ${t.sigil}${pr.number} ${d.status === "rolled_back" ? "was rolled back" : "failed to deploy"} in ${d.environment}, and propose a fix plan.`;
    const input = { mode: "plan" as const, question: ask, prompt, model };
    const { session } = run.sessionId ? await sendMessageFor(actor, run.sessionId, input) : await startSessionFor(actor, ws.id, { ...input, title: `Investigate deploy of ${t.sigil}${pr.number}` });
    await db.update(deployments).set({ investigatedAt: new Date(), investigatedBy: actor.id }).where(eq(deployments.id, d.id));
    await audit(actor, {
      action: "run.investigation_started",
      target: { type: "pull_request", id: `${ws.repo}#${pr.number}`, name: `${t.change} ${t.sigil}${pr.number}` },
      data: { sessionId: session.id, investigatedRunId: run.id, deploymentId: d.id, environment: d.environment, status: d.status, workspaceId: ws.id, model },
    });
    redirect(sessionPath(ws.id, session.id));
  });
}

// ── Admin: models, tools, environments ─────────────────────────────────────

async function providerOf(actor: CurrentUser, id: string) {
  const [p] = isUuid(id) ? await db.select({ id: providers.id, name: providers.name, enabled: providers.enabled, unitId: providers.unitId, kind: providers.kind, baseUrl: providers.baseUrl, settings: providers.settings, enc: providers.apiKeyEnc }).from(providers).where(eq(providers.id, id)) : [];
  if (!p) throw new Error("model provider not found");
  await enforceIn(actor, "manage_models", { unitId: p.unitId });
  return p;
}

/**
 * Who a new model provider, environment or tool server belongs to: the business unit the form
 * names, or the organization when it names none. Refuses unless the person manages that owner.
 */
async function ownerFromForm(actor: CurrentUser, fd: FormData, permission: "manage_models" | "manage_environments" | "manage_tools"): Promise<string | null> {
  const unitId = field(fd, "unitId");
  const [unit] = unitId && isUuid(unitId) ? await db.select({ id: businessUnits.id }).from(businessUnits).where(eq(businessUnits.id, unitId)) : [];
  if (unitId && !unit) throw new Error("business unit not found");
  await enforceIn(actor, permission, { unitId: unit?.id ?? null });
  return unit?.id ?? null;
}

/**
 * The setup checklist's reminder: GUSTWORK_SECRET_KEY lives only in the environment,
 * and without it no backup can bring back the provider keys (docs/backup-and-restore.md).
 */
export async function confirmSecretKeySaved() {
  const actor = await authorize("manage_models");
  await db.update(organizations).set({ secretKeySavedAt: new Date() }).where(eq(organizations.id, actor.organizationId));
  revalidatePath("/");
}

/**
 * Admin → Setup shows what the worker's last check said about each provider: have it look again now, not
 * within the hour. The provider is already saved, so a queue that can't be reached only delays that.
 */
async function recheckProviders() {
  if (isHosted()) return;
  await enqueueDoctorAfterChange().catch((err) => console.error("[providers] asking for a system check failed", err));
}

/** Encrypts the secret typed for a provider, once it is one that a request can carry. */
async function sealProviderSecret(organizationId: string, shape: ProviderShape, value: string) {
  assertUsableSecret(shape, await typedSecret(value, "apiKey"));
  return sealInput(organizationId, value, "apiKey");
}

export async function addProvider(fd: FormData) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_models");
    const unitId = await ownerFromForm(actor, fd, "manage_models");
    const shape = providerFromForm(fd);
    // A cloud provider on the worker's own identity stores no secret, whatever was typed.
    const apiKey = storesSecret(shape) ? field(fd, "apiKey") : "";
    if (providerNeedsSecret(shape) && !apiKey) throw new UserError(`Enter the ${secretName(shape)}.`, "apiKey");
    const values = {
      name: required(fd, "name"),
      unitId,
      ...shape,
      apiKeyEnc: apiKey ? await sealProviderSecret(actor.organizationId, shape, apiKey) : null,
      models: required(fd, "models")
        .split(",")
        .map((m) => m.trim())
        .filter(Boolean),
    } as const;
    await assertTenantUrl(values.baseUrl, "baseUrl");
    await assertProviderWithinPolicy(unitId, shape);
    await withAudit(
      actor,
      async (tx) => (await tx.insert(providers).values(values).returning({ id: providers.id }))[0]!,
      // The key itself never reaches the audit log: only its last 4 characters.
      (p) => ({
        action: "provider.added",
        target: { type: "provider", id: p.id, name: values.name },
        // A service account key is a JSON file: its last characters say nothing, so they are left out.
        data: { kind: shape.kind, protocol: shape.protocol, baseUrl: values.baseUrl, settings: shape.settings, models: values.models, keyLast4: apiKey && shape.kind !== "vertex" ? keyLast4(apiKey) || null : null },
      }),
    );
    await recheckProviders();
    // The setup checklist on Home and Admin → Setup checks for a model too.
    revalidatePath("/", "layout");
  });
}

/**
 * Hosted only (docs/hosted.md section 3): refuses a URL our servers would request when it is not
 * https or leads to a private address, so the admin hears it now. Requests check again when made.
 */
async function assertTenantUrl(url: string, name: string) {
  const problem = await tenantUrlProblem(url);
  if (problem) throw new UserError(problem, name);
}

/**
 * Organization policy (gustwork#185): a business unit's provider may use the worker's own cloud
 * identity only when Admin → Policies allows it for that unit, and may only be at an approved
 * model endpoint. The worker checks again before every model call route, so a tightened policy
 * also stops providers saved before it.
 */
async function assertProviderWithinPolicy(unitId: string | null, shape: ProviderShape) {
  const problem = unitProviderProblem(await orgPolicy(), { unitId, ...shape });
  if (problem) throw new UserError(problem.message, problem.field);
}
/**
 * Whether a provider's stored secret may be used for what the form now describes: it stays with
 * the provider type and the server it was saved for (see assertSecretStaysHome). For a cloud that
 * is the server its calls go to, also when an older address is stored (gustwork#404).
 */
function assertProviderSecretStaysHome(stored: Pick<ProviderShape, "kind" | "baseUrl" | "settings"> & { hasStored: boolean }, next: ProviderShape) {
  if (!stored.hasStored) return;
  const what = secretName(next);
  if (stored.kind !== next.kind) throw new UserError(`The provider type changed, and the stored secret is only used for the type it was saved for. Enter the ${what}.`, "apiKey");
  const storedUrl = stored.kind === "api" ? stored.baseUrl : cloudEndpoint(stored.kind, stored.settings, stored.baseUrl);
  assertSecretStaysHome({ hasStored: true, storedUrl, url: next.baseUrl, field: "apiKey", what });
}

/** The form has no endpoint field for Bedrock and Vertex. One set in a configuration file (a PrivateLink endpoint) stays while the region does. */
function keepEndpoint(fd: FormData, p: Pick<ProviderShape, "kind" | "baseUrl" | "settings">) {
  if (p.kind !== "api" && p.kind !== "azure_openai" && field(fd, "kind") === p.kind && field(fd, "region") === p.settings.region && !field(fd, "baseUrl")) fd.set("baseUrl", p.baseUrl);
}

/** Edits a provider's name, API, address and models. An empty key field keeps the stored key; "clearKey" removes it. */
export async function updateProvider(id: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_models");
    const [p] = isUuid(id) ? await db.select().from(providers).where(eq(providers.id, id)) : [];
    if (!p) throw new UserError("This provider no longer exists. Reload the page.");
    await enforceIn(actor, "manage_models", { unitId: p.unitId });
    const name = field(fd, "name");
    if (!name) throw new UserError("Give the provider a name.", "name");
    const models = field(fd, "models")
      .split(",")
      .map((m) => m.trim())
      .filter(Boolean);
    if (!models.length) throw new UserError("List at least one model, separated by commas.", "models");
    keepEndpoint(fd, p);
    const shape = providerFromForm(fd);
    const next = { name, ...shape, models };
    await assertTenantUrl(next.baseUrl, "baseUrl");
    await assertProviderWithinPolicy(p.unitId, shape);
    const stores = storesSecret(shape);
    const apiKey = stores ? field(fd, "apiKey") : "";
    // A cloud provider that moves to the worker's own identity drops its stored secret.
    const clearKey = !apiKey && (!stores || field(fd, "clearKey") === "on");
    const keeps = !!p.apiKeyEnc && !apiKey && !clearKey;
    assertProviderSecretStaysHome({ ...p, hasStored: keeps }, shape);
    if (providerNeedsSecret(shape) && !apiKey && !keeps) throw new UserError(`Enter the ${secretName(shape)}.`, "apiKey");
    const key = apiKey ? { apiKeyEnc: await sealProviderSecret(actor.organizationId, shape, apiKey) } : clearKey ? { apiKeyEnc: null } : {};
    const view = (r: typeof next) => ({ Name: r.name, Type: providerKindLabel(r.kind, r.protocol), API: r.protocol, "Base URL": r.baseUrl, ...settingsView(r), Models: listValue(r.models) });
    const secret = secretName(shape).replace(/^./, (c) => c.toUpperCase());
    const changes = [
      ...diffFields(view(p as typeof next), view(next)),
      // The key itself never reaches the audit log: only its last 4 characters (none for a service account key, which is a JSON file).
      ...(apiKey ? [{ field: secret, before: p.apiKeyEnc ? "Set" : "None", after: shape.kind === "vertex" ? "Replaced" : `Replaced (ends in ${keyLast4(apiKey) || "…"})` }] : clearKey && p.apiKeyEnc ? [{ field: secret, before: "Set", after: "None" }] : []),
    ];
    await withAudit(actor, (tx) => tx.update(providers).set({ ...next, ...key }).where(eq(providers.id, id)), () =>
      changes.length ? { action: "provider.updated", target: { type: "provider", id, name }, changes } : null,
    );
    await recheckProviders();
    revalidatePath("/admin/models");
  });
}

/**
 * "Test connection": calls the first model the way an agent will, with the typed key, or the stored
 * one when the key field is empty and the base URL still points at the server the key was saved for.
 * Also lists what an API endpoint offers; without a model to call, that is all it does, and
 * `message` is empty. Saves nothing; the key is never sent to the browser.
 */
export async function testProviderConnection(fd: FormData) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_models");
    const id = field(fd, "providerId");
    // An existing provider is tested by whoever manages it; a new one by whoever may add it for the owner the form names.
    const saved = id ? await providerOf(actor, id) : null;
    const unitId = saved ? saved.unitId : await ownerFromForm(actor, fd, "manage_models");
    if (saved) keepEndpoint(fd, saved);
    const shape = providerFromForm(fd);
    // Testing sends a request with the worker's credentials too: held to the same policy as saving.
    await assertProviderWithinPolicy(unitId, shape);
    const { baseUrl } = shape;
    let apiKey: string | null = (storesSecret(shape) && field(fd, "apiKey")) || null;
    if (!apiKey && saved && storesSecret(shape) && field(fd, "clearKey") !== "on") {
      assertProviderSecretStaysHome({ ...saved, hasStored: !!saved.enc }, shape);
      apiKey = saved.enc ? await openSecret(db, actor.organizationId, saved.enc, `The saved key of ${saved.name}`) : null;
    } else if (apiKey) {
      // A reference typed in the key field: test with the secret it names, as a run would use it.
      apiKey = await typedSecret(apiKey, "apiKey");
    }
    if (providerNeedsSecret(shape) && !apiKey) throw new UserError(`Enter the ${secretName(shape)}.`, "apiKey");
    const model = field(fd, "models").split(",")[0]?.trim() ?? "";
    // Only an API endpoint can list its models. Next to a call that works, the list is a help and may fail.
    const list = () => (shape.kind === "api" ? listProviderModels(shape.protocol, baseUrl, apiKey) : Promise.resolve<string[]>([]));
    if (shape.kind === "api" && !model) return { models: await list(), message: "" };
    await assertTenantUrl(baseUrl, "baseUrl");
    const [message, models] = await Promise.all([testModel(shape, model, apiKey ?? ""), list().catch(() => [])]);
    return { models, message };
  });
}

/** Fallback order and prices: how the model gateway routes and meters this provider. Its monthly budget is on Settings > Usage. */
export async function updateProviderRouting(id: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_models");
    const all = await db.select().from(providers);
    const p = all.find((r) => r.id === id);
    if (!p) throw new Error("provider not found");
    await enforceIn(actor, "manage_models", { unitId: p.unitId });
    const nameOf = (f: { providerId: string; model: string }) => `${f.model} (${all.find((r) => r.id === f.providerId)?.name ?? "removed"})`;
    const fallbacks: { providerId: string; model: string }[] = [];
    for (const value of fd.getAll("fallback").map((v) => String(v).trim())) {
      if (!value) continue;
      const { providerId, model } = parseModel(value);
      const q = all.find((r) => r.id === providerId);
      if (!q || !q.models.includes(model)) throw new Error(`fallback ${model} is not a registered model`);
      if (q.protocol !== p.protocol) throw new Error(`fallback ${model} speaks another API than ${p.name}, so agents could not use it`);
      // A fallback spends the other provider's key: it must have the same owner, or a unit could reach a provider it was never given.
      if (q.unitId !== p.unitId) throw new UserError(`${q.name} has another owner than ${p.name}. A provider can only fall back to one of the same business unit, or of the organization when it is the organization's.`);
      if (!fallbacks.some((f) => f.providerId === providerId && f.model === model)) fallbacks.push({ providerId, model });
    }
    const prices = parsePrices(field(fd, "prices"));
    const view = (r: { fallbacks: typeof fallbacks; prices: typeof prices }) => ({
      Fallbacks: r.fallbacks.length ? r.fallbacks.map(nameOf).join(" → ") : null,
      Prices: formatPrices(r.prices).replace(/\n/g, ", ") || null,
    });
    const changes = diffFields(view(p), view({ fallbacks, prices }));
    await withAudit(actor, (tx) => tx.update(providers).set({ fallbacks, prices }).where(eq(providers.id, id)), () =>
      changes.length ? { action: "provider.routing_changed", target: { type: "provider", id, name: p.name }, changes } : null,
    );
    revalidatePath("/admin/models");
    // Saved either way: the worker leaves such a fallback out of those teams' runs (gustwork#184). Say so now, not on the next visit.
    const targets = [...new Set(fallbacks.map((f) => f.providerId))].filter((q) => q !== p.id).map((q) => all.find((r) => r.id === q)!);
    const gaps = fallbackGaps(await loadTeamAccess(db), p, targets);
    return gaps.length ? { warning: `Routing for ${p.name} saved. ${gaps.map(fallbackGapSentence).join(" ")}` } : {};
  });
}

export async function setProviderEnabled(id: string, enabled: boolean) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_models");
    const p = await providerOf(actor, id);
    await withAudit(actor, (tx) => tx.update(providers).set({ enabled }).where(eq(providers.id, id)), {
      action: enabled ? "provider.enabled" : "provider.disabled",
      target: { type: "provider", id, name: p.name },
      changes: [{ field: "Enabled", before: p.enabled ? "Yes" : "No", after: enabled ? "Yes" : "No" }],
    });
    await recheckProviders();
    revalidatePath("/admin/models");
  });
}

export async function deleteProvider(id: string) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_models");
    const p = await providerOf(actor, id);
    // Budget floors (gustwork#190): the provider's budgets go with it, so one the organization set keeps it from a unit's admin.
    if (!check(actor, "manage_budgets").allowed) {
      const floors = await db.select({ setByOrganization: budgets.setByOrganization }).from(budgets).where(and(eq(budgets.providerId, p.id), eq(budgets.setByOrganization, true)));
      if (floors.some((b) => b.setByOrganization)) throw new ForbiddenError(`Budget floors: the organization set a budget on ${p.name}, so only someone who manages budgets for the whole organization can delete the model provider.`);
    }
    await withAudit(actor, (tx) => tx.delete(providers).where(eq(providers.id, id)), { action: "provider.deleted", target: { type: "provider", id, name: p.name } });
    revalidatePath("/admin/models");
  });
}

/**
 * Organization policy: a tool server a business unit owns is somewhere the unit's sandboxes send data
 * through the worker's gateway, so its address must be inside the organization's egress ceiling
 * (Admin → Policies), like the hosts of the unit's environments. The worker checks again at each run.
 */
async function assertToolWithinEgressCeiling(unitId: string | null, url: string) {
  if (!unitId) return;
  const over = urlOverCeiling(url, unitEgressCeiling(await orgPolicy(), DEFAULT_ALLOWED_HOSTS));
  if (over) throw new UserError(`Organization policy doesn't let a business unit's tool server be at ${over}. Ask an organization admin to add it to the egress ceiling under Admin → Policies.`, "url");
}

export async function addMcpServer(fd: FormData) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_tools");
    const unitId = await ownerFromForm(actor, fd, "manage_tools");
    const name = required(fd, "name");
    if (!SERVER_NAME.test(name)) throw new Error("name may use a-z, 0-9, - and _ (blueprints refer to it in tools:)");
    if (name === CODE_SEARCH_SERVER) throw new Error(`${CODE_SEARCH_SERVER} is Gustwork's own code search. To use another server for it, register it under another name and choose it on the Code search page.`);
    const url = required(fd, "url");
    if (!/^https?:\/\//.test(url)) throw new Error("url must start with http:// or https://");
    await assertTenantUrl(url, "url");
    await assertToolWithinEgressCeiling(unitId, url);
    const authorization = field(fd, "authorization");
    const values = { name, unitId, url, description: field(fd, "description"), authorizationEnc: authorization ? await sealInput(actor.organizationId, authorization, "authorization") : null };
    await withAudit(
      actor,
      async (tx) => (await tx.insert(mcpServers).values(values).returning({ id: mcpServers.id }))[0]!,
      (t) => ({ action: "tool.added", target: { type: "tool", id: t.id, name: values.name }, data: { url: values.url } }),
    );
    revalidatePath("/admin/tools");
  });
}

/** Edits a tool server's address, description and credential. The name stays: blueprints refer to it. An empty credential keeps the stored one. */
export async function updateMcpServer(id: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_tools");
    const [t] = isUuid(id) ? await db.select().from(mcpServers).where(eq(mcpServers.id, id)) : [];
    if (!t) throw new UserError("This tool server no longer exists. Reload the page.");
    await enforceIn(actor, "manage_tools", { unitId: t.unitId });
    const url = field(fd, "url");
    if (!/^https?:\/\/\S+$/.test(url)) throw new UserError("Enter the server's URL, starting with http:// or https://.", "url");
    await assertTenantUrl(url, "url");
    await assertToolWithinEgressCeiling(t.unitId, url);
    const description = field(fd, "description");
    const authorization = field(fd, "authorization");
    const clear = !authorization && field(fd, "clearAuthorization") === "on";
    assertSecretStaysHome({ hasStored: !!t.authorizationEnc && !authorization && !clear, storedUrl: t.url, url, field: "authorization", what: "authorization header" });
    const secret = authorization ? { authorizationEnc: await sealInput(actor.organizationId, authorization, "authorization") } : clear ? { authorizationEnc: null } : {};
    const changes = [
      ...diffFields({ URL: t.url, Description: t.description || null }, { URL: url, Description: description || null }),
      ...(authorization ? [{ field: "Authorization", before: t.authorizationEnc ? "Set" : "None", after: "Replaced" }] : clear && t.authorizationEnc ? [{ field: "Authorization", before: "Set", after: "None" }] : []),
    ];
    await withAudit(actor, (tx) => tx.update(mcpServers).set({ url, description, ...secret }).where(eq(mcpServers.id, id)), () =>
      changes.length ? { action: "tool.updated", target: { type: "tool", id, name: t.name }, changes } : null,
    );
    revalidatePath("/admin/tools");
  });
}

export async function deleteMcpServer(id: string) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_tools");
    const [t] = isUuid(id) ? await db.select({ name: mcpServers.name, url: mcpServers.url, unitId: mcpServers.unitId }).from(mcpServers).where(eq(mcpServers.id, id)) : [];
    if (!t) throw new Error("tool server not found");
    await enforceIn(actor, "manage_tools", { unitId: t.unitId });
    await withAudit(actor, (tx) => tx.delete(mcpServers).where(eq(mcpServers.id, id)), { action: "tool.deleted", target: { type: "tool", id, name: t.name }, data: { url: t.url } });
    revalidatePath("/admin/tools");
  });
}

async function environmentOf(actor: CurrentUser, id: string) {
  const [e] = isUuid(id) ? await db.select().from(environments).where(eq(environments.id, id)) : [];
  if (!e) throw new Error("environment not found");
  await enforceIn(actor, "manage_environments", { unitId: e.unitId });
  return e;
}

/**
 * Organization policy: an environment a business unit owns may let sandboxes reach at most the
 * organization's egress ceiling (Admin → Policies). The worker caps the list again when a run starts.
 */
async function assertWithinEgressCeiling(unitId: string | null, hosts: string[] | null) {
  if (!unitId) return;
  const over = hostsOverCeiling(hosts ?? DEFAULT_ALLOWED_HOSTS, unitEgressCeiling(await orgPolicy(), DEFAULT_ALLOWED_HOSTS));
  if (over.length) throw new UserError(`Organization policy doesn't let a business unit's environment reach ${over.join(", ")}. Ask an organization admin to add ${over.length === 1 ? "it" : "them"} under Admin → Policies.`, "allowedHosts");
}

/**
 * Hosted: an environment's image must come from one of the operator's public registries
 * (GUSTWORK_IMAGE_REGISTRIES; docs/hosted.md section 3) and may not be a repo snapshot, which holds
 * one organization's code. The worker checks again before every pull; this is so the admin sees
 * the refusal when saving.
 */
async function assertImageAllowed(image: string, unitId: string | null) {
  // Approved sandbox images (gustwork#190): a business unit's environment, on hosted and self-hosted alike.
  const byPolicy = unitImageProblem(unitId ? await orgPolicy() : null, unitId, image);
  if (byPolicy) throw new UserError(byPolicy, "image");
  if (!isHosted() || image === process.env.GUSTWORK_SANDBOX_IMAGE) return;
  const problem = imageProblem(image, imageRegistries(process.env.GUSTWORK_IMAGE_REGISTRIES), process.env.GUSTWORK_K8S_SNAPSHOT_REPOSITORY);
  if (problem) throw new UserError(problem, "image");
}

/** `{ presets: ["GitHub downloads"] }`: the egress presets a save of the host list added in full, for the audit log. */
const presetData = (prev: string[], next: string[] | null) => {
  const added = presetsAdded(prev, next ?? DEFAULT_ALLOWED_HOSTS).map((p) => p.name);
  return added.length ? { presets: added } : {};
};

/** How an environment's host list reads in the audit log: null means the built-in list. */
const hostsValue = (hosts: string[] | null) => (hosts === null ? "Built-in list" : listValue(hosts) ?? "None");

export async function addEnvironment(fd: FormData) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_environments");
    const unitId = await ownerFromForm(actor, fd, "manage_environments");
    const name = required(fd, "name");
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error("name must be lowercase letters, numbers and dashes");
    const [{ n } = { n: 0 }] = await db.select({ n: count() }).from(environments);
    await assertImageAllowed(required(fd, "image"), unitId);
    // The default environment is the organization's: a unit's own never becomes it.
    const values = { name, unitId, image: required(fd, "image"), description: field(fd, "description"), allowedHosts: allowedHosts(fd), ...warmSettings(fd), isDefault: n === 0 && !unitId };
    await assertWithinEgressCeiling(unitId, values.allowedHosts);
    await withAudit(
      actor,
      async (tx) => (await tx.insert(environments).values(values).returning({ id: environments.id }))[0]!,
      (e) => ({
        action: "environment.added",
        target: { type: "environment", id: e.id, name },
        data: { image: values.image, allowedHosts: hostsValue(values.allowedHosts), isDefault: values.isDefault, ...presetData(DEFAULT_ALLOWED_HOSTS, values.allowedHosts) },
      }),
    );
    revalidatePath("/admin/environments");
  });
}

/** Edits an environment's image and description. The name stays: workspaces and blueprints refer to it. Hosts, warm pool and cost have their own forms. */
export async function updateEnvironment(id: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_environments");
    const e = await environmentOf(actor, id);
    const image = field(fd, "image");
    if (!image || /\s/.test(image)) throw new UserError("Enter the container image, like ghcr.io/acme/sandbox:latest.", "image");
    await assertImageAllowed(image, e.unitId);
    const description = field(fd, "description");
    const changes = diffFields({ Image: e.image, Description: e.description || null }, { Image: image, Description: description || null });
    await withAudit(actor, (tx) => tx.update(environments).set({ image, description }).where(eq(environments.id, id)), () =>
      changes.length ? { action: "environment.updated", target: { type: "environment", id, name: e.name }, changes } : null,
    );
    revalidatePath("/admin/environments");
  });
}

/** Replaces the hosts an environment's sandboxes may reach (see docs/security.md). */
export async function setEnvironmentHosts(id: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_environments");
    const env = await environmentOf(actor, id);
    const next = allowedHosts(fd);
    await assertWithinEgressCeiling(env.unitId, next);
    const changes = diffFields({ "Allowed hosts": hostsValue(env.allowedHosts) }, { "Allowed hosts": hostsValue(next) });
    await withAudit(actor, (tx) => tx.update(environments).set({ allowedHosts: next }).where(eq(environments.id, id)), () =>
      changes.length
        ? { action: "environment.hosts_changed", target: { type: "environment", id, name: env.name }, changes, data: presetData(env.allowedHosts ?? DEFAULT_ALLOWED_HOSTS, next) }
        : null,
    );
    revalidatePath("/admin/environments");
  });
}

/**
 * Replaces the config files an environment writes into every sandbox before the agent starts:
 * registry settings such as ~/.npmrc for installs behind a mirror (docs/air-gapped.md). The form
 * posts one `filePath` and one `fileContent` per file, in order. Contents are stored encrypted
 * and never reach the audit log: only the paths do.
 */
export async function setEnvironmentFiles(id: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_environments");
    const env = await environmentOf(actor, id);
    const contents = fd.getAll("fileContent").map(String);
    let next: SandboxFile[];
    try {
      next = normalizeSandboxFiles(fd.getAll("filePath").map((path, i) => ({ path: String(path), content: contents[i] ?? "" })));
    } catch (e) {
      throw new UserError((e as Error).message.replace(/^[a-z]/, (c) => c.toUpperCase()), "filePath");
    }
    const stored = await db.select().from(environmentFiles).where(eq(environmentFiles.environmentId, id)).orderBy(asc(environmentFiles.path));
    // A file that no longer decrypts counts as changed: saving replaces it.
    const before = new Map<string, string | null>();
    for (const f of stored) before.set(f.path, await readStoredSecret(db, env.organizationId, f.contentEnc).catch(() => null));
    const write = next.filter((f) => before.get(f.path) !== f.content);
    const replaced = write.filter((f) => before.has(f.path)).map((f) => f.path);
    const keep = new Set(next.map((f) => f.path));
    const drop = stored.filter((f) => !keep.has(f.path) || replaced.includes(f.path)).map((f) => f.id);
    const values = await Promise.all(write.map(async (f) => ({ environmentId: id, path: f.path, contentEnc: await sealSecret(db, env.organizationId, f.content) })));
    const changes = [
      ...diffFields({ "Config files": listValue(stored.map((f) => f.path)) ?? "None" }, { "Config files": listValue(next.map((f) => f.path)) ?? "None" }),
      ...replaced.map((path) => ({ field: `Contents of ${path}`, before: "Set", after: "Replaced" })),
    ];
    await withAudit(
      actor,
      async (tx) => {
        if (drop.length) await tx.delete(environmentFiles).where(inArray(environmentFiles.id, drop));
        if (values.length) await tx.insert(environmentFiles).values(values);
      },
      () => (changes.length ? { action: "environment.files_changed", target: { type: "environment", id, name: env.name }, changes } : null),
    );
    revalidatePath("/admin/environments");
  });
}

const allowedHosts = (fd: FormData) => {
  const hosts = normalizeAllowlist(field(fd, "allowedHosts"));
  // Hosted: a sandbox may not be let through to an address on our own network. Names are checked by the proxy.
  const problem = allowedHostsProblem(hosts);
  if (problem) throw new UserError(problem, "allowedHosts");
  return hosts;
};

/** Sets how many idle sandboxes workers keep per repository, and how often they rebuild repo snapshots. */
export async function setEnvironmentWarmPool(id: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_environments");
    const env = await environmentOf(actor, id);
    const next = warmSettings(fd);
    const label = (v: { poolSize: number; snapshotIntervalMinutes: number }) => ({ "Warm sandboxes": String(v.poolSize), "Snapshot every (minutes)": String(v.snapshotIntervalMinutes) });
    const changes = diffFields(label(env), label(next));
    await withAudit(actor, (tx) => tx.update(environments).set(next).where(eq(environments.id, id)), () =>
      changes.length ? { action: "environment.warm_pool_changed", target: { type: "environment", id, name: env.name }, changes } : null,
    );
    revalidatePath("/admin/environments");
  });
}

/**
 * Sets what an hour of sandbox time costs in an environment, for the Usage page. Empty clears it
 * (runs then use GUSTWORK_SANDBOX_HOURLY_RATE_USD, else have no sandbox price). Runs keep the rate
 * they started with.
 */
export async function setEnvironmentRate(id: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_environments");
    const env = await environmentOf(actor, id);
    const raw = field(fd, "hourlyRateUsd");
    const next = raw === "" ? null : Number(raw);
    if (next !== null && (!Number.isFinite(next) || next < 0 || next > 1000)) throw new Error("the hourly rate must be a number of dollars from 0 to 1000");
    const label = (v: number | null) => ({ "Hourly rate": v === null ? "Not set" : `$${v}/hour` });
    const changes = diffFields(label(env.hourlyRateUsd), label(next));
    await withAudit(actor, (tx) => tx.update(environments).set({ hourlyRateUsd: next }).where(eq(environments.id, id)), () =>
      changes.length ? { action: "environment.rate_changed", target: { type: "environment", id, name: env.name }, changes } : null,
    );
    revalidatePath("/admin/environments");
  });
}

const warmSettings = (fd: FormData) => ({
  poolSize: wholeNumber(fd, "poolSize", 2, 20),
  snapshotIntervalMinutes: wholeNumber(fd, "snapshotIntervalMinutes", 30, 24 * 60),
});

function wholeNumber(fd: FormData, k: string, fallback: number, max: number) {
  const raw = field(fd, k);
  if (raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > max) throw new Error(`${k} must be a whole number from 0 to ${max}`);
  return n;
}

export async function setDefaultEnvironment(id: string) {
  return attempt(async () => {
    const actor = await authorize("manage_environments");
    const env = await environmentOf(actor, id);
    if (env.unitId) throw new UserError("The default environment is for the whole organization, so it can't be one a business unit owns.");
    const [previous] = await db.select({ name: environments.name }).from(environments).where(eq(environments.isDefault, true));
    await withAudit(
      actor,
      async (tx) => {
        await tx.update(environments).set({ isDefault: false });
        await tx.update(environments).set({ isDefault: true }).where(eq(environments.id, id));
      },
      { action: "environment.default_changed", target: { type: "environment", id, name: env.name }, changes: [{ field: "Default environment", before: previous?.name ?? null, after: env.name }] },
    );
    revalidatePath("/admin/environments");
  });
}

export async function deleteEnvironment(id: string) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_environments");
    const env = await environmentOf(actor, id);
    await withAudit(actor, (tx) => tx.delete(environments).where(eq(environments.id, id)), {
      action: "environment.deleted",
      target: { type: "environment", id, name: env.name },
      data: { image: env.image },
    });
    revalidatePath("/admin/environments");
  });
}

// ── Admin: team access and budgets (#16, docs/access-and-budgets.md) ───────

/**
 * Team > Access: which models, environments and tools the team's workspaces may use.
 * Granting any of them needs the permission to manage all three, so a role can't hand out what it can't manage.
 */
export async function setTeamAccess(teamId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_models");
    const [team] = isUuid(teamId) ? await db.select().from(teams).where(and(eq(teams.id, teamId), eq(teams.organizationId, actor.organizationId))) : [];
    if (!team) throw new Error("team not found");
    // A unit's admin narrows what the unit's own teams use. What the unit may use at all is the organization's to share (setUnitAccess).
    for (const p of ["manage_models", "manage_environments", "manage_tools"] as const) await enforceIn(actor, p, { unitId: team.unitId });
    const { access, changes } = await accessChange(actor, team.access, fd);
    await withAudit(actor, (tx) => tx.update(teams).set({ access }).where(eq(teams.id, team.id)), () =>
      changes.length ? { action: "team.access_changed", target: { type: "team", id: team.id, name: team.name }, changes } : null,
    );
    revalidatePath("/", "layout");
  });
}

const DEFAULT_FIELDS = [
  { key: "model", label: "Model", permission: "manage_models" },
  { key: "environmentId", label: "Environment", permission: "manage_environments" },
  { key: "execution", label: "Hand-off", permission: "manage_blueprints" },
  { key: "reviewers", label: "Reviewers", permission: "manage_reviewers" },
] as const satisfies readonly { key: keyof TeamDefaults; label: string; permission: AnyPermission }[];

/**
 * Team > Defaults (gustwork#220): the model, environment, hand-off blueprint and reviewers the
 * team's workspaces start from. Each field needs its own permission, checked only when it changes
 * ("Manage blueprints" for the hand-off, held by role only), and each default must be within the
 * team's Access. A field the form leaves out (disabled for this person) keeps its value.
 */
export async function setTeamDefaults(teamId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await currentUser();
    // Refused at once unless the person may change at least one of them somewhere.
    if (!DEFAULT_FIELDS.some((f) => canAnywhere(actor, f.permission))) await enforce(actor, check(actor, "manage_models"), "manage_models");
    const [team] = isUuid(teamId) ? await db.select().from(teams).where(and(eq(teams.id, teamId), eq(teams.organizationId, actor.organizationId))) : [];
    if (!team) throw new Error("team not found");
    const before = parseTeamDefaults(team.defaults);
    const execution = field(fd, "execution");
    if (execution && !isHandoffExecution(execution)) throw new Error("pick how hand-offs run");
    const next: TeamDefaults = {
      model: fd.has("model") ? field(fd, "model") || null : before.model,
      environmentId: fd.has("environment") ? field(fd, "environment") || null : before.environmentId,
      execution: fd.has("execution") ? (isHandoffExecution(execution) ? execution : null) : before.execution,
      reviewers: fd.has("reviewersField") ? [...new Set(fd.getAll("reviewers").map(String).filter(Boolean))] : before.reviewers,
    };
    if (!next.reviewers?.length) next.reviewers = null;
    const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    for (const f of DEFAULT_FIELDS) if (!same(before[f.key], next[f.key])) await enforceIn(actor, f.permission, { unitId: team.unitId });
    const [provs, envs, reviewers, access] = await Promise.all([
      enabledProviders(),
      db.select({ id: environments.id, name: environments.name, unitId: environments.unitId }).from(environments),
      reviewerChoices(),
      teamAccess(),
    ]);
    const me = access.find((t) => t.id === team.id) ?? { id: team.id, name: team.name, access: team.access, unitId: team.unitId };
    // Only what changed is checked: a default that Access narrowed away since is skipped by pickers, not a reason to refuse other changes.
    const changed: TeamDefaults = Object.fromEntries(DEFAULT_FIELDS.filter((f) => !same(before[f.key], next[f.key])).map((f) => [f.key, next[f.key]]));
    const d = checkTeamDefaults(me, changed, { providers: provs, environments: envs, reviewers });
    if (!d.allowed) throw new UserError(d.reason, d.field === "environmentId" ? "environment" : d.field);
    const modelName = (value: string) => {
      const [providerId, model] = value.split("::");
      const provider = provs.find((p) => p.id === providerId);
      return provider ? `${model} (${provider.name})` : (model ?? value);
    };
    const show = (v: TeamDefaults) => ({
      Model: v.model ? modelName(v.model) : "Organization default",
      Environment: v.environmentId ? (envs.find((e) => e.id === v.environmentId)?.name ?? "removed") : "Organization default",
      "Hand-off": v.execution === "single" ? "One pull request" : v.execution === "stack" ? "A pull request stack" : "Organization default",
      Reviewers: v.reviewers?.length ? v.reviewers.join(", ") : "Blueprint default",
    });
    const changes = diffFields(show(before), show(next));
    await withAudit(actor, (tx) => tx.update(teams).set({ defaults: next }).where(eq(teams.id, team.id)), () =>
      changes.length ? { action: "team.defaults_changed", target: { type: "team", id: team.id, name: team.name }, changes } : null,
    );
    revalidatePath("/", "layout");
  });
}

/** "New budget" on Settings > Usage. */
export async function createBudget(fd: FormData) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_budgets");
    const [kind, scopeId = ""] = required(fd, "scope").split(":");
    if (kind !== "org" && kind !== "team" && kind !== "provider" && kind !== "person" && kind !== "unit") throw new Error("pick what the budget covers");
    // The organization's, a person's and a business unit's budgets are the organization's (gustwork#224);
    // a team's or a provider's belongs to whoever owns the team or provider.
    if (kind === "org" || kind === "person" || kind === "unit") await enforceIn(actor, "manage_budgets", {});
    const amountUsd = Number(required(fd, "amount"));
    if (!Number.isInteger(amountUsd) || amountUsd <= 0) throw new Error("The monthly amount must be a whole number of dollars above 0");
    if (amountUsd > MAX_BUDGET_USD) throw new Error(`The monthly amount can be at most ${formatUsd(MAX_BUDGET_USD)}`);
    const alertAt = [...new Set(fd.getAll("alertAt").map(Number))].filter((n) => (ALERT_LEVELS as readonly number[]).includes(n)).sort((a, b) => a - b);
    const webhook = field(fd, "slackWebhook");
    // A reference is followed here: what it names must be a Slack webhook too, not some other secret.
    const webhookProblem = webhook ? await slackWebhookProblem(webhook) : null;
    if (webhookProblem) throw new UserError(webhookProblem, "slackWebhook");
    let name = "the organization";
    if (kind === "team") {
      const [t] = isUuid(scopeId) ? await db.select({ name: teams.name, unitId: teams.unitId }).from(teams).where(and(eq(teams.id, scopeId), eq(teams.organizationId, actor.organizationId))) : [];
      if (!t) throw new Error("team not found");
      await enforceIn(actor, "manage_budgets", { unitId: t.unitId });
      name = t.name;
    }
    if (kind === "provider") {
      const [p] = isUuid(scopeId) ? await db.select({ name: providers.name, unitId: providers.unitId }).from(providers).where(eq(providers.id, scopeId)) : [];
      if (!p) throw new Error("provider not found");
      await enforceIn(actor, "manage_budgets", { unitId: p.unitId });
      name = p.name;
    }
    if (kind === "person") {
      const [u] = isUuid(scopeId) ? await db.select({ name: users.name }).from(users).where(and(eq(users.id, scopeId), eq(users.organizationId, actor.organizationId))) : [];
      if (!u) throw new Error("person not found");
      name = u.name;
    }
    if (kind === "unit") {
      const [u] = isUuid(scopeId) ? await db.select({ name: businessUnits.name }).from(businessUnits).where(eq(businessUnits.id, scopeId)) : [];
      if (!u) throw new Error("business unit not found");
      name = u.name;
    }
    const blocks = field(fd, "whenReached") === "block";
    // A provider's budget limits calls to it; sandbox time isn't a provider's (gustwork#224).
    const includesSandbox = kind !== "provider" && field(fd, "counts") === "model_and_sandbox";
    const slackWebhookEnc = webhook ? await sealInput(actor.organizationId, webhook, "slackWebhook") : null;
    await withAudit(
      actor,
      async (tx) =>
        (
          await tx
            .insert(budgets)
            .values({
              organizationId: actor.organizationId,
              scope: kind,
              teamId: kind === "team" ? scopeId : null,
              providerId: kind === "provider" ? scopeId : null,
              userId: kind === "person" ? scopeId : null,
              unitId: kind === "unit" ? scopeId : null,
              amountUsd,
              includesSandbox,
              alertAt,
              blocks,
              notifyLeads: fd.get("notifyLeads") !== null,
              notifyAdmins: fd.get("notifyAdmins") !== null,
              slackWebhookEnc,
              // Budget floors (gustwork#190): set by someone who manages budgets for the whole organization, a unit's admin can't remove it.
              setByOrganization: check(actor, "manage_budgets").allowed,
            })
            .returning({ id: budgets.id })
        )[0]!,
      // The webhook URL is a credential: the audit log only says whether one is set.
      (b) => ({ action: "budget.created", target: { type: "budget", id: b.id, name }, data: { scope: kind, amount: formatUsd(amountUsd), blocks, includesSandbox, alertAt, slackWebhook: !!webhook, setByOrganization: check(actor, "manage_budgets").allowed } }),
    );
    revalidatePath("/", "layout");
  });
}

/**
 * "Cap per run" on Admin → Usage (gustwork#197): the most one run may spend on models, in dollars.
 * Empty removes the organization's own cap. Never above the install's GUSTWORK_RUN_BUDGET_USD.
 */
export async function setRunBudget(fd: FormData) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_budgets");
    await enforceIn(actor, "manage_budgets", {});
    const typed = field(fd, "runBudgetUsd");
    const usd = typed === "" ? null : Number(typed);
    const problem = usd === null ? null : runCapProblem(usd, installCaps());
    if (problem) throw new UserError(problem, "runBudgetUsd");
    const [org] = await db.select({ name: organizations.name, runBudgetUsd: organizations.runBudgetUsd }).from(organizations).where(eq(organizations.id, actor.organizationId));
    if (!org) throw new Error("organization not found");
    const label = (v: number | null) => (v === null ? "No dollar cap" : formatUsd(v));
    const changes = diffFields({ "Cap per run": label(org.runBudgetUsd) }, { "Cap per run": label(usd) });
    await withAudit(actor, (tx) => tx.update(organizations).set({ runBudgetUsd: usd }).where(eq(organizations.id, actor.organizationId)), () =>
      changes.length ? { action: "organization.run_budget_changed", target: { type: "organization", id: actor.organizationId, name: org.name }, data: { usd, amount: usd === null ? null : formatUsd(usd) }, changes } : null,
    );
    revalidatePath("/", "layout");
  });
}

export async function deleteBudget(id: string) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_budgets");
    const [row] = isUuid(id)
      ? await db
          .select({ b: budgets, team: teams.name, provider: providers.name, person: users.name, unit: businessUnits.name, teamUnit: teams.unitId, providerUnit: providers.unitId })
          .from(budgets)
          .leftJoin(teams, eq(budgets.teamId, teams.id))
          .leftJoin(providers, eq(budgets.providerId, providers.id))
          .leftJoin(users, eq(budgets.userId, users.id))
          .leftJoin(businessUnits, eq(budgets.unitId, businessUnits.id))
          .where(and(eq(budgets.id, id), eq(budgets.organizationId, actor.organizationId)))
      : [];
    if (!row) throw new Error("budget not found");
    await enforceIn(actor, "manage_budgets", { unitId: row.b.scope === "team" ? row.teamUnit : row.b.scope === "provider" ? row.providerUnit : null });
    const floor = check(actor, "manage_budgets").allowed ? null : budgetFloorDeleteProblem(row.b);
    if (floor) throw new ForbiddenError(floor);
    const name =
      row.b.scope === "team"
        ? (row.team ?? "a deleted team")
        : row.b.scope === "provider"
          ? (row.provider ?? "a deleted provider")
          : row.b.scope === "person"
            ? (row.person ?? "a removed person")
            : row.b.scope === "unit"
              ? (row.unit ?? "a deleted business unit")
              : "the organization";
    await withAudit(actor, (tx) => tx.delete(budgets).where(eq(budgets.id, id)), {
      action: "budget.deleted",
      target: { type: "budget", id, name },
      data: { scope: row.b.scope, amount: formatUsd(row.b.amountUsd), blocks: row.b.blocks },
    });
    revalidatePath("/", "layout");
  });
}

/**
 * "Close month" on Settings > Usage (gustwork#224): freezes who the month's runs are charged to, so
 * moving a team or changing a cost centre later leaves its chargeback as it is. Only a month that
 * has ended, by someone who manages budgets for the whole organization. Closing again refreshes it.
 */
export async function closeChargebackMonth(month: string) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_budgets");
    await enforceIn(actor, "manage_budgets", {});
    if (!isMonth(month)) throw new Error("pick a month");
    if (month >= monthOf(new Date())) throw new UserError("Only a month that has ended can be closed.");
    await withAudit(actor, (tx) => closeMonth(tx, month, actor.id), (runs) => ({
      action: "chargeback.month_closed",
      target: { type: "organization", id: actor.organizationId, name: month },
      data: { month, runs },
    }));
    revalidatePath("/admin/usage");
  });
}

/** "Reopen month": the month reads as teams and cost centres are set up now until it is closed again. Audited. */
export async function reopenChargebackMonth(month: string) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_budgets");
    await enforceIn(actor, "manage_budgets", {});
    if (!isMonth(month)) throw new Error("pick a month");
    await withAudit(actor, async (tx) => {
      if (!(await reopenMonth(tx, month, actor.id))) throw new UserError(`${month} isn't closed.`);
    }, {
      action: "chargeback.month_reopened",
      target: { type: "organization", id: actor.organizationId, name: month },
      data: { month },
    });
    revalidatePath("/admin/usage");
  });
}
