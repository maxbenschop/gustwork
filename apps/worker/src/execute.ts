import { AsyncResource } from "node:async_hooks";
import {
  changeBrief,
  changeOf,
  cleanText,
  codeHostTerms,
  describeScopes,
  formatLimit,
  LEGACY_IDENTITY,
  linkedReposBrief,
  metered,
  pushForkOf,
  runBlueprint,
  safeSubmoduleRepos,
  sshSign,
  STACK_BLUEPRINTS,
  timeLimitMs,
  usesAgent,
  withEnv,
  writeSandboxFiles,
  type Blueprint,
  type Checkpoint,
  type CommitSettings,
  type Forge,
  type RunEvent,
  type RunInputs,
  type StackItem,
} from "@gustwork/core";
import {
  defaultEnvironmentId,
  docSources,
  environments,
  linkedWorkspacesOf,
  loadOrgPolicy,
  messages,
  notifySession,
  openSecret,
  pgTestMaps,
  recordAiReview,
  recordFixRound,
  recordPullRequest,
  recordReadyByRun,
  recordSandboxTime,
  relatedPullRequests,
  ridingOut,
  runEvents,
  runProblem,
  runs,
  runWip,
  startNextTurn,
  trackAddressRun,
  users,
  workspaces,
  type Db,
} from "@gustwork/db";
import { DEFAULT_ALLOWED_HOSTS, gitOriginUrl, isPushableBranch, prepareSandbox, proxyEnv, type EgressProxy, type GitGateway, type Lease } from "@gustwork/egress";
import { harnessFor } from "@gustwork/harness";
import { failSpan, safeLabel, tracer, type GustworkMetrics, type Logger } from "@gustwork/telemetry";
import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import { and, count, eq, sql } from "drizzle-orm";
import type { LiveSandboxes } from "./attach";
import { resolveBlueprint } from "./blueprints";
import type { Budgets } from "./budgets";
import type { CodeHosts } from "./code-hosts";
import { dataSettings } from "./data-settings";
import { pgDocsSearch } from "./docs";
import { Stop, type DurableRuns } from "./durable";
import { shortPathNote, type Handoffs } from "./handoffs";
import type { Issues } from "./issues";
import { noModel, usesModel, type ModelAccessor } from "./model-access";
import { SLACK_EVENTS, type Notifications } from "./notifications";
import { observeRun } from "./observe";
import { currentOrganization, sandboxHosts, submoduleGrants, cloneOptions, type Pools } from "./pools";
import { pushPrefixOf } from "./push-prefix";
import { docsSearchSources, splitSubmoduleRepos } from "./repo-access";
import { runReviewers } from "./reviewers";
import { savedWork } from "./saved-work";
import { ownsBranch, runBase } from "./run-base";
import { billedTeamOf, type RunChecks } from "./run-checks";
import { recordEnd } from "./run-end";
import type { RunOutput } from "./run-output";
import type { ToolSubject } from "./tool-gateway";
import type { ToolGateway } from "@gustwork/core";

type Run = typeof runs.$inferSelect;
type Workspace = typeof workspaces.$inferSelect;
type Emit = (e: RunEvent) => Promise<void>;

const TERMINAL = new Set(["succeeded", "failed", "needs_human", "cancelled"]);
const str = (v: unknown) => (typeof v === "string" ? v : undefined);

/**
 * `since` on a review run names the commit an earlier review covered. It was set when the run was
 * queued, and that review may still have been running then. Only a review that finished counts:
 * if it failed, was cancelled or posted an incomplete review (gustwork#400), this run reviews the
 * whole pull request, so no commit goes unreviewed.
 */
export async function reviewedSince(db: Db, run: Pick<Run, "workspaceId" | "inputs">, since: string | undefined): Promise<string | undefined> {
  if (!since) return undefined;
  const [done] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.workspaceId, run.workspaceId),
        eq(runs.blueprint, "review-pr"),
        eq(runs.status, "succeeded"),
        sql`${runs.inputs}->>'prNumber' = ${String(run.inputs.prNumber)}`,
        sql`${runs.inputs}->>'headSha' = ${since}`,
        sql`not exists (select 1 from ${runEvents} where ${runEvents.runId} = ${runs.id} and ${runEvents.event} @> '{"type":"review.posted","incomplete":true}')`,
      ),
    )
    .limit(1);
  return done ? since : undefined;
}

/**
 * The workspace's commit settings (docs/commit-identity.md): its own author, else the code host's
 * bot account, else `gustwork[bot]`; the person who handed the work off as co-author when that is on.
 */
