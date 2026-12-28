/**
 * What a sweep (sweep.ts) runs on: two sides with one of everything a team has, seeded alike, so that
 * whose it is is the only difference between them. And what to send as a parameter or a form field of
 * a given name: the side's own thing of that kind, or a plain value that passes validation.
 */
import { createHash } from "node:crypto";
import { schema as s, type Db } from "@gustwork/db";
import type { PgTable } from "drizzle-orm/pg-core";
import type { Route } from "./sweep";

const DAY = 86_400_000;
const later = (ms = DAY) => new Date(Date.now() + ms);
export const hash = (token: string) => createHash("sha256").update(token).digest("hex");

/** Adds one row to a table of `organizationId`. */
export const adder =
  (system: Db, organizationId: string) =>
  async <T extends PgTable>(table: T, values: Omit<T["$inferInsert"], "organizationId">): Promise<T["$inferSelect"]> =>
    (await system.insert(table).values({ organizationId, ...values } as never).returning())[0] as T["$inferSelect"];

export interface Names {
  /** In every text that is only theirs: a session's title, a plan, a repository. */
  secret: string;
  /** In what the whole organization may read: the names of people, teams, units, eval sets and reviewers. */
  open: string;
  /** In what their business unit owns, which a guest team doesn't see either: models, tools, budgets. Default: `secret`. */
  vault?: string;
}

/** What only a whole organization has, for tenancy.test.ts. Not set where both sides are in one organization. */
export interface OrganizationRows {
  org: string;
  orgName: string;
  slug: string;
  owner: string;
  role: string;
  identityProvider: string;
  groupMapping: string;
  scimGroup: string;
  scimToken: string;
  domain: string;
  auditStream: string;
  supportGrant: string;
  installation: number;
  userCode: string;
  invitationToken: string;
  inviteLinkToken: string;
  /** Owned by no business unit: a model provider, by name and by id, and an environment. */
  sharedProvider: string;
  sharedProviderId: string;
  sharedEnvironment: string;
  emptyUnit: string;
  admin: string;
  ownerEmail: string;
  signInToken: string;
  signInCode: string;
}
export type Side = Awaited<ReturnType<typeof seedSide>> & Partial<OrganizationRows>;

/**
 * One side: a business unit with a team, and one of everything the two have. `author` made it all and is
 * who it waits for, so their own edits, reviews and answers are allowed; by default that is the team's lead.
 */
