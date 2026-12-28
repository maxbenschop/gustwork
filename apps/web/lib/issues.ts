import "server-only";
import { redaction } from "./redaction";
import { accessTeams, auditEvent, autoReviewTarget, check, otherRepos, parsePrStack, repoList, issueFullName, issueKey, issueName, issueSenderName, shortPathDecision, shortPlanRequest, SYSTEM_ACTOR, TRACKER_NAMES, usable, type AuditActor, type AuditInput, isRepoIssue, type IssueRef, type IssueTrigger } from "@gustwork/core";
import { auditEvents, environments, holdForReviewCap, lockTurns, messages, notifySession, onCodeHost, planVersions, plans, providers, runs, sessions, startNextTurn, trackerProjects, workspaces, type HostScope } from "@gustwork/db";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { CurrentUser } from "./actor";
import { approvalState, ruleInputs } from "./approvals";
import { runBranch } from "./branches";
import { db } from "./db";
import { issueStarter } from "./issue-starters";
import { activeHandOff, carryStack, holdBranch, lastAttempt } from "./last-attempt";
import { actingScope, budgetState, enabledProviders, teamAccess } from "./policy";
import { enqueueRun } from "./queue";

/*
 * Starts work from an issue tracker (docs/issue-trackers.md): GitHub or GitLab issues, Azure Boards work items, Linear
 * or Jira. The webhook route has already checked the tracker's signature and who
 * sent the event; this decides
 * what to start. Each issue gets one session, and the worker posts results back
 * to the issue for every run in it except plain questions.
 *
 * Nobody is signed in, so runs have no `createdBy`. What a run may use is what
 * the workspace's team may use and can still pay for (the same rule as
 * automatic reviews), and a hand-off needs the plan approved like any other.
 *
 * Where a workspace asks for a linked Gustwork account (gustwork#225, lib/issue-starters.ts), the
 * person behind the GitHub account starts the work instead: `by` below. Their role was asked what
 * it allows, the run and its messages are theirs, and the audit log names them. Someone who works
 * here through a guest team (gustwork#221) uses what that team may use and can pay for, because
 * that is the team their run is billed to (`billedTo`).
 */

/** Issue bodies can be huge (logs pasted in); the agent gets the start. */
const MAX_BODY = 20_000;

/** `waiting`: the run was saved but waits for review capacity (gustwork#214), in Gustwork's own words. */
export type StartResult = { started: string; runId: string | null; sessionId: string; waiting?: string } | { ignored: string; reply?: string };

/** The linked Gustwork person who starts the work, or null where nobody has to be one. */
type By = CurrentUser | null;

type Workspace = typeof workspaces.$inferSelect;
type Target = { providerId: string; model: string };

/**
 * Whose Access and budget a run follows: the team it is billed to, the starter's own teams for a
 * workspace without one, and the starter, whose own budget applies too (gustwork#224).
 * `guestName` when that team is a guest of the workspace, for the reasons.
 */
type Billed = { teamId: string | null; memberOf: readonly string[]; userId: string | null; guestName?: string };

/**
 * The team a run started by `by` is billed to, the same way the pickers in Gustwork decide it
 * (`actingScope`), the `runs.team_id` trigger stamps it and the worker's `runAccess` checks it: the
 * workspace's team, or the guest team `by` works through. Nobody: the workspace's team, as before.
 */
async function billedTo(ws: Workspace, by: By): Promise<Billed> {
  if (!by) return { teamId: ws.teamId, memberOf: [], userId: null };
  const scope = await actingScope(by, { id: ws.id, teamId: ws.teamId });
  return { teamId: scope.teamId, memberOf: by.teams, userId: by.id, ...(scope.guest ? { guestName: scope.guest.teamName ?? "their guest team" } : {}) };
}

/** "this workspace's team", or the guest team by name: who a reason is about. */
const billedName = (billed: Billed) => (billed.guestName ? `the guest team ${billed.guestName}` : "this workspace's team");

/**
 * The model for runs nobody picked a model for: GUSTWORK_TRACKER_MODEL if set and allowed (a model
 * name offered by an enabled provider), otherwise the first model the billed team may use.
 */