export async function commitSettings(db: Db, ws: Workspace, createdBy: string | null, forge: Partial<Pick<Forge, "commitAuthor" | "kind">>, emit: Emit, baseUrl: string): Promise<CommitSettings> {
  const own = ws.commitAuthorName && ws.commitAuthorEmail ? { name: ws.commitAuthorName, email: ws.commitAuthorEmail } : undefined;
  const [by] = ws.commitCoAuthor && createdBy ? await db.select({ name: users.name, email: users.email, githubLogin: users.githubLogin, githubUserId: users.githubUserId }).from(users).where(eq(users.id, createdBy)) : [];
  const github = (forge.kind ?? "github") === "github";
  const linked = github && by?.githubLogin && by.githubUserId ? { name: by.name, account: `${by.githubUserId}+${by.githubLogin}` } : undefined;
  // With an author of the workspace's own, the bot account is only asked for the no-reply address below.
  const host =
    own && !linked
      ? undefined
      : await forge.commitAuthor?.(ws.repo).catch(async (err: unknown) => {
          const effect = own ? "commits name no co-author" : `they come from ${LEGACY_IDENTITY.name}`;
          await emit({ type: "log", step: "setup", message: `Could not look up the code host's bot account for commits, so ${effect}: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500) });
          return undefined;
        });
  // On GitHub only ever the no-reply address, so only for a linked account: someone's own email would stay in the
  // history for good, and is public in a public repository. The App's own address says which GitHub this is
  // (github.com, or a company's). The other hosts have no accounts to link, and match a co-author by email.
  const noReply = /^\d+\+.+@((?:users\.)?noreply\..+)$/.exec(host?.email ?? "")?.[1];
  const coAuthor = !github ? by && { name: by.name, email: by.email } : linked && noReply ? { name: linked.name, email: `${linked.account}@${noReply}` } : undefined;
  return {
    identity: own ?? host ?? LEGACY_IDENTITY,
    coAuthors: coAuthor ? [coAuthor] : [],
    signOff: ws.commitSignOff,
    settingsUrl: `${baseUrl}/w/${ws.id}?tab=settings#ws-commits`,
  };
}

/**
 * `target`, whose every call first asks `confirm`: whether the run is still this execution's. For the code
 * host, which covers what the run opens, posts and closes there and also each push, because the git gateway
 * asks for the remote (`gitRemote`) before it forwards one.
 */
const confirming = <T extends object>(target: T, confirm: () => Promise<void>): T =>
  new Proxy(target, {
    get(of, key) {
      const value: unknown = Reflect.get(of, key);
      return typeof value === "function" ? async (...args: unknown[]) => (await confirm(), value.apply(of, args)) : value;
    },
  });

export interface ExecutorDeps {
  db: Db;
  log: Logger;
  metrics: GustworkMetrics;
  blueprints: Map<string, Blueprint>;
  durable: DurableRuns;
  hosts: Pick<CodeHosts, "refresh" | "forgeFor" | "hostOf">;
  pools: Pick<Pools, "warm" | "target" | "imageRefusal" | "sandboxOrigin" | "environmentConfigFiles" | "environmentHostsById" | "noEnvironmentHosts" | "environmentFilesById">;
  egress: { proxy: Pick<EgressProxy, "lease">; host: string; port: number };
  git: Pick<GitGateway, "grant">;
  open: boolean;
  globalAllow: string[];
  /** USD per sandbox hour for environments that set no rate of their own. */
  defaultSandboxRate: number | undefined;
  live: Pick<LiveSandboxes, "begin">;
  checks: RunChecks;
  budgets: Pick<Budgets, "gate">;
  models: Pick<ModelAccessor, "forRun">;
  toolGateway: (token: string, proxyUrl: string, approvedKeys: string[], who: ToolSubject) => ToolGateway;
  output: RunOutput;
  issues: Issues;
  handoffs: Handoffs;
  notifications: Notifications;
  /** Reviewer prompts and the engine's clock. */
  engine: Pick<Parameters<typeof runBlueprint>[3], "prompts" | "clock">;
  /** Whether a reviewer name is a preset in the prompts directory. */
  isPreset: Parameters<typeof runReviewers>[2];
  enqueueRun: (runId: string) => Promise<void>;
  /** A slot is free: a run a limit held back may start now. */
  wakeRunQueue: () => Promise<void>;
}

/** Runs one claimed run at a time, end to end: checks, model and git access, the sandbox, the blueprint, and what comes after. */
export function executor(deps: ExecutorDeps) {
  const { db, log, metrics, blueprints, durable, hosts, pools, egress, git, open, globalAllow, live, checks, models, output, issues, handoffs, notifications } = deps;

  /** Claims a run and executes it in a span, with its metrics: queue wait, duration, outcome. */
  async function execute(runId: string, opts: { claimed?: boolean } = {}) {
    const claimed = await ridingOut(() => durable.claim(runId, opts));
    if (!claimed) return; // cancelled, or already picked up
    const { run } = claimed;
    const orgId = currentOrganization();
    // Repo blueprints are named by whoever wrote them: as a metric label the name goes through safeLabel.
    const blueprint = safeLabel(run.blueprint);
    // The first attempt waited in the queue; a resumed one was handed back, not queued.
    if (!run.checkpoint && run.startedAt) metrics.queueWait.observe({ blueprint }, Math.max(0, run.startedAt.getTime() - run.createdAt.getTime()) / 1000);
    metrics.jobsActive.inc();
    const runLog = log.child({ runId: run.id, sessionId: run.sessionId ?? undefined, orgId });
    runLog.info("run started", { blueprint });
    const span = tracer().startSpan(`run ${blueprint}`, { attributes: { "gustwork.run_id": run.id, "gustwork.org_id": orgId, "gustwork.blueprint": blueprint } });
    try {
      // A Postgres that is away for a moment makes the run wait, not fail (gustwork#370). When it is back the run may be another execution's.
      await context.with(trace.setSpan(context.active(), span), () => ridingOut(() => executeClaimed(claimed, runLog), claimed.confirm));
    } catch (err) {
      failSpan(span, err);
      throw err;
    } finally {
      metrics.jobsActive.dec();
      const [done] = await db.select({ status: runs.status, startedAt: runs.startedAt, finishedAt: runs.finishedAt }).from(runs).where(eq(runs.id, run.id)).catch(() => []);
      if (done && TERMINAL.has(done.status) && done.finishedAt && !claimed.lost()) {
        metrics.runsFinished.inc({ blueprint, status: done.status });
        if (done.startedAt) metrics.runDuration.observe({ blueprint, status: done.status }, (done.finishedAt.getTime() - done.startedAt.getTime()) / 1000);
        span.setAttribute("gustwork.run_status", done.status);
        if (done.status !== "succeeded") span.setStatus({ code: SpanStatusCode.ERROR });
        // A run's error quotes command output and provider replies: only its status goes to the log (GUSTWORK_LOG_CONTENT=1 adds it).
        runLog[done.status === "succeeded" ? "info" : "warn"]("run finished", { status: done.status });
      } else {
        runLog.info("run left this worker", { status: done?.status });
      }
      span.end();
    }
  }

  async function executeClaimed(claimed: NonNullable<Awaited<ReturnType<DurableRuns["claim"]>>>, runLog: Logger) {
    const { run, controller, mine } = claimed;
    const runCtx = { runId: run.id, orgId: currentOrganization(), blueprint: safeLabel(run.blueprint), provider: "none", model: run.model };
    const obs = observeRun(runCtx, metrics, runLog);

    // Time to ready counts from this attempt's start: a resumed run starts a fresh sandbox.
    const attemptStart = Date.now();
    let ready = false;
    // Everyone with the session open sees each change as it is saved (docs/architecture.md, "Live sessions").
    const changed = async () => {
      if (run.sessionId) await notifySession(db, run.sessionId);
    };
    let watched: ReturnType<LiveSandboxes["begin"]> | undefined;
    let planTitle: string | undefined;
    // One after the other: several events can wait for Postgres at once, and each is stored in its turn.
    let stored: Promise<unknown> = Promise.resolve();
    const store = (e: RunEvent) => {
      const next = stored.then(async () => void (await db.insert(runEvents).values({ runId: run.id, event: (await dataSettings(db)).redactJson(e) })));
      stored = next.catch(() => {});
      return next;
    };
    // Bound to this run's scope: the gateways and the proxy report events from outside it.
    const emit = AsyncResource.bind(async (e: RunEvent) => {
      obs.onEvent(e);
      // Stored redacted (docs/data.md); what the run does with the event below still sees it whole.
      await store(e);
      const { redactJson, redact } = await dataSettings(db);
      await watched?.onEvent(e);
      // Time to ready: from the run starting to its agent starting, with the sandbox up and the repo checked out.
      if (e.type === "step.started" && e.kind === "agent" && !ready) {
        ready = true;
        await db.update(runs).set({ readyMs: Date.now() - attemptStart }).where(mine);
      }
      if (e.type === "output") planTitle = (await output.save(run, e)) ?? planTitle;
      if (e.type === "pr.opened") await db.update(runs).set({ prUrl: e.url }).where(eq(runs.id, run.id));
      if (e.type === "stack.item") await output.saveStackItem(run.id, e);
      // The review inbox: record and route the PR, then attach the AI review's findings.
      if (e.type === "pr.facts") await recordPullRequest(db, run.id, e).catch((err) => console.error(`[reviews] couldn't record PR #${e.number} of run ${run.id}`, err));
      if (e.type === "pr.ready") await recordReadyByRun(db, run.id, e.number).catch((err) => console.error(`[reviews] couldn't record that PR #${e.number} was marked ready`, err));
      if (e.type === "review.posted") await recordAiReview(db, run.id, e).catch((err) => console.error(`[reviews] couldn't record the AI review of PR #${e.number}`, err));
      if (e.type === "fix_round.started" || e.type === "fix_round.finished") await recordFixRound(db, run.id, e).catch((err) => console.error(`[reviews] couldn't record the fix round of PR #${e.number}`, err));
      if (e.type === "question" && run.sessionId) {
        await db.insert(messages).values({ sessionId: run.sessionId, role: "assistant", kind: "question", content: redact(e.text), runId: run.id, meta: e.toolCalls ? { toolCalls: redactJson(e.toolCalls) } : {} });
      }
      if (e.type === "question") await notifications.notifyRun(run, { event: "agent_question", latest: "The agent asked you a question", body: e.text });
      if (e.type === "agent.activity" || e.type === "egress.blocked" || e.type === "output" || e.type === "question" || e.type === "stack.item" || e.type === "pr.opened") await changed();
      if (SLACK_EVENTS.has(e.type)) await notifications.notifySlack(run);
    });

    let lease: Lease | undefined;
    let revokeGit: (() => void) | undefined;
    // The run's branch, when the gateway lets it push there: a run that pushes keeps its sandbox for a while.
    let pushBranch: string | undefined;
    let revokeModel: (() => void) | undefined;
    let limitTimer: NodeJS.Timeout | undefined;
    // Sandbox time, for its cost: each sandbox counts until it is destroyed, or until the run ends here.
    const sandboxClocks: (() => void)[] = [];
    let sandboxMs = 0;
    // Whether `run_wip` may hold agent work that is nowhere else: until the engine says it doesn't.
    let unpushed = true;
    // From here on whatever goes wrong ends the run: it is already marked running, and nobody else would.
    try {
      // A run addressing review feedback shows on its pull request's stack step while it works;
      // the step moves on when the run ends (settleAddressSteps, from startNextTurn).
      await trackAddressRun(db, run, "started").catch((err) => console.error("[feedback] could not mark the stack step", err));
      await changed();
      await notifications.notifySlack(run);
      // A Linear or Jira issue this session came from moves to its "in progress" state (if mapped).
      await issues.move(run, "in_progress", emit);
      const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, run.workspaceId));
      if (!ws) throw new Error(`workspace ${run.workspaceId} not found`);
      // Hosted: nothing runs before an owner has started the trial with a GitHub account (HALL-56), once
      // the plan's sandbox hours are used up (HALL-52), or for an organization that is suspended or being
      // deleted (HALL-54). The web app refuses first; this also covers runs started from issues, reviews and restacks.
      const blocked = await runProblem(db);
      if (blocked) throw new Error(blocked);
      const bp = resolveBlueprint(blueprints, run);
      // The limit counts from the first start, so restarts don't extend it.
      const deadline = run.startedAt!.getTime() + timeLimitMs(bp);
      const limitMessage = `Stopped: the run reached its time limit of ${formatLimit(bp.timeoutMinutes)}. Raise timeoutMinutes in the ${bp.name} blueprint if it needs longer.`;
      limitTimer = setTimeout(() => controller.abort(new Stop("time_limit", limitMessage)), Math.max(0, deadline - Date.now()));
      // Access and budgets were checked when the run was queued; check again, as they may have changed since.
      // Only for runs that call a model: a restack (after a merge, or a closed PR) costs nothing and must
      // still run when a budget is used up, or the team's open PRs would stay stuck on a merged one.
      const policy = await loadOrgPolicy(db);
      // Nobody picked an environment (a hand-off from Slack or the CLI), or the one it had was deleted: the run
      // gets the default, with its image, allowed hosts and config files (gustwork#323). Stored, so the run page
      // shows it, a resumed run keeps it, and the warm pool counts it. Before the access check, which covers it.
      if (!run.environmentId) {
        run.environmentId = await defaultEnvironmentId(db, run);
        if (run.environmentId) await db.update(runs).set({ environmentId: run.environmentId }).where(mine);
      }
      if (usesModel(bp)) {
        const refused = await checks.refusal(run, ws, policy, usesAgent(bp));
        if (refused) throw new Error(refused);
      }
      const access = usesModel(bp) ? await models.forRun(run, ws, emit, usesAgent(bp)) : noModel(run.model);
      revokeModel = access.revoke;
      runCtx.provider = access.provider;
      const { model } = access;
      const chat = obs.chat(access.chat);
      const [environment] = run.environmentId ? await db.select().from(environments).where(eq(environments.id, run.environmentId)) : [];
      // The rate is copied once, when the run first starts: a later price change never rewrites its cost.
      if (run.sandboxRateUsd === null) {
        const rate = environment?.hourlyRateUsd ?? deps.defaultSandboxRate ?? null;
        if (rate !== null) await db.update(runs).set({ sandboxRateUsd: rate }).where(and(eq(runs.id, run.id), sql`${runs.sandboxRateUsd} is null`));
      }
      // The repositories this run's teams may use, of `repos` (gustwork#186): checked here as the workspace's own repository is.
      const usableRepos = async (repos: string[]) => splitSubmoduleRepos(db, ...(await checks.runAccess(run, ws).then((a) => [a.teams, a.subject] as const)), safeSubmoduleRepos(repos));
      // The workspace's submodule repositories, less the ones this run's teams may not use: the list may be older than a unit's rule.
      const submodules = await usableRepos(ws.submoduleRepos);
      if (submodules.dropped.length) {
        const n = submodules.dropped.length === 1;
        await emit({
          type: "log",
          step: "clone",
          message: `Submodule ${n ? "repository" : "repositories"} ${submodules.dropped.join(", ")} left out: this workspace's team may not use ${n ? "it" : "them"}. Ask an organization admin to change which business unit owns ${n ? "it" : "them"} or what the unit's Sharing includes, or remove ${n ? "it" : "them"} under Settings → Checkout.`,
        }).catch(() => {});
      }
      const checkout = { ...ws, submoduleRepos: submodules.allowed };
      const i = run.inputs;
      const inputs: RunInputs = {
        repo: ws.repo,
        // A review's pull request may target another branch than the workspace's base. Work on a branch
        // of its own keeps the base it started on (below, once there is a forge to ask).
        base: str(i.base) || ws.baseBranch,
        branch: run.branch ?? undefined,
        question: str(i.question),
        plan: str(i.plan),
        title: str(i.title),
        planSource: i.shortPath === true ? await handoffs.shortPlanSource(run) : "an approved plan",
        instructions: str(i.instructions),
        history: str(i.history),
        prNumber: typeof i.prNumber === "number" ? i.prNumber : undefined,
        stack: Array.isArray(i.stack) ? (i.stack as StackItem[]) : undefined,
        approvedToolCalls: Array.isArray(i.approvedToolCalls) ? i.approvedToolCalls.filter((k): k is string => typeof k === "string") : undefined,
        review: { ...ws.review, reviewers: await runReviewers(db, ws, deps.isPreset) },
        requiredReviewers: policy.requiredReviewers,
        ci: { wait: ws.ciWait, maxFixes: ws.ciMaxFixes, ignoreChecks: ws.ciIgnoreChecks ?? [] },
        readyWhenGreen: ws.readyWhenGreen,
        fixFindings: ws.fixFindings,
        restackMode: ws.restackMode,
        clone: cloneOptions(checkout),
        since: await reviewedSince(db, run, str(i.since)),
        headSha: str(i.headSha),
        issue: await issues.sessionIssue(run),
      };
      // One forge per run: with the GitHub App, each run mints its own repo-scoped tokens.
      await hosts.refresh();
      const forge = confirming(obs.forge(hosts.forgeFor(hosts.hostOf(ws))), claimed.confirm);
      // A workspace's base branch may change while a stack is open: the run stays on the base it started on (gustwork#202).
      inputs.base = await runBase(forge, ws, run, async (base) => {
        await db.update(runs).set({ inputs: sql`${runs.inputs} || ${JSON.stringify({ base })}::jsonb` }).where(eq(runs.id, run.id));
      });
      // A hand-off may pick another base than the workspace's (gustwork#207): its pull request says so.
      if (ownsBranch(run)) inputs.workspaceBase = ws.baseBranch;
      // A workspace that pushes to a fork (gustwork#213): the run fetches the repository and pushes its branches to the fork.
      const fork = pushForkOf(ws);
      if (fork && !forge.forks) {
        throw new Error(`This workspace pushes to the fork ${fork}, which Gustwork can't do on ${codeHostTerms(forge.kind).name} yet. Clear "Push to a fork" in the workspace's settings (Checkout), or see docs/code-hosts.md.`);
      }
      if (fork) inputs.headRepo = fork;
      // One change across several repositories (gustwork#213): this run implements its own repository's
      // steps, may fetch the others, and links the pull requests the earlier legs opened.
      const change = changeOf(run.inputs);
      let changeRepos: string[] = [];
      if (change && STACK_BLUEPRINTS.has(run.blueprint)) {
        const leg = change.legs[change.leg]!;
        const others = [...new Set(change.legs.map((l) => l.repo))].filter((r) => r.toLowerCase() !== ws.repo.toLowerCase());
        // As for submodule repositories: only the ones this run's teams may use (gustwork#186).
        const usable = await usableRepos(others);
        if (usable.dropped.length) {
          await emit({ type: "log", step: "clone", message: `Not readable from this run: ${usable.dropped.join(", ")}. This workspace's team may not use ${usable.dropped.length === 1 ? "it" : "them"}, so the run works from the plan alone there.` }).catch(() => {});
        }
        changeRepos = usable.allowed;
        const related = await relatedPullRequests(db, run);
        inputs.steps = leg.steps;
        // Only the change's last repository finishes the work: the other legs' pull requests leave the session's issue open.
        inputs.closesIssue = change.leg === change.legs.length - 1;
        inputs.changeRepos = change.legs.map((l) => l.repo);
        inputs.related = related.map(({ branch: _branch, ...r }) => r);
        inputs.change = changeBrief({ repo: ws.repo, others: changeRepos, related: related.filter((r) => changeRepos.some((o) => o.toLowerCase() === r.repo.toLowerCase())), origin: gitOriginUrl });
      }
      // A planner is told which other repositories one plan may span, and how a step names one: the
      // linked workspaces on this one's code host (a change stays on one host, gustwork#212).
      if (run.blueprint === "plan" && ws.linkedWorkspaces.length) {
        inputs.linked_repos = linkedReposBrief(
          ws.repo,
          (await linkedWorkspacesOf(db, ws))
            .filter((w) => hosts.hostOf(w) === hosts.hostOf(ws))
            .map((w) => w.repo)
            .filter((r) => r.toLowerCase() !== ws.repo.toLowerCase()),
        );
      }
      // Who the run's commits come from, and the key they are signed with (docs/commit-identity.md).
      // The key stays in this process: the engine signs each commit object here, before the push.
      inputs.commit = await commitSettings(db, ws, run.createdBy, forge, emit, await notifications.baseUrl());
      const signingKey = ws.commitSigningKeyEnc ? await openSecret(db, ws.organizationId, ws.commitSigningKeyEnc) : undefined;
      // The provider is not on the list: only the gateway talks to it. The gateway's own address is, for
      // clients that send everything through HTTP(S)_PROXY and ignore NO_PROXY.
      const hostsAllowed = sandboxHosts(environment ?? null, policy);
      const allow = open ? [] : [`${egress.host}:${egress.port}`, ...(hostsAllowed ?? DEFAULT_ALLOWED_HOSTS), ...globalAllow];
      lease = egress.proxy.lease({ allow, open, onBlocked: ({ host, port }) => void emit({ type: "egress.blocked", host, port }).catch(() => {}) });
      const proxyUrl = lease.url(egress.host, egress.port);
      const pushPrefix = await pushPrefixOf(db, run);
      pushBranch = run.branch && isPushableBranch(run.branch, pushPrefix) ? run.branch : undefined;
      // A guest team's paths (gustwork#221): the git gateway refuses a push that changes a file outside them.
      const guest = await checks.runGuest(run, ws);
      const pathScopes = guest?.paths ?? [];
      if (pathScopes.length && pushBranch) {
        await emit({ type: "log", step: "clone", message: `${guest!.name} is a guest team here: this run may change only ${describeScopes(pathScopes)}. A push that changes other files is refused.` }).catch(() => {});
      }
      revokeGit = git.grant(lease.token, {
        repo: ws.repo,
        pushBranch,
        pushPrefix,
        ...(pathScopes.length ? { pathScopes, pathBase: inputs.base } : {}),
        remote: () => forge.gitRemote(ws.repo),
        // Fetch only: the submodule repositories, and the other repositories of the run's change.
        readOnly: submoduleGrants(forge, [...new Set([...checkout.submoduleRepos, ...changeRepos])].filter((r) => r.toLowerCase() !== fork?.toLowerCase())),
        // The one repository the run pushes to is then the fork: the repository itself is fetch-only.
        ...(fork ? { pushTo: { repo: fork, remote: () => forge.gitRemote(fork) } } : {}),
      });
      if (environment) pools.environmentHostsById.set(environment.id, hostsAllowed);
      else pools.noEnvironmentHosts.set(currentOrganization(), hostsAllowed);
      // Registry mirrors and the like: written into the run's sandbox before anything else happens in it.
      const configFiles = environment ? ((await pools.environmentConfigFiles(environment)).get(environment.id) ?? []) : [];
      if (environment) pools.environmentFilesById.set(environment.id, configFiles);
      const target = pools.target(currentOrganization(), environment, checkout);
      const refusedImage = pools.imageRefusal(target.image, environment?.unitId ?? null, policy);
      if (refusedImage) throw new Error(`${refusedImage} Change the image of the ${target.environmentName} environment (Admin → Environments).`);
      const pooled = {
        create: async (o: { image?: string; labels?: Record<string, string> }) => {
          // The run label (a cold start) or adopt (a warm one) lets the reaper find it if this worker dies.
          // A blueprint may pin an image of its own: on hosted it comes from the same registries as an environment's.
          const refusedPin = o.image === undefined ? null : pools.imageRefusal(o.image, environment?.unitId ?? null, policy);
          if (refusedPin) throw new Error(`${refusedPin} Change the image the blueprint names.`);
          const sandbox = await obs.sandbox(() => pools.warm.claim(target, { ...o, labels: { ...o.labels, run: run.id } }));
          if (sandbox.warm) await sandbox.adopt?.(run.id).catch((err) => console.warn(`[pool] could not mark sandbox ${sandbox.id.slice(0, 12)} for run ${run.id}:`, err));
          // Here rather than in a provider, so a sandbox from the pool or a snapshot gets the files as they are now.
          try {
            await writeSandboxFiles(sandbox, configFiles);
          } catch (err) {
            await sandbox.destroy().catch(() => {});
            throw new Error(`${err instanceof Error ? err.message : String(err)} Check the config files of the ${target.environmentName} environment (Admin → Environments).`);
          }
          const note = (message: string) => void emit({ type: "log", step: "setup", message }).catch(() => {});
          const ready = open ? sandbox : withEnv(sandbox, await prepareSandbox(sandbox, proxyEnv(proxyUrl, [egress.host]), note));
          const timed = metered(ready, (ms) => void (sandboxMs += ms));
          sandboxClocks.push(timed.stop);
          return timed.sandbox;
        },
      };
      // From here the sandbox, the lease and the git grant belong to `live`: they may outlive this function
      // so a person can still open the sandbox after the run (see `finally`).
      const held = { lease, revokeGit };
      watched = live.begin(run.id, {
        secrets: [model.apiKey, lease.token],
        stopped: controller.signal,
        cleanup: () => (held.revokeGit(), held.lease.release()),
      });
      const sandboxes = watched.provide(pooled);
      const origin = (repo: string) => pools.sandboxOrigin(repo, proxyUrl, hosts.hostOf(ws));
      const [{ n: docCount } = { n: 0 }] = await db.select({ n: count() }).from(docSources).where(eq(docSources.workspaceId, ws.id));
      // Only the sources on repositories this run's teams may use (gustwork#186), as for code search.
      const docsAccess = docCount > 0 ? await checks.runAccess(run, ws) : undefined;
      const docs = docsAccess ? pgDocsSearch(db, ws.id, { sources: await docsSearchSources(db, ws.id, docsAccess.teams, docsAccess.subject) }) : undefined;
      // The agent's unpushed work from before a restart (gustwork#236), or from an earlier run on the branch (gustwork#372): the engine puts it back after the checkout.
      const wip = await savedWork(db, run, bp, async (other) => {
        const theirs = await checks.runGuest(other, ws);
        return !theirs?.gone && String(theirs?.paths ?? []) === String(pathScopes);
      });
      const result = await runBlueprint(
        bp,
        inputs,
        model,
        {
          ...deps.engine,
          chat,
          forge,
          origin,
          sandboxes,
          takeovers: watched.control,
          docs,
          tools: deps.toolGateway(lease.token, proxyUrl, inputs.approvedToolCalls ?? [], { ws: { teamId: billedTeamOf(run, ws) }, createdBy: run.createdBy }),
          harness: harnessFor(run.harness, model),
          halt: access.halt,
          modelFailure: access.modelFailure,
          providerKeys: access.providerKeys,
          budgetGate: async () => deps.budgets.gate(await checks.billingOf(run, ws), run.providerId),
          onPhase: access.setPhase,
          testMaps: pgTestMaps(db, { runId: run.id }),
          signCommit: signingKey ? async (payload) => sshSign(payload, signingKey) : undefined,
        },
        emit,
        {
          signal: controller.signal,
          resume: (run.checkpoint ?? undefined) as Checkpoint | undefined,
          onCheckpoint: async (checkpoint) => {
            await db.update(runs).set({ checkpoint }).where(mine);
          },
          wip,
          saveWip: async (w) => {
            if (!w) {
              await db.delete(runWip).where(eq(runWip.runId, run.id));
              return;
            }
            const row = { step: w.step, item: w.item ?? null, final: w.final, anchor: w.anchor, patch: w.patch, savedAt: new Date() };
            await db
              .insert(runWip)
              .values({ runId: run.id, ...row })
              .onConflictDoUpdate({ target: runWip.runId, set: row });
          },
          // A shutdown hands the run to the next worker, and after the time limit the next run goes on: the agent's work goes with it. A cancel needs none.
          keepWorkOnStop: () => ["shutdown", "time_limit"].includes((controller.signal.reason as Stop | undefined)?.kind ?? ""),
        },
      );
      unpushed = Boolean(result.unpushed);

      const stop = controller.signal.aborted ? (controller.signal.reason as Stop) : undefined;
      if (stop?.kind === "shutdown") {
        await claimed.handOff();
        return;
      }
      // Cancelled (in the web app, or when its creator was removed), or taken over by another worker:
      // the row is no longer ours to write.
      if (stop?.kind === "cancelled" || stop?.kind === "lost") return;
      // Only the time limit is left: a stopped run that the user didn't cancel failed.
      const status = result.status === "cancelled" ? "failed" : result.status;
      const end = { status, error: result.error ?? null, prUrl: result.pr?.url || run.prUrl };
      let due: string[] = [];
      const updated = await claimed.finish(end, async (tx) => void (due = await recordEnd(tx, notifications, run, { ...end, question: !!result.question })));
      // "Make this change" (gustwork#195): the plan goes to an agent as one pull request, unless it now needs approval.
      // Before the comment on the issue, which says what became of a plan asked for with `/gustwork fix`.
      const short = updated && result.status === "succeeded" && planTitle ? await handoffs.shortPathHandOff(run) : null;
      if (updated) await issues.report(run, { status, question: !!result.question, prs: result.prs, planTitle, shortPath: shortPathNote(run, short) }, emit);
      // One change across repositories (gustwork#213): link its pull requests, then start the next repository's run.
      if (updated && result.status === "succeeded") await handoffs.continueChange(run, forge);
      await notifications.send(due);
    } catch (err) {
      // What becomes of the run is up to the execution that has it now.
      if (claimed.lost()) return;
      // It may quote what a command printed.
      const end = { status: "failed" as const, error: cleanText(err instanceof Error ? err.message : String(err)) };
      let due: string[] = [];
      if (await claimed.finish(end, async (tx) => void (due = await recordEnd(tx, notifications, run, end)))) {
        // Whoever asked on the issue may never look in Gustwork.
        await issues.report(run, { status: "failed", question: false, prs: [] }, emit);
        await notifications.send(due);
      }
    } finally {
      obs.close();
      clearTimeout(limitTimer);
      for (const stop of sandboxClocks) stop();
      // Added, not set: a resumed run's earlier attempts already counted theirs. On hosted this also meters it (usage_events).
      if (sandboxMs > 0) {
        // Also when the run is another execution's by now: this one used the time.
        await ridingOut(() => recordSandboxTime(db, run.id, sandboxMs)).catch((err) => console.warn(`[usage] could not record sandbox time for run ${run.id}:`, err));
      }
      // The run is over: its saved agent work is no use any more. Not when it was handed to another worker, or never got pushed.
      const stopKind = controller.signal.aborted ? (controller.signal.reason as Stop | undefined)?.kind : undefined;
      if (stopKind !== "shutdown" && stopKind !== "lost" && (stopKind === "cancelled" || !unpushed)) {
        await db.delete(runWip).where(eq(runWip.runId, run.id)).catch((err) => console.warn(`[wip] could not remove the saved work of run ${run.id}:`, err));
      }
      claimed.release();
      // A slot of this team (and organization) is free, so a run a limit held back may start now.
      void ridingOut(() => deps.wakeRunQueue()).catch((err) => console.warn("[queue] could not wake held runs:", err));
      revokeModel?.();
      if (watched) {
        // Runs that work on a branch keep their sandbox for a while: that is where a person picks up when the agent is stuck.
        // Not a run that was stopped (cancelled, shut down, out of time): its sandbox goes at once.
        const keep = !controller.signal.aborted && Boolean(pushBranch);
        await watched.end(keep).catch((err) => console.error("[attach]", err));
      } else {
        revokeGit?.();
        lease?.release();
      }
      // A run another execution has by now is that one's to report, and to hand the next turn from.
      if (!claimed.lost()) await notifications.notifySlack(run);
      // The agent answers one turn at a time: when a run ends, messages that waited for it become the next turn.
      // A run handed back for shutdown is still running, so nothing starts; the reaper does this if it fails the run.
      if (run.sessionId && !claimed.lost()) {
        await startNextTurn(db, run.sessionId, (runId) => deps.enqueueRun(runId)).catch((err) => console.error("[turns] could not start the next turn", err));
      }
    }
  }

  return { execute };
}