export async function seedSide(system: Db, organizationId: string, names: Names, author?: string) {
  const add = adder(system, organizationId);
  const { secret, open, vault = secret } = names;
  const slug = secret.toLowerCase();
  const mail = open.toLowerCase();
  const vaultSlug = vault.toLowerCase();
  const channel = `C${secret.toUpperCase().padEnd(8, "0")}`;

  const unit = await add(s.businessUnits, { name: `${open} Unit`, costCentre: `${vault}-100` });
  const team = await add(s.teams, { name: `${open} Team`, unitId: unit.id });
  // Nobody is in this one: it is a guest of the team, and can be deleted.
  const otherTeam = await add(s.teams, { name: `${open} Other team`, unitId: unit.id });
  const lead = await add(s.users, { name: `${open} Lead`, email: `lead@${mail}.test`, role: "member" });
  const member = await add(s.users, { name: `${open} Member`, email: `member@${mail}.test`, role: "member" });
  await add(s.teamMembers, { teamId: team.id, userId: lead.id, lead: true });
  const former = await add(s.users, { name: `${open} Former`, email: `former@${mail}.test`, role: "member", status: "removed", removedAt: new Date() });
  await add(s.teamMembers, { teamId: team.id, userId: member.id });
  await add(s.businessUnitAdmins, { unitId: unit.id, userId: lead.id });
  const by = author ?? lead.id;

  // What is only one person's.
  const passkey = await add(s.passkeys, { userId: by, credentialId: `${slug}-credential`, publicKey: `${secret} key`, name: `${secret} laptop` });
  const authSession = await add(s.authSessions, { userId: by, tokenHash: hash(`${secret}-other-session`), userAgent: `${secret} browser`, expiresAt: later() });
  const apiToken = await add(s.apiTokens, { userId: by, name: `${secret} token`, tokenHash: hash(`gustwork_${slug}`), scopes: ["read"], expiresAt: later() });
  await add(s.notificationSettings, { userId: member.id });

  // What the unit owns.
  const provider = await add(s.providers, { unitId: unit.id, name: `${vault} Models`, protocol: "anthropic", baseUrl: `https://${vaultSlug}.example`, models: ["m"] });
  const mcp = await add(s.mcpServers, { unitId: unit.id, name: `${vaultSlug}-tools`, url: `https://${vaultSlug}.example/mcp`, description: `${vault} tools` });
  const environment = await add(s.environments, { unitId: unit.id, name: `${vaultSlug}-env`, image: `${vaultSlug}.example/image:1` });
  await add(s.environmentFiles, { environmentId: environment.id, path: `~/${vaultSlug}`, contentEnc: `${vault} file` });
  const budget = await add(s.budgets, { scope: "team", teamId: team.id, amountUsd: 100 });
  await add(s.budgetAlerts, { budgetId: budget.id, month: "2026-01", percent: 80 });
  const repoRule = await add(s.repositoryOwners, { unitId: unit.id, pattern: `${slug}/*` });
  await add(s.ownershipRules, { name: `${slug}-rule`, pattern: `${slug}/owned-*`, teamId: team.id });
  const invitation = await add(s.invitations, { email: `new@${mail}.test`, tokenHash: hash(`${secret}-invitation`), teamIds: [team.id], invitedBy: by, expiresAt: later() });
  const joinRequest = await add(s.joinRequests, { name: `${open} Applicant`, email: `applicant@${mail}.test`, teamId: team.id });
  const reviewer = await add(s.customReviewers, { unitId: unit.id, name: `${mail}-reviewer`, createdBy: by });
  const reviewerVersion = await add(s.reviewerVersions, { reviewer: reviewer.name, version: 1, prompt: `${vault} prompt`, createdBy: by });
  await add(s.reviewerLive, { reviewer: reviewer.name, versionId: reviewerVersion.id });
  await add(s.chargebackRuns, { month: "2026-01", runId: unit.id, teamId: team.id, teamName: `${vault} Team`, unitId: unit.id, unitName: `${vault} Unit`, costCentre: `${vault}-100` });
  const serviceAccount = await add(s.serviceAccounts, { name: `${vaultSlug}-bot`, ownerTeamId: team.id, scopes: ["runs:read", "deployments:write", "test-maps:write"], createdBy: by });
  const auditEvent = await add(s.auditEvents, { action: "team.renamed", category: "people", summary: `Renamed ${vault} Team`, actorId: lead.id, actorName: `${open} Lead`, actorKind: "person", targetType: "team", targetId: team.id, targetName: `${vault} Team` });

  // The team's repository, and what Gustwork knows about it.
  const repo = `${slug}/api`;
  const workspace = await add(s.workspaces, { teamId: team.id, name: `${secret} Workspace`, repo, createdBy: by, requiredApprovals: 0, authorCanApprove: true, reviewCap: 1 });
  const linked = await add(s.workspaces, { teamId: team.id, name: `${secret} Second workspace`, repo: `${slug}/web`, createdBy: by });
  await add(s.workspaceGuests, { workspaceId: linked.id, teamId: otherTeam.id, level: "view" });
  const serviceAccountToken = await add(s.serviceAccountTokens, { serviceAccountId: serviceAccount.id, name: `${slug} token`, tokenHash: hash(`gustwork_svc_${slug}`), workspaceIds: [workspace.id], expiresAt: later() });
  const blueprint = await add(s.workspaceBlueprints, { workspaceId: workspace.id, path: `.gustwork/blueprints/${slug}.yaml`, name: `${slug}-research`, source: `name: ${slug}-research\nuse: research\nsteps:\n  - { id: look, kind: agent, prompt: Look into it }\n` });
  const docs = { repo: `${slug}/docs`, ref: "main", path: "docs" };
  const docSource = await add(s.docSources, { workspaceId: workspace.id, kind: "github", name: `${secret} docs`, config: docs });
  const notion = await add(s.docSources, { workspaceId: workspace.id, kind: "notion", name: `${secret} notes`, config: {} as never, status: "failed", errorKind: "auth" });
  await add(s.docPages, { sourceId: docSource.id, uri: `${slug}/page`, title: `${secret} page`, url: `https://${slug}.example/page`, content: `${secret} secret docs` });
  const codeRepo = await add(s.codeRepos, { repo });
  await add(s.codeFiles, { repoId: codeRepo.id, path: "a.ts", size: 1, content: `${secret} code` });
  await add(s.codeSymbols, { repoId: codeRepo.id, path: "a.ts", name: `${secret}Symbol`, kind: "function", line: 1 });
  await add(s.testMaps, { repo, commit: "abc", source: "upload", map: { version: 1, files: [], tests: {} } as never, tests: 0, files: 0 });
  await add(s.readinessReports, { workspaceId: workspace.id, report: { level: "supervised", gates: [], flaky: [], computedAt: new Date().toISOString(), note: `${secret} report` } as never });
  await add(s.slackChannels, { channelId: channel, name: `${slug}-channel`, workspaceId: workspace.id });
  await add(s.trackerProjects, { tracker: "linear", project: secret.toUpperCase().slice(0, 5), workspaceId: workspace.id });

  // Sessions: one whose agent is busy, one whose stack stopped, one with a plan nobody has handed off.
  const steps = (n: number) => `# ${secret} plan\n\n${Array.from({ length: n }, (_, i) => `### PR ${i + 1} — ${secret} step ${i + 1}\n\nDo it.\n`).join("\n")}`;
  const runOf = { workspaceId: workspace.id, blueprint: "implement-stack", model: "m", harness: "auto", providerId: provider.id, createdBy: by, teamId: team.id, branchPrefix: "gustwork/" } as const;
  const sandbox = { sandboxId: `${slug}-box`, sandboxEndpoints: { terminal: `wss://${slug}.example`, ssh: { host: `${slug}.example`, port: 22, fingerprint: secret } }, sandboxExpiresAt: later() };
  const session = async (title: string) => add(s.sessions, { workspaceId: workspace.id, title: `${secret} ${title}`, createdBy: by });
  const planIn = async (sessionId: string, version: number, status: "draft" | "handed_off") => {
    const plan = await add(s.plans, { sessionId, title: `${secret} plan`, status });
    const versions = [];
    for (let v = 1; v <= version; v++) versions.push(await add(s.planVersions, { planId: plan.id, version: v, content: steps(v + 1), createdBy: by }));
    return { plan, first: versions[0]!, latest: versions.at(-1)! };
  };

  const busy = await session("busy session");
  const running = await add(s.runs, { ...runOf, ...sandbox, sessionId: busy.id, status: "running", branch: `gustwork/${slug}`, inputs: { title: `${secret} run` }, startedAt: new Date() });
  const queued = await add(s.messages, { sessionId: busy.id, role: "user", content: `${secret} queued message`, authorId: by, status: "queued", meta: { queued: { mode: "plan", providerId: provider.id, model: "m" } } as never });
  await add(s.runEvents, { runId: running.id, event: { type: "log", message: `${secret} log` } });
  await add(s.runEvents, { runId: running.id, event: { type: "agent.activity", text: `${secret} activity`, kind: "text" } as never });
  await add(s.sandboxSessions, { runId: running.id, userId: by, userName: `${open} Lead`, via: "ssh", tokenHash: hash(`${secret}-sandbox`), expiresAt: later() });
  await add(s.usageEvents, { kind: "sandbox_seconds", quantity: "60", runId: running.id });
  const call = await add(s.modelCalls, { runId: running.id, providerId: provider.id, userId: by, model: "m", requestedModel: "m", path: `/${slug}`, status: 200, latencyMs: 5 });
  await add(s.modelCallBodies, { callId: call.id, request: `${secret} request`, response: `${secret} response` });
  await add(s.slackThreads, { channelId: channel, threadTs: `${slug}.1`, sessionId: busy.id, startedBySlackId: `U${secret.toUpperCase()}` });
  await add(s.notificationMutes, { userId: member.id, sessionId: busy.id });

  const stopped = await session("stopped session");
  const old = await planIn(stopped.id, 2, "handed_off");
  const stack = await add(s.runs, { ...runOf, ...sandbox, sessionId: stopped.id, planVersionId: old.first.id, status: "needs_human", branch: `gustwork/${slug}-stack`, inputs: { plan: old.first.content, title: `${secret} stack` }, finishedAt: new Date() });
  await add(s.messages, { sessionId: stopped.id, role: "user", content: `${secret} said this`, authorId: by });
  const question = await add(s.messages, { sessionId: stopped.id, role: "assistant", kind: "question", content: `${secret} question?`, runId: stack.id });
  await add(s.stackItems, { runId: stack.id, position: 1, number: 1, title: `${secret} step 1`, branch: `gustwork/${slug}-stack/1`, state: "in_review", prNumber: 7, prUrl: `https://github.com/${repo}/pull/7` });
  await add(s.stackItems, { runId: stack.id, position: 2, number: 2, title: `${secret} step 2`, branch: `gustwork/${slug}-stack/2`, state: "failed" });
  await add(s.runWip, { runId: stack.id, step: "implement", anchor: "abc", patch: `${secret} patch` });
  const pullRequest = await add(s.pullRequests, { runId: stack.id, workspaceId: workspace.id, repo, number: 7, url: `https://github.com/${repo}/pull/7`, title: `${secret} PR`, base: "main", head: `gustwork/${slug}-stack/1`, draft: true, authorId: by, reviewerId: by });
  const deployment = await add(s.deployments, { source: "api", repo, sha: "abc", environment: `${slug}-prod`, status: "failure", runId: stack.id, pullRequestId: pullRequest.id });

  // A stack one of whose pull requests was closed by hand, waiting for an answer.
  const closed = await add(s.runs, { ...runOf, sessionId: stopped.id, status: "needs_human", branch: `gustwork/${slug}-closed`, inputs: { title: `${secret} closed stack` }, finishedAt: new Date() });
  await add(s.stackItems, { runId: closed.id, position: 1, number: 1, title: `${secret} step 1`, branch: `gustwork/${slug}-closed/1`, state: "skipped", prNumber: 8, afterClose: "ask" });
  await add(s.stackItems, { runId: closed.id, position: 2, number: 2, title: `${secret} step 2`, branch: `gustwork/${slug}-closed/2`, state: "in_review", prNumber: 9 });
  // One held back by the review cap, and one somebody is driving.
  const held = await add(s.runs, { ...runOf, sessionId: (await session("held session")).id, status: "queued", branch: `gustwork/${slug}-held`, heldForReviewAt: new Date() });
  const driven = await add(s.runs, { ...runOf, ...sandbox, sessionId: (await session("driven session")).id, status: "taken_over", branch: `gustwork/${slug}-driven`, startedAt: new Date() });
  await add(s.takeovers, { runId: driven.id, userId: by, userName: `${open} Lead`, startedAt: new Date() });

  const planned = await session("planned session");
  const { plan, latest: planVersion } = await planIn(planned.id, 1, "draft");
  await add(s.planReviews, { planVersionId: planVersion.id, reviewerId: member.id, reviewerName: `${open} Member`, body: `${secret} review` });
  const comment = await add(s.comments, { planVersionId: planVersion.id, quote: `${secret} quote`, body: `${secret} comment`, authorId: by });
  await add(s.notifications, { userId: lead.id, event: "reply", tier: "updates", groupKey: `${slug}-lead`, workspaceId: workspace.id, sessionId: planned.id, title: `${secret} notice`, latest: `${secret} latest`, href: "/" });
  const notification = await add(s.notifications, { userId: by, event: "reply", tier: "updates", groupKey: `${slug}-author`, workspaceId: workspace.id, sessionId: planned.id, title: `${secret} notice`, latest: `${secret} latest`, href: "/" });
  const hold = await add(s.legalHolds, { kind: "session", targetId: busy.id, targetName: `${secret} busy session`, reason: `${secret} dispute`, placedByName: "Olive" });

  // Evals: the set's name is for everyone, its pull requests only for who can open their workspace.
  const evalSet = await add(s.evalSets, { name: `${open} evals` });
  const evalCase = await add(s.evalCases, { evalSetId: evalSet.id, workspaceId: workspace.id, prNumber: 7, type: "incident", title: `${secret} case`, status: "ready", culprit: { path: "x.ts", startLine: 1, endLine: 1, note: `${secret} culprit` }, headSha: "abcdef0", diff: `diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+${secret}\n` });
  const evalRun = await add(s.evalRuns, { evalSetId: evalSet.id, reviewer: "correctness", versions: [{ key: "builtin", label: "Built-in" }] as never, providerId: provider.id, model: "m", createdBy: by });
  const evalResult = await add(s.evalResults, { evalRunId: evalRun.id, evalCaseId: evalCase.id, versionKey: "builtin", status: "ok", comments: [{ path: "a", line: 1, quote: "", severity: "high", near: true, judged: null, body: `${secret} finding` }] as never });

  return {
    unit: unit.id, team: team.id, otherTeam: otherTeam.id, lead: lead.id, member: member.id, former: former.id, passkey: passkey.id, authSession: authSession.id, apiToken: apiToken.id, auditEvent: auditEvent.id, provider: provider.id, providerName: provider.name, mcp: mcp.id, environment: environment.id, budget: budget.id, repoRule: repoRule.id,
    invitation: invitation.id, joinRequest: joinRequest.id, reviewer: reviewer.name, reviewerVersion: reviewerVersion.id, serviceAccount: serviceAccount.id, serviceAccountToken: serviceAccountToken.id, serviceToken: `gustwork_svc_${slug}`,
    // Their own fork would have to be looked up on GitHub.
    repo, fork: author ? "" : repo, workspace: workspace.id, workspaceName: workspace.name, linked: linked.id, blueprint: blueprint.id, docSource: docSource.id, notion: notion.id, codeRepo: codeRepo.id,
    slackChannel: channel, trackerProject: secret.toUpperCase().slice(0, 5),
    busy: busy.id, running: running.id, question: question.id, queued: queued.id, stopped: stopped.id, stack: stack.id, newerVersion: old.latest.id, pullRequest: pullRequest.id, deployment: deployment.id,
    closed: closed.id, held: held.id, driven: driven.id, planned: planned.id, plan: plan.id, planVersion: planVersion.id, comment: comment.id, notification: notification.id, hold: hold.id,
    evalSet: evalSet.id, evalCase: evalCase.id, evalRun: evalRun.id, evalResult: evalResult.id,
  };
}