async function trackerModel(billed: Billed): Promise<Target | { ignored: string }> {
  const [rows, teams, budgets] = await Promise.all([enabledProviders(), teamAccess(), budgetState()]);
  const wanted = process.env.GUSTWORK_TRACKER_MODEL?.trim();
  const p = wanted ? rows.find((r) => r.models.includes(wanted)) : undefined;
  const target = autoReviewTarget({ providers: rows, teams, budgets, workspace: { teamId: billed.teamId }, memberOf: billed.memberOf, userId: billed.userId, teamLabel: billedName(billed), chosen: p ? `${p.id}::${wanted}` : null, now: new Date() });
  return "skipped" in target ? { ignored: target.skipped } : target;
}

/** The default environment if the billed team may use it, otherwise the first one it may use. */
async function trackerEnvironment(billed: Billed): Promise<string | null | { ignored: string }> {
  const [rows, teams] = await Promise.all([db.select().from(environments).orderBy(asc(environments.name)), teamAccess()]);
  if (!rows.length) return null;
  const allowed = usable(rows, teams, accessTeams(billed, billed.memberOf), "environments");
  const env = allowed.find((e) => e.isDefault) ?? allowed[0];
  return env ? env.id : { ignored: `${billedName(billed)} may not use any environment` };
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** How the person who labelled or commented is named: "@login" on GitHub and GitLab, the display name in Azure Boards, Linear and Jira. */
const senderName = (t: IssueTrigger) => issueSenderName(t.issue, t.sender);

/**
 * The audit actor for work started from an issue: the System (nobody is signed in), named after the
 * tracker account that labelled or commented, so the log says who asked.
 */
const issueActor = (t: IssueTrigger, by: By = null): AuditActor =>
  by ? { id: by.id, name: by.name, kind: "person" } : { ...SYSTEM_ACTOR, name: [TRACKER_NAMES[t.issue.tracker], senderName(t)].filter(Boolean).join(" ") };

/** Records an event inside the transaction that makes the change, in the workspace's organization. */
async function auditIssue(tx: Tx, t: IssueTrigger, ws: Workspace, by: By, input: AuditInput) {
  const data = { ...input.data, via: `${t.issue.tracker}_issue`, sender: t.sender || null, issue: t.issue.url };
  await tx.insert(auditEvents).values(auditEvent({ ...input, data }, { organizationId: ws.organizationId, actor: issueActor(t, by), source: "system" }));
}

function issueText(t: IssueTrigger) {
  const body = t.issue.body.length > MAX_BODY ? `${t.issue.body.slice(0, MAX_BODY)}\n[issue text truncated]` : t.issue.body;
  const extra = t.instructions ? `\n\n${senderName(t) || "They"} added: ${t.instructions}` : "";
  return `${TRACKER_NAMES[t.issue.tracker]} issue ${issueName(t.issue)}: ${t.issue.title}\n${t.issue.url}\n\n${body || "(no description)"}${extra}`;
}

/** The issue's session, created on first use. Safe when two deliveries race. */
async function sessionFor(t: IssueTrigger, workspaceId: string) {
  const key = issueKey(t.issue);
  const [existing] = await db.select().from(sessions).where(eq(sessions.issueKey, key));
  if (existing) return { session: existing, created: false };
  await db
    .insert(sessions)
    .values({ workspaceId, title: `${issueName(t.issue)} ${t.issue.title}`.slice(0, 80), issue: issueRef(t.issue), issueKey: key })
    .onConflictDoNothing({ target: [sessions.organizationId, sessions.issueKey] });
  const [s] = await db.select().from(sessions).where(eq(sessions.issueKey, key));
  return { session: s!, created: true };
}

/** The newest version of the session's newest plan. */
async function latestPlan(sessionId: string) {
  const [latest] = await db
    .select({ plan: plans, version: planVersions })
    .from(planVersions)
    .innerJoin(plans, eq(planVersions.planId, plans.id))
    .where(eq(plans.sessionId, sessionId))
    .orderBy(desc(planVersions.createdAt))
    .limit(1);
  return latest;
}

/** Every run that pushes gets its own branch, named by the workspace's branch pattern, with `{issue}` the issue's. */
const workBranch = (ws: Workspace, title: string, issue: IssueRef) => runBranch(ws, title, { issue: issueName(issue) });

/** Just the reference, without the issue's text: that is what a session keeps. */
function issueRef(issue: IssueTrigger["issue"]): IssueRef {
  if (isRepoIssue(issue)) return { tracker: issue.tracker, repo: issue.repo, number: issue.number, url: issue.url };
  return { tracker: issue.tracker, key: issue.key, id: issue.id, project: issue.project, url: issue.url };
}

/**
 * The workspace an issue starts work in: the one for the issue's repository on GitHub, the one its
 * Linear team or Jira project is mapped to otherwise (Settings → Integrations).
 */
async function workspaceFor(issue: IssueRef, scope?: HostScope): Promise<Workspace | { ignored: string }> {
  if (isRepoIssue(issue)) {
    // Repository names are case-insensitive on GitHub and GitLab. Only workspaces on the issue's host (gustwork#212).
    const [ws] = await db
      .select()
      .from(workspaces)
      .where(and(sql`lower(${workspaces.repo}) = ${issue.repo.toLowerCase()}`, scope ? onCodeHost(scope) : undefined))
      .orderBy(asc(workspaces.createdAt))
      .limit(1);
    return ws ?? { ignored: `no workspace for ${issue.repo}` };
  }
  // A session already made for the issue stays where it is, even if the issue moved to another team or project since.
  const [session] = await db.select({ ws: workspaces }).from(sessions).innerJoin(workspaces, eq(sessions.workspaceId, workspaces.id)).where(eq(sessions.issueKey, issueKey(issue)));
  if (session) return session.ws;
  const [mapped] = await db
    .select({ ws: workspaces })
    .from(trackerProjects)
    .innerJoin(workspaces, eq(trackerProjects.workspaceId, workspaces.id))
    .where(and(eq(trackerProjects.tracker, issue.tracker), eq(trackerProjects.project, issue.project.toUpperCase())));
  const kind = issue.tracker === "linear" ? "Linear team" : "Jira project";
  return mapped?.ws ?? { ignored: `the ${kind} ${issue.project} isn't mapped to a Gustwork workspace: an admin can map it in Settings → Integrations` };
}

/**
 * The repository an Azure Boards work item in `project` ("organization/project") starts work in:
 * the project's only workspace, or, when it has several, the one whose repository is named after
 * the project (Azure DevOps' first repository in a project is).
 */
export async function workspaceRepoInProject(project: string, scope?: HostScope): Promise<{ repo: string } | { ignored: string }> {
  const prefix = `${project.toLowerCase()}/`;
  const rows = await db
    .select({ repo: workspaces.repo })
    .from(workspaces)
    .where(and(sql`left(lower(${workspaces.repo}), ${prefix.length}) = ${prefix}`, scope ? onCodeHost(scope) : undefined))
    .orderBy(asc(workspaces.createdAt));
  const repos = [...new Set(rows.map((r) => r.repo))];
  if (repos.length === 0) return { ignored: `no workspace for a repository in ${project}` };
  if (repos.length === 1) return { repo: repos[0]! };
  const named = repos.find((r) => r.toLowerCase() === `${prefix}${project.split("/")[1]!.toLowerCase()}`);
  return named ? { repo: named } : { ignored: `workspaces for several repositories of ${project} (${repos.slice(0, 5).join(", ")}): Gustwork can't tell which one a work item is for` };
}

/** `scope`: for an issue on a code host, the workspaces on that host (`webhookHostScope`). */
export async function startFromIssue(t: IssueTrigger, scope?: HostScope): Promise<StartResult> {
  const ws = await workspaceFor(t.issue, scope);
  if ("ignored" in ws) return ws;
  // Before anything else is looked up: someone who may not start work learns nothing about the workspace.
  const starter = await issueStarter(t, ws);
  if ("ignored" in starter) return starter;
  const by = starter.actor;
  const billed = await billedTo(ws, by);
  const model = await trackerModel(billed);
  if ("ignored" in model) return model;

  if (t.command === "implement") return implement(t, ws, model, by, billed);
  if (t.command === "plan") return plan(t, ws, model, by);
  if (t.command === "fix") return fix(t, ws, model, by, billed);
  return fixFlaky(t, ws, model, by, billed);
}

/**
 * `gustwork` / `/gustwork plan`: a plan turn in the issue's session. It waits like any message while the
 * agent is busy. Triggering again revises the latest plan as a new version.
 */
async function plan(t: IssueTrigger, ws: Workspace, model: Target, by: By): Promise<StartResult> {
  const { session } = await sessionFor(t, ws.id);
  const text = issueText(t);
  const latest = await latestPlan(session.id);
  const queued = latest
    ? {
        prompt: `The ${TRACKER_NAMES[t.issue.tracker]} issue was triggered again. Revise the plan below for the issue as it reads now, and rewrite .gustwork/plan.md in full.\n\nCurrent plan (version ${latest.version.version}):\n\n${latest.version.content}\n\n${text}`,
        planId: latest.plan.id,
      }
    : { prompt: `Write a plan for this ${TRACKER_NAMES[t.issue.tracker]} issue.\n\n${text}` };
  const redact = await redaction();
  await db.insert(messages).values({ sessionId: session.id, role: "user", content: redact.text(text), authorId: by?.id ?? null, status: "queued", meta: { queued: redact.json({ mode: "plan" as const, ...model, ...queued }) } });
  // Never throws: a failure shows in the session as a failed run or a message still waiting.
  const runId = await startNextTurn(db, session.id, enqueueRun).catch((err) => {
    console.error("[issues] could not start the next turn", err);
    return null;
  });
  return { started: "plan", runId, sessionId: session.id };
}

/**
 * Why `/gustwork fix` starts nothing in this session, or null. Each case would otherwise end in a
 * second pull request for the issue that nobody reviewed: a plan already written, an agent at work
 * or about to be, or a plan run that stopped to ask a question (answering it continues that run,
 * which still hands its plan off). Call it under `lockTurns`.
 */
async function fixRefusal(tx: Tx, sessionId: string): Promise<string | null> {
  const [planned] = await tx.select({ id: plans.id }).from(plans).where(eq(plans.sessionId, sessionId)).limit(1);
  if (planned) return "this issue already has a plan: hand it off in Gustwork or comment `/gustwork implement`";
  // The statuses `dispatchQueued` counts as busy: someone who took a run over still holds it.
  const [busy] = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.sessionId, sessionId), inArray(runs.status, ["queued", "running", "taken_over"])))
    .limit(1);
  if (busy) return "an agent is already working on this issue: wait for it to finish";
  const [waiting] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.status, "queued")))
    .limit(1);
  if (waiting) return "a request for this issue is already waiting for the agent: wait for it to finish";
  const [asked] = await tx
    .select({ id: messages.id })
    .from(messages)
    .innerJoin(runs, eq(messages.runId, runs.id))
    .where(and(eq(messages.sessionId, sessionId), eq(messages.kind, "question"), eq(runs.blueprint, "plan"), eq(runs.status, "needs_human"), sql`${messages.meta}->>'answeredBy' is null`))
    .limit(1);
  if (asked) return "the agent asked a question about this issue and waits for the answer: answer it in Gustwork";
  return null;
}

/**
 * `/gustwork fix`: the short path for small changes (gustwork#195, HALL-115), as "Make this change"
 * does on a new session. The agent writes a short plan, and when the workspace's plans need no
 * approval the worker hands it off at once as one pull request that links the issue. When they do,
 * it is an ordinary plan, and the comment on the issue says why (`notShort`).
 *
 * Nobody is signed in, so nobody's "Hand off plans" permission is asked: whoever the tracker lets
 * start work may hand off from an issue, as with `/gustwork implement`. Where the workspace asks
 * for a linked Gustwork account, that person's permission is asked, as on a new session. Only for
 * an issue without a plan: one that has a plan is handed off with `/gustwork implement`.
 */
async function fix(t: IssueTrigger, ws: Workspace, model: Target, by: By, billed: Billed): Promise<StartResult> {
  const { rule } = await ruleInputs(ws);
  const decision = shortPathDecision({ required: rule.required, canHandOff: by ? check(by, "hand_off").allowed : true });
  const redact = await redaction();
  let short: { branch: string; branchPrefix: string; environmentId: string | null; issueSender: string } | undefined;
  if (decision.short) {
    const environmentId = await trackerEnvironment(billed);
    if (environmentId && typeof environmentId === "object") return environmentId;
    // Named now, from the issue's title; the worker checks the rule again before it hands the plan off.
    const names = await runBranch(ws, redact.text(t.issue.title), { issue: issueName(t.issue), fallback: "change" });
    short = { ...names, environmentId, issueSender: t.sender };
  }

  const { session } = await sessionFor(t, ws.id);
  const text = issueText(t);
  const tracker = TRACKER_NAMES[t.issue.tracker];
  const queued = decision.short
    ? { prompt: shortPlanRequest(`Make the small change this ${tracker} issue asks for.\n\n${text}`), short }
    : { prompt: `Write a plan for this ${tracker} issue.\n\n${text}`, notShort: decision.reason };
  // Checked and queued under the lock every turn starts under, so of two deliveries that arrive
  // together the second sees the first's request and starts nothing.
  const refused = await db.transaction(async (tx) => {
    await lockTurns(tx, session.id);
    const why = await fixRefusal(tx, session.id);
    if (why) return why;
    await tx.insert(messages).values({ sessionId: session.id, role: "user", content: redact.text(text), authorId: by?.id ?? null, status: "queued", meta: { queued: redact.json({ mode: "plan" as const, ...model, ...queued }) } });
    return null;
  });
  if (refused) return refuse(refused);
  // Never throws: a failure shows in the session as a failed run or a message still waiting.
  const runId = await startNextTurn(db, session.id, enqueueRun).catch((err) => {
    console.error("[issues] could not start the next turn", err);
    return null;
  });
  if (!decision.short) {
    // Said in the session, after the request: it behaves like `/gustwork plan` from here.
    await db.insert(messages).values({ sessionId: session.id, role: "assistant", kind: "event", content: `Not on the short path: ${decision.reason}`, runId });
    await notifySession(db, session.id);
  }
  return { started: "fix", runId, sessionId: session.id };
}