/** Every id a side has. */
export const idsOf = (side: object) => Object.values(side).filter((v): v is string => typeof v === "string" && /^[0-9a-f-]{36}$/.test(v));

// ── What to send ────────────────────────────────────────────────────────────────────────────

/**
 * What to send for a parameter or form field, by its name: every value worth trying, the likeliest
 * first. Names that say nothing get every id of the side as a parameter, and a plain text in a form.
 */
function values(x: Side): Record<string, unknown[]> {
  const model = `${x.provider}::m`;
  return {
    // Whose it is.
    workspaceId: [x.workspace, x.linked], workspace: [x.workspace], linked: [x.linked], sessionId: [x.busy, x.stopped, x.planned], session: [x.planned], messageId: [x.question, x.queued],
    runId: [x.running, x.stack, x.closed, x.held, x.driven], planId: [x.plan], planVersionId: [x.planVersion, x.newerVersion], threadId: [x.comment], commentId: [x.comment], prId: [x.pullRequest], deploymentId: [x.deployment],
    blueprintId: [x.blueprint], sourceId: [x.docSource, x.notion], teamId: [x.team], unitId: [x.unit], userId: [x.member, x.lead], ownerTeamId: [x.team], teams: [x.team], leads: [x.team], caseId: [x.evalCase], resultId: [x.evalResult],
    setId: [x.evalSet], evalSetId: [x.evalSet], inviteId: [x.invitation], requestId: [x.joinRequest], ruleId: [x.repoRule], holdId: [x.hold], channelId: [x.slackChannel], project: [x.trackerProject], repo: [x.repo], ids: [[x.notification]],
    passkeyId: [x.passkey], tokenId: [x.apiToken], eventId: [x.auditEvent], accountId: [x.serviceAccount], pick: [x.repo],
    model: [model], modelValue: [model], fallback: [model], environment: [x.environment], providerId: [x.provider], reviewer: [x.reviewer], versionKey: [x.reviewerVersion, "builtin"], versions: [x.reviewerVersion],
    scope: [`team:${x.team}`, `unit:${x.unit}`, `provider:${x.provider}`], target: [`team:${x.team}`], workspaces: [x.workspace], confirm: [x.workspaceName], repos: [x.repo], fork: [x.fork], submodules: [x.repo],
    // The same whoever's side it is.
    _prev: [null], _fd: [undefined], position: [2, 1], choice: ["keep"], index: [0], label: ["useful"], resolved: [true], enabled: [false], requireSso: [true], excluded: [true], approve: [true], lead: [true], hidden: [true], discard: [true],
    quote: ["Do it."], body: ["from the caller"], question: ["from the caller"], query: ["m"], tracker: ["linear"], kind: ["session"], step: ["github"], month: ["2026-01"], code: [x.userCode ?? "BCDF-GHJK"], token: [x.invitationToken ?? "nope"], mailed: [""], next: ["/"],
    roleId: [x.role], grantId: [x.supportGrant], streamId: [x.auditStream], installationId: [x.installation ?? 1],
    mode: ["plan"], name: ["from-the-caller"], description: ["from the caller"], role: [x.role ?? "member"], basedOn: ["member"], email: ["new@callers.test"], emails: ["new@callers.test"], prNumber: ["7"], prs: ["7"], type: ["clean"],
    amount: ["5"], decision: ["approve"], level: ["view"], branchPattern: ["bot/{slug}"], baseBranch: ["main"], ref: ["main"], path: ["docs"], paths: ["docs"], fix: ["local_checks"], execution: ["stack"], base: ["main"],
    concurrentRuns: ["2"], reviewCap: ["9"], modelsMode: ["selected"], environmentsMode: ["selected"], toolsMode: ["selected"], sessions: ["20"], messages: ["20"], run_events: ["20"], sandbox_logs: ["20"], model_call_bodies: ["20"], doc_pages: ["20"], archived_code_index: ["20"], maxFixes: ["2"], maxComments: ["5"], minSeverity: ["should_fix"], requiredApprovals: ["1"], autoReview: ["agent"], starters: ["host"], authorEmail: ["bot@callers.test"], image: ["ghcr.io/callers/image:1"],
    url: ["https://callers.example/mcp"], poolSize: ["1"], snapshotIntervalMinutes: ["30"], hourlyRateUsd: ["1"], filePath: ["~/x"], reviewers: ["correctness"], alertAt: ["80"], slackWebhook: [""], runs: ["keep"], access: ["read"], days: ["30"],
    awayUntil: [""], timezone: ["Europe/Amsterdam"], workStart: ["09:00"], workEnd: ["17:00"], models: ["m"], authorization: [""], apiKey: [""], costCentre: ["100"], pattern: ["callers/*"], reposMode: ["all"], codeHost: [""],
    githubLogin: ["casey"], task: ["missing-test"], baseUrl: ["https://callers.example"], protocol: ["anthropic"], userCode: [x.userCode ?? "BCDF-GHJK"], domain: ["callers.test"], domains: ["callers.test"], allowedHosts: ["callers.example"],
    issuer: ["https://sso.callers.example"], startLine: ["1"], endLine: ["1"], incidentUrl: [""], date: ["2027-01-01"], minPlanApprovals: ["1"], runBudgetUsd: ["5"], approvals: ["1"], from: ["gustwork@callers.test"], host: ["mail.callers.test"], port: ["587"],
    security: ["starttls"], secret: ["from the caller, long enough to pass"], backend: ["builtin"], harness: [""], reviewersField: ["1"], permissions: ["comment"], scopes: ["runs:read"], prices: [""], unitImages: ["ghcr.io/callers/*"], unitModelEndpoints: ["*.callers.example"],
    allowedModels: [""], unitWorkerIdentity: [""], requiredReviewers: [""], unitRoles: [""], unitEgress: ["callers.example"], replacement: ["member"], groupsFrom: ["okta"], ssoUrl: ["https://sso.callers.example"], location: [""], clearAuthorization: [""],
  };
}