/** A refusal the person who commented should see: `why` also goes in the delivery log. Gustwork's own words only, since the issue may be public. */
const refuse = (why: string, reply = `${why[0]!.toUpperCase()}${why.slice(1)}.`): { ignored: string; reply: string } => ({ ignored: why, reply: `Gustwork didn't start an agent. ${reply}` });

/** `gustwork:flaky` / `/gustwork fix-flaky`: the flaky-test fixer on a fresh branch. */
async function fixFlaky(t: IssueTrigger, ws: Workspace, model: Target, by: By, billed: Billed): Promise<StartResult> {
  const environmentId = await trackerEnvironment(billed);
  if (environmentId && typeof environmentId === "object") return environmentId;
  const { session } = await sessionFor(t, ws.id);
  const text = issueText(t);
  const { branch, branchPrefix } = await workBranch(ws, `fix-flaky-${issueName(t.issue).replace("#", "")}`, t.issue);
  const run = await db.transaction(async (tx) => {
    await tx.insert(messages).values({ sessionId: session.id, role: "user", content: (await redaction()).text(text), authorId: by?.id ?? null });
    const [run] = await tx
      .insert(runs)
      .values({
        workspaceId: ws.id,
        sessionId: session.id,
        blueprint: "fix-flaky-test",
        inputs: { question: t.issue.title.slice(0, 200), instructions: text, base: ws.baseBranch },
        ...model,
        environmentId,
        harness: "auto",
        branch,
        branchPrefix,
        createdBy: by?.id ?? null,
      })
      .returning();
    await tx.insert(messages).values({ sessionId: session.id, role: "assistant", content: `Started the flaky-test fixer on \`${branch}\`.`, runId: run!.id });
    await auditIssue(tx, t, ws, by, {
      action: "run.flaky_fix_started",
      target: { type: "issue", id: issueKey(t.issue), name: issueFullName(t.issue) },
      data: { runId: run!.id, workspaceId: ws.id, sessionId: session.id, branch, model: model.model },
    });
    return run!;
  });
  await enqueueRun(run.id);
  await notifySession(db, session.id);
  return { started: "fix-flaky", runId: run.id, sessionId: session.id };
}

/**
 * `/gustwork implement`: hands off the latest version of the issue's plan as a stack of PRs. The version
 * must meet the workspace's approval rule; nobody can override it from an issue.
 */
async function implement(t: IssueTrigger, ws: Workspace, model: Target, by: By, billed: Billed): Promise<StartResult> {
  const [session] = await db.select().from(sessions).where(eq(sessions.issueKey, issueKey(t.issue)));
  if (!session || session.workspaceId !== ws.id) return refuse("no plan for this issue yet: label it `gustwork` or comment `/gustwork plan` first");
  const latest = await latestPlan(session.id);
  if (!latest) return refuse("no plan for this issue yet: wait for the plan run to finish");
  const { plan, version: v } = latest;
  const { status } = await approvalState(ws, v);
  // Who has to approve it stays in Gustwork: the reply may be on a public issue.
  if (!status.met) return refuse(`version ${v.version} of the plan can't be handed off yet: ${status.title}. ${status.detail}`, `Version ${v.version} of the plan still needs approval in Gustwork before it can be handed off.`);
  // One change across several repositories (gustwork#213) is split per repository by "Hand off" in the session, which
  // checks the person against each workspace. Nobody is signed in here, and one run would implement every step in this repository.
  const elsewhere = otherRepos(parsePrStack(v.content), ws.repo);
  if (elsewhere.length) return refuse(`version ${v.version} of the plan has steps in ${repoList(elsewhere)}: hand it off from the session in Gustwork, which starts a run in each repository`, `Version ${v.version} of the plan has steps in more than one repository. Hand it off from its session in Gustwork.`);
  const environmentId = await trackerEnvironment(billed);
  if (environmentId && typeof environmentId === "object") return environmentId;

  // Comment text from an outside tracker: stored, and given to the agent, redacted (docs/data.md).
  const instructions = t.instructions ? (await redaction()).text(t.instructions) : "";
  const left = await lastAttempt({ planVersionId: v.id, workspaceId: ws.id, blueprint: "implement-stack", base: ws.baseBranch });
  const { branch, branchPrefix } = left ?? (await workBranch(ws, plan.title, t.issue));
  let waiting: string | null = null;
  const run = await db.transaction(async (tx) => {
    // The same lock as "Hand off": a second trigger, or someone in the UI, sees the first run.
    await tx.select({ id: plans.id }).from(plans).where(eq(plans.id, plan.id)).for("update");
    if ((left && !(await holdBranch(tx, left))) || (await activeHandOff(tx, v.id))) return null;
    if (instructions) await tx.insert(messages).values({ sessionId: session.id, role: "user", content: `${senderName(t) || "Someone"} on the issue: ${instructions}` });
    const [run] = await tx
      .insert(runs)
      .values({
        workspaceId: ws.id,
        sessionId: session.id,
        planVersionId: v.id,
        blueprint: "implement-stack",
        inputs: { plan: v.content, title: plan.title, instructions: instructions || plan.title, base: ws.baseBranch, ...(left?.stack.length ? { stack: left.stack } : {}) },
        ...model,
        environmentId,
        harness: "auto",
        branch,
        branchPrefix,
        createdBy: by?.id ?? null,
      })
      .returning();
    await carryStack(tx, run!.id, left?.stack ?? []);
    await tx.update(plans).set({ status: "handed_off" }).where(eq(plans.id, plan.id));
    await tx.insert(messages).values({
      sessionId: session.id,
      role: "assistant",
      content: `Handed off version ${v.version} to an agent as a stack of pull requests on \`${branch}\`${left ? ", where the last run stopped" : ""}, from ${TRACKER_NAMES[t.issue.tracker]} issue ${issueFullName(t.issue)}.`,
      runId: run!.id,
    });
    // The same cap on open agent pull requests as "Hand off" in the UI (gustwork#214): saved, and waits its turn.
    waiting = await holdForReviewCap(tx, run!);
    // The same event as "Hand off" in the UI, so the audit log shows hand-offs that open PRs from an issue too.
    await auditIssue(tx, t, ws, by, {
      action: "plan.handed_off",
      target: { type: "plan", id: plan.id, name: plan.title },
      data: {
        version: v.version,
        planVersionId: v.id,
        runId: run!.id,
        workspaceId: ws.id,
        sessionId: session.id,
        blueprint: "implement-stack",
        environmentId,
        providerId: model.providerId,
        model: model.model,
        harness: "auto",
        branch,
        ...(left ? { continues: left.id } : {}),
        withoutApproval: false,
        ...(waiting ? { waitingForReview: true } : {}),
      },
    });
    return run!;
  });
  if (!run) return refuse(`version ${v.version} of the plan is already handed off`);
  // A waiting run is enqueued too, as from the UI: its job wakes a worker for another run, and claims skip this one.
  await enqueueRun(run.id);
  await notifySession(db, session.id);
  return { started: "implement", runId: run.id, sessionId: session.id, ...(waiting ? { waiting } : {}) };
}