/** Where a name means something else than in the table above. */
const EXCEPTIONS: [RegExp, (x: Side) => Record<string, unknown[]>][] = [
  [/inbox/, (x) => ({ id: [x.notification] })],
  [/sign-in\/actions|auth\/(oidc|saml)|people\/sign-in/, (x) => ({ providerId: [x.identityProvider], ruleId: [x.groupMapping], role: ["member"] })],
  [/OidcProvider|SamlMetadata|createScimToken/, (x) => ({ id: [x.identityProvider], providerId: [x.identityProvider] })],
  [/checkDomain|removeDomain$|setRequireSso/, (x) => ({ id: [x.domain] })],
  [/revokeScimToken/, (x) => ({ id: [x.scimToken] })],
  [/AuditStream/, (x) => ({ id: [x.auditStream], kind: ["webhook"], url: ["https://callers.example/audit"] })],
  [/requestToJoin/, (x) => ({ token: [x.inviteLinkToken ?? "nope"] })],
  [/deleteOrganization/, (x) => ({ confirm: [x.slug] })],
  [/transferOwnership/, (x) => ({ "fd.userId": [x.admin ?? x.member], "fd.confirm": [x.orgName ?? "Install"] })],
  [/restoreMember|erasePerson/, (x) => ({ userId: [x.former] })],
  [/deleteUnit/, (x) => ({ unitId: [x.emptyUnit ?? x.unit] })],
  [/startEval/, (x) => ({ "fd.model": [`${x.sharedProviderId ?? x.provider}::m`] })],
  [/setOrganizationPolicy/, () => ({ issueStarters: [""] })],
  [/saveEmailSettings/, () => ({ url: ["smtp://mail.callers.example:587"] })],
  [/setPlanApprovals/, () => ({ approvals: ["yes"] })],
  [/reopenChargebackMonth/, () => ({ month: ["2025-12"] })],
  [/signInWithLink/, (x) => ({ token: [x.signInToken ?? "nope"] })],
  [/signInWithCode/, (x) => ({ "fd.email": [x.ownerEmail ?? "nobody@callers.test"], "fd.code": [x.signInCode ?? "000000"] })],
  [/scim\/v2\/Users/, (x) => ({ id: [x.member] })],
  [/scim\/v2\/Groups/, (x) => ({ id: [x.scimGroup] })],
  [/(add|update|test|set|delete)Provider/, (x) => ({ id: [x.provider], kind: ["api"] })],
  [/McpServer/, (x) => ({ id: [x.mcp] })],
  [/setDefaultEnvironment/, (x) => ({ id: [x.sharedEnvironment ?? x.environment] })],
  [/Environment/, (x) => ({ id: [x.environment] })],
  [/Budget/, (x) => ({ id: [x.budget] })],
  [/CodeRepo/, (x) => ({ id: [x.codeRepo] })],
  [/EvalSet/, (x) => ({ id: [x.evalSet] })],
  [/ServiceAccount/, (x) => ({ id: [x.serviceAccount], tokenId: [x.serviceAccountToken], scope: ["runs:read"] })],
  [/signOutSession/, (x) => ({ sessionId: [x.authSession] })],
  [/setTeamAccess|setUnitAccess/, (x) => ({ models: [x.provider], environments: [x.environment], tools: [x.mcp] })],
  [/requestReview/, (x) => ({ "fd.reviewer": [x.member] })],
  [/WorkspaceGuest|deleteTeam/, (x) => ({ teamId: [x.otherTeam] })],
  [/connectOAuthDocsSource/, () => ({ kind: ["notion"] })],
  [/reconnectDocsSource/, (x) => ({ sourceId: [x.notion] })],
  [/setRestackSettings/, () => ({ mode: ["rebase"] })],
  [/setCulprit/, () => ({ "fd.path": ["x.ts"] })],
  [/deleteReviewer/, (x) => ({ name: [x.reviewer] })],
  [/evals\/runs/, (x) => ({ runId: [x.evalRun] })],
  [/reviewers\/\[name\]/, (x) => ({ name: [x.reviewer] })],
  [/api\/v1\/admin/, (x) => ({ resource: ["providers", "environments", "mcp-servers", "budgets", "reviewers", "ownership-rules", "teams", "workspaces"], name: [x.sharedProvider ?? x.providerName] })],
];
const exception = (x: Side, label: string, name: string) => EXCEPTIONS.filter(([re]) => re.test(label)).map(([, of]) => of(x)[name]).find((v) => v);

/** Every value worth trying for a parameter of the action, route or page `label`. */
export const argumentsFor = (x: Side, label: string, name: string): unknown[] => exception(x, label, name) ?? values(x)[name] ?? idsOf(x);

/** The values for one form field, as text. */
export const fieldValues = (x: Side, label: string, name: string): string[] => (exception(x, label, `fd.${name}`) ?? exception(x, label, name) ?? values(x)[name] ?? ["from the caller"]).map(String);

// ── What an address says ────────────────────────────────────────────────────────────────────

/** Search parameters that name something, or say what to look for. */
const search = (x: Side): Record<string, string[]> => ({
  team: [x.team], workspace: [x.workspace], actor: [x.lead, x.member], env: [x.environment], run: [x.running], case: [x.evalCase], plan: [x.plan], thread: [x.comment], pr: [x.pullRequest], mute: [x.busy], new: [x.workspace],
  // A word that both sides' texts have, so what comes back is only the caller's own.
  q: ["session"], v: ["1"], compare: ["1"], month: ["2026-01"], all: ["1"], after: ["0"], prs: ["1"], from: ["2000-01-01"], conn: ["caller-connection"],
});
export const searchFor = (x: Side, name: string): string[] | undefined => search(x)[name];

/** Search parameters that choose what to show, where the page's source doesn't compare them with it. */
const OPTIONS: Record<string, string[]> = {
  group: ["teams", "costCentres", "units", "workspaces", "people", "models"],
  format: ["csv", "jsonl", "json"],
};
/** Every value `source` compares the search parameter `name` with: a page's tabs, a list's filters. */
export const optionsFor = (name: string, source: string): string[] => OPTIONS[name] ?? [...new Set([...source.matchAll(new RegExp(`\\b${name} === "([\\w-]+)"`, "g"))].map((m) => m[1]!))];

/** The search parameters a page or route reads. */
export function searchNames(source: string): string[] {
  const type = /searchParams: Promise<(\w+|\{[^}]*\})/.exec(source)?.[1] ?? "";
  const declared = type.startsWith("{") ? type : (new RegExp(`type ${type} = (\\{[^}]*\\})`).exec(source)?.[1] ?? "");
  return [
    ...new Set([
      ...[...declared.matchAll(/(\w+)\?:/g)].map((m) => m[1]!),
      ...[...source.matchAll(/\bsp\.(\w+)/g)].map((m) => m[1]!),
      ...[...source.matchAll(/\.get\("([\w-]+)"\)/g)].map((m) => m[1]!),
      ...(source.includes("parseAuditFilters") ? ["actor", "team", "workspace", "q", "from", "format"] : []),
    ]),
  ];
}

/** What a route's JSON body holds. A route that reads one and isn't here fails the sweep. */
const BODIES: [RegExp, (x: Side) => Record<string, unknown>][] = [
  [/v1\/handoffs/, (x) => ({ workspace: x.workspace, plan: "# From the caller\n\nDo it.", title: "From the caller", model: `${x.provider}::m`, environment: x.environment })],
  [/v1\/sessions/, (x) => ({ workspace: x.workspace, request: "from the caller", model: `${x.provider}::m` })],
  [/runs\/\[runId\]\/answer/, () => ({ text: "from the caller" })],
  [/v1\/deployments/, (x) => ({ repo: x.repo, sha: "a".repeat(40), environment: "production", status: "success", pr: 7 })],
  [/v1\/test-maps/, (x) => ({ workspace: x.workspace, commit: "b".repeat(40), map: { version: 1, files: ["a.ts"], tests: { "a.test.ts": [0] } } })],
  [/v1\/admin\/config/, (x) => ({ config: { version: 1, providers: [{ name: x.sharedProvider ?? x.providerName, protocol: "anthropic", baseUrl: "https://callers.example", models: ["m"] }] } })],
  [/v1\/admin\/\[resource\]/, () => ({ protocol: "anthropic", baseUrl: "https://callers.example", models: ["m"] })],
  [/sessions\/\[sessionId\]\/presence/, (x) => ({ conn: "caller-connection", viewing: "plan", idleMs: 0, planVersionId: x.planVersion })],
  [/scim\/v2\/Users\S* PATCH/, () => ({ schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "replace", path: "active", value: false }] })],
  [/scim\/v2\/Users/, () => ({ schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName: "scim@callers.test", name: { formatted: "Scim Caller" }, emails: [{ value: "scim@callers.test", primary: true }], active: true })],
  [/scim\/v2\/Groups\S* PATCH/, (x) => ({ schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "add", path: "members", value: [{ value: x.lead }] }] })],
  [/scim\/v2\/Groups/, (x) => ({ schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"], displayName: "callers-eng", members: [{ value: x.lead }] })],
  [/setup\/bitbucket\/connect/, () => ({ token: "not-a-token", scope: "callers", server: "", expiresAt: "" })],
  // Not for a signed-in person: these ask for a code or a signature of their own.
  [/\/(cli|slack|webhooks|auth|setup)\//, () => ({})],
];
export function bodyFor(x: Side, route: Pick<Route, "label" | "method" | "source">): Record<string, unknown> {
  if (route.method === "GET") return {};
  const body = BODIES.find(([re]) => re.test(route.label));
  if (!body && /\bbody[<(]|\.json\(\)/.test(route.source)) throw new Error(`Say what to send to ${route.label} in BODIES, test/sweep-seed.ts.`);
  return body?.[1](x) ?? {};
}
