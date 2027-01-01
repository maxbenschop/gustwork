import { can, check, checkCancelRun, checkIn, checkTakeOverRun, checkWorkspaceWork, describeCi, describeIgnored, formatMs, isBadDeploy, pushForkOf, stackStillSyncing, type RunEvent, type CodeHostTerms } from "@gustwork/core";
import { deployments, environments, providers, pullRequests, runEvents, runs, stackItems, takeovers, teamMembers, users, waitingView, workspaces } from "@gustwork/db";
import { and, asc, desc, eq, gt, isNull, ne, sql } from "drizzle-orm";
import { ArrowRightLeft, CircleAlert, CircleCheck, CircleDot, CircleX, FileSearch, FileText, FlaskConical, Gauge, GitBranch, GitPullRequest, Hand, ListX, Map as MapIcon, Plug, ScrollText, ShieldX, SquareTerminal, Undo2, WandSparkles, Wrench, type LucideIcon } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { cancelRun, keepSandbox } from "@/app/actions";
import { AutoRefresh } from "@/components/AutoRefresh";
import { ConfirmDialog } from "@/components/Dialog";
import { ActionForm } from "@/components/forms";
import { NoAccess } from "@/components/NoAccess";
import { PageHeader } from "@/components/PageHeader";
import { AttachMenu } from "@/components/run/AttachMenu";
import { CommandFeed, type FeedLine } from "@/components/run/CommandFeed";
import { SandboxTerminal } from "@/components/run/SandboxTerminal";
import { HandBackDialog, TakeOverDialog } from "@/components/run/TakeoverDialogs";
import { DeployProblem, Shipped } from "@/components/run/Shipped";
import { DeployPill, StatusPill } from "@/components/StatusPill";
import { Time } from "@/components/Time";
import { Unavailable } from "@/components/Unavailable";
import { isUuid, workDenial, workspaceForPage } from "@/lib/access";
import { PlanChange, StackBar, StackSkeleton, StackTable, stackProgress } from "@/components/stack/Stack";
import { adminNames, currentUser, denial, explainDenial } from "@/lib/auth";
import { db } from "@/lib/db";
import { codeHost, workspaceHostKind } from "@/lib/code-host";
import { readyPending } from "@/lib/reviews";
import { blockingCount, fixRoundResult } from "@/lib/fix-round";
import { blueprintLabel, HARNESS_LABEL, isLive } from "@/lib/labels";
import { runStages } from "@/lib/run-progress";
import { RailDetails } from "@/components/RailDetails";
import { duration } from "@/lib/time";
import { expectedSteps, planChangeFor, STACK_BLUEPRINTS } from "@/lib/stack";
import { runPhases, runUsage, tokens, usd } from "@/lib/usage";
import { modelOptions, planLimitHeld } from "@/lib/policy";
import { WaitingForReview } from "@/components/WaitingForReview";
import { formatHours, phaseLabel, runCost } from "@/lib/usage-report";

type Ev = {
  type: string;
  step?: string;
  kind?: string;
  ok?: boolean;
  detail?: string;
  message?: string;
  reason?: string;
  url?: string;
  content?: string;
  host?: string;
  port?: number;
  number?: number;
  reused?: boolean;
  additions?: number;
  deletions?: number;
  findings?: number;
  incomplete?: boolean;
  files?: string[];
  server?: string;
  tool?: string;
  decision?: string;
  by?: string;
  from?: string;
  to?: string;
  phase?: "autofix" | "check";
  name?: string;
  durationMs?: number;
  attempt?: number;
  timedOut?: boolean;
  output?: string;
  version?: number;
  via?: string;
  note?: string;
  filesChanged?: number;
  summary?: string;
  links?: { label: string; url: string }[];
  activity?: { kind: string; text?: string; tool?: string; target?: string };
};

type TestsEv = Extract<RunEvent, { type: "tests.finished" }>;
const n = (x: number) => x.toLocaleString("en");
const testFiles = (x: number) => (x === 1 ? "1 test file" : `${n(x)} test files`);

/** "Ran 37 of 4,120 test files (selected by coverage map, 12.0s)", or why the full suite or no tests ran. */
function presentTests(e: TestsEv): Presented {
  const again = e.attempt > 1 ? " after the agent's fix" : "";
  const took = e.durationMs !== undefined ? formatMs(e.durationMs) : "";
  const failed = e.ok === false ? (e.timedOut ? "timed out" : "failed") : "";
  const why = [e.reason, e.note && e.note.charAt(0).toUpperCase() + e.note.slice(1)].filter(Boolean).join("\n");
  const body = [why, e.output].filter(Boolean).join("\n\n") || undefined;
  if (e.ran === "none") return { icon: FlaskConical, title: `Ran no tests${again}`, body: why || undefined };
  if (e.ran === "full") {
    const title = failed ? `Full test suite ${failed} in ${took}${again}` : `Ran the full test suite (${testFiles(e.total)}, ${took})${again}`;
    return { icon: FlaskConical, tone: failed ? "bad" : "ok", title, body };
  }
  const what = `${n(e.count)} of ${testFiles(e.total)} (selected by ${e.by}, ${took})`;
  return {
    icon: FlaskConical,
    tone: failed ? "bad" : "ok",
    title: failed ? `Tests ${failed}: ran ${what}${again}` : `Ran ${what}${again}`,
    body,
    list: e.files,
    more: e.files && e.count > e.files.length ? e.count - e.files.length : 0,
  };
}

type Presented = {
  icon: LucideIcon;
  tone?: "ok" | "bad" | "warn";
  title: string;
  body?: string;
  /** Expandable: the selected tests and why each was picked. */
  list?: { path: string; why: string }[];
  more?: number;
  /** A link under the body, such as "Allow this host" on a blocked request. `external`: a page on the code host. */
  link?: { href: string; label: string; external?: boolean };
};

/**
 * Where "Allow this host" goes for the run's environment: its hosts dialog, with the host filled
 * in. Undefined when the run has no environment of its own or the viewer may not edit it; they see
 * the hint instead.
 */
type AllowHost = { envName: string; href: (target: string) => string } | undefined;

const blockedTarget = (e: Ev) => (e.port === 443 || e.port === 80 ? e.host : `${e.host}:${e.port}`);
const filesChanged = (n = 0) => (n === 1 ? "1 file changed" : `${n} files changed`);

function present(e: Ev, t: CodeHostTerms, branchUrl: (branch: string) => string, allow?: AllowHost): Presented {
  switch (e.type) {
    case "tests.finished":
      return presentTests(e as unknown as TestsEv);
    case "tests.mapped": {
      const m = e as unknown as Extract<RunEvent, { type: "tests.mapped" }>;
      return { icon: MapIcon, tone: "ok", title: `Stored a coverage map for ${m.commit.slice(0, 7)}`, body: `${n(m.tests)} tests over ${n(m.files)} files` };
    }
    case "step.started":
      return { icon: CircleDot, title: `Started ${e.step}` };
    case "step.finished":
      return e.ok ? { icon: CircleCheck, tone: "ok", title: `Finished ${e.step}` } : { icon: CircleX, tone: "bad", title: `Failed at ${e.step}`, body: e.detail };
    case "log": {
      const [first, ...rest] = (e.message ?? "").split("\n");
      return { icon: SquareTerminal, title: first || "Log output", body: rest.join("\n") || undefined };
    }
    case "pr.opened":
      return { icon: GitPullRequest, tone: "ok", title: e.reused ? `Continued on ${t.abbr} ${t.sigil}${e.number}` : `Opened a draft ${t.change}`, body: e.url };
    case "pr.facts":
      return { icon: GitPullRequest, title: `Sent ${t.abbr} ${t.sigil}${e.number} to the review inbox`, body: `+${e.additions ?? 0} −${e.deletions ?? 0}` };
    case "review.posted": {
      const issues = e.findings === 1 ? "1 issue" : `${e.findings ?? 0} issues`;
      if (!e.incomplete) return { icon: GitPullRequest, title: `Posted the AI review on ${t.abbr} ${t.sigil}${e.number}`, body: issues };
      const why = "A reviewer's answer was cut off, empty or unreadable. The review says which one.";
      return { icon: GitPullRequest, tone: "warn", title: `Posted an incomplete AI review on ${t.abbr} ${t.sigil}${e.number}`, body: e.findings ? `${issues} so far. ${why}` : why };
    }
    case "fix_round.started": {
      const f = e as unknown as Extract<RunEvent, { type: "fix_round.started" }>;
      return { icon: Wrench, title: `Fixing ${blockingCount(f.findings)}`, body: `From the AI review of ${t.abbr} ${t.sigil}${f.number}. The agent gets one attempt.` };
    }
    case "fix_round.finished": {
      const f = e as unknown as Extract<RunEvent, { type: "fix_round.finished" }>;
      const { title, body, ok } = fixRoundResult(f);
      return { icon: ok ? CircleCheck : CircleAlert, tone: ok ? "ok" : "warn", title, body };
    }
    case "feedback.addressed": {
      const f = e as unknown as Extract<RunEvent, { type: "feedback.addressed" }>;
      return { icon: GitPullRequest, tone: "ok", title: `Worked through the feedback on ${t.abbr} ${t.sigil}${f.number}${f.commit ? "" : " without changing code"}`, body: f.summary };
    }
    case "work.unfinished": {
      const w = e as unknown as Extract<RunEvent, { type: "work.unfinished" }>;
      return { icon: GitBranch, tone: "warn", title: "Pushed the agent's unfinished work", body: `What it had done when the run failed is on the branch ${w.branch}.`, link: { href: branchUrl(w.branch), label: "View branch", external: true } };
    }
    case "needs_human":
      return { icon: CircleAlert, tone: "warn", title: "Handed back to you", body: e.reason };
    case "egress.blocked":
      return allow && e.host
        ? {
            icon: ShieldX,
            tone: "warn",
            title: `Blocked a network request to ${blockedTarget(e)}`,
            body: `This host is not on the allowed hosts of the ${allow.envName} environment.`,
            link: { href: allow.href(blockedTarget(e) ?? e.host), label: "Allow this host" },
          }
        : {
            icon: ShieldX,
            tone: "warn",
            title: `Blocked a network request to ${blockedTarget(e)}`,
            body: "This host is not on the environment's allowed hosts. If the run needs it, add it under Admin → Environments.",
          };
    case "takeover.started":
      return { icon: Hand, tone: "warn", title: `${e.by} took over`, body: "The agent is paused until they hand back." };
    case "takeover.ended":
      return { icon: Undo2, tone: "ok", title: `${e.by} handed back with ${filesChanged(e.filesChanged)}`, body: e.note || undefined };
    case "sandbox.session":
      return { icon: Plug, title: e.via === "ssh" ? `${e.by} connected to the sandbox over SSH` : `${e.by} opened a terminal in the sandbox` };
    case "agent.activity":
      return e.activity?.kind === "tool"
        ? { icon: SquareTerminal, title: e.activity.tool ?? "Tool", body: e.activity.target }
        : { icon: CircleDot, title: "Agent", body: e.activity?.text };
    case "handoff.override":
      return { icon: CircleAlert, tone: "warn", title: `${e.by ?? "Someone"} handed off without approval`, body: [e.detail, e.reason && `Reason: ${e.reason}`].filter(Boolean).join("\n") };
    case "handoff.short_path":
      return { icon: FileText, title: `${e.by ?? "Someone"} took the short path`, body: `Version ${e.version ?? 1} of the plan went to an agent as one pull request without review: plans in this workspace need no approval.` };
    case "model.fallback":
      return { icon: ArrowRightLeft, tone: "warn", title: `Switched from ${e.from} to ${e.to}`, body: e.reason };
    case "stack.plan_ignored":
      return { icon: ListX, title: `${e.by ?? "Someone"} kept the stack on its plan version`, body: `Ignored the steps version ${e.version} adds.` };
    case "budget.exceeded":
      return { icon: Gauge, tone: "bad", title: "Stopped by its model budget", body: [e.reason, "Budgets and the cap per run are under Admin → Usage."].filter(Boolean).join("\n") };
    case "ci.result": {
      const c = e as unknown as Extract<RunEvent, { type: "ci.result" }>;
      const which = c.pr ? ` on ${t.abbr} ${t.sigil}${c.pr}` : "";
      const used = c.maxFixes !== undefined ? `${c.fixesUsed} of ${c.maxFixes} CI fix ${c.maxFixes === 1 ? "push" : "pushes"} used in this run.` : undefined;
      if (c.outcome === "not_waited") return { icon: CircleDot, title: `Didn't wait for CI${which}`, body: "This workspace has Don't wait for CI on. Marked not checked by CI." };
      if (c.outcome === "no_ci") return { icon: CircleDot, title: `No CI configured${which}`, body: "Nothing reported within a few minutes and the repository has no CI config. Marked not checked by CI." };
      // Checks that failed or never finished and didn't count: not required by the base branch, or on an ignore list (gustwork#210).
      const left = c.ignored?.length ? `Left out: ${describeIgnored(c.ignored)}.` : undefined;
      const notChecked = {
        only_ignored: "Every check that reported is on the ignore list, so nothing was left to judge by.",
        not_run: `No ${t.ciRun} ran for this ${t.abbr} within a few minutes. The repository's ${t.ciRun}s leave it out, by branch, path or event, or are turned off.`,
        skipped: "Every check that counts was skipped, as jobs that leave out drafts are, so nothing was tested.",
      };
      if (c.outcome === "only_ignored" || c.outcome === "not_run" || c.outcome === "skipped") return { icon: CircleDot, title: `Not checked by CI${which}`, body: [notChecked[c.outcome], left].filter(Boolean).join(" ") };
      if (c.outcome === "not_fixed") return { icon: CircleAlert, tone: "warn", title: `CI failed${which}, not fixed`, body: [used, "Sent to review as it is.", left].filter(Boolean).join(" ") };
      return { icon: CircleCheck, tone: "ok", title: `CI passed${which}`, body: [used, left].filter(Boolean).join(" ") || undefined };
    }
    case "check.finished": {
      const took = formatMs(e.durationMs ?? 0);
      const failed = e.timedOut ? "timed out" : "failed";
      const again = (e.attempt ?? 1) > 1 ? " after the agent's fix" : "";
      if (e.phase === "autofix") {
        return { icon: WandSparkles, tone: e.ok ? undefined : "warn", title: `Autofix ${e.name} ${e.ok ? "ran" : failed} in ${took}${again}`, body: e.output };
      }
      return e.ok
        ? { icon: CircleCheck, tone: "ok", title: `Check ${e.name} passed in ${took}${again}` }
        : { icon: CircleX, tone: "bad", title: `Check ${e.name} ${failed} in ${took}${again}`, body: e.output };
    }
    case "tool.call": {
      const name = e.tool === "*" ? e.server : `${e.server} → ${e.tool}`;
      if (e.decision === "allowed") return { icon: Wrench, title: `Called ${name}` };
      if (e.decision === "approval_required") return { icon: CircleAlert, tone: "warn", title: `Held ${name} for approval` };
      return { icon: ShieldX, tone: "warn", title: `Blocked a tool call: ${name}`, body: e.reason ? `Blocked because ${e.reason}.` : undefined };
    }
    case "tool.result":
      // Gustwork's code search: what it found, with each file's GitHub link (shown as text, never as HTML).
      return { icon: FileSearch, title: e.summary ?? `Used ${e.server} → ${e.tool}`, body: (e.links ?? []).map((l) => l.url).join("\n") || undefined };
    case "rules.applied": {
      const files = e.files ?? [];
      return { icon: ScrollText, title: `Gave the agent ${files.length} rule ${files.length === 1 ? "file" : "files"} for ${e.step}`, body: files.join("\n") };
    }
    case "output":
      return { icon: FileText, title: e.kind === "plan" ? "Wrote a plan" : "Wrote an answer", body: (e.content ?? "").slice(0, 400) };
    default:
      return { icon: CircleDot, title: e.type };
  }
}

/** The run's events as terminal lines: commands the agent ran, its other tool calls, and step output. */
function feed(events: { id: number; event: unknown }[]): FeedLine[] {
  const out: FeedLine[] = [];
  for (const { id, event } of events) {
    const e = event as Ev;
    const add = (kind: FeedLine["kind"], text?: string) => text && out.push({ id, kind, text });
    if (e.type === "agent.activity") {
      const a = e.activity;
      if (a?.kind === "text") add("text", a.text);
      else if (a?.tool === "Bash") add("command", a.target ?? "");
      else add("tool", [a?.tool, a?.target].filter(Boolean).join(" "));
    } else if (e.type === "step.started") add("step", `# ${e.step}`);
    else if (e.type === "log") add("output", e.message);
    else if (e.type === "tool.result") add("tool", e.summary);
    else if (e.type === "step.finished" && !e.ok) add("error", e.detail || `${e.step} failed`);
    else if (e.type === "egress.blocked") add("error", `Blocked a network request to ${blockedTarget(e)}`);
    else if (e.type === "takeover.started") add("step", `# ${e.by} took over`);
    else if (e.type === "takeover.ended") add("step", `# ${e.by} handed back with ${filesChanged(e.filesChanged)}`);
  }
  return out;
}

/** "Sandbox stops in 15m". */
function until(date: Date) {
  const minutes = Math.max(0, Math.ceil((date.getTime() - Date.now()) / 60_000));
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`;
}

/** "Implementation run" in the browser tab, for people who may open the run's workspace. */
export async function generateMetadata({ params }: { params: Promise<{ runId: string }> }): Promise<Metadata> {
  if (await denial("view_workspaces")) return {};
  const { runId } = await params;
  if (!isUuid(runId)) return {};
  try {
    const [run] = await db.select({ blueprint: runs.blueprint, workspaceId: runs.workspaceId }).from(runs).where(eq(runs.id, runId));
    const found = run ? await workspaceForPage(run.workspaceId) : null;
    return run && found && !found.denied ? { title: `${blueprintLabel(run.blueprint)} run in ${found.ws.name}` } : {};
  } catch {
    return {};
  }
}

export default async function RunPage({ params, searchParams }: { params: Promise<{ runId: string }>; searchParams: Promise<{ tab?: string }> }) {
  const held = await planLimitHeld();
  const blocked = await denial("view_workspaces");
  if (blocked) return <NoAccess reason={blocked} />;
  const { runId } = await params;
  // The layout's 404 doesn't stop this page from rendering beside it: a mistyped link must not reach the database (gustwork#344).
  if (!isUuid(runId)) notFound();
  const tab = (await searchParams).tab === "terminal" ? "terminal" : "activity";
  const [row] = await db
    .select({ run: runs, ws: workspaces, provider: providers, by: users.name })
    .from(runs)
    .innerJoin(workspaces, eq(runs.workspaceId, workspaces.id))
    .leftJoin(providers, eq(runs.providerId, providers.id))
    .leftJoin(users, eq(runs.createdBy, users.id))
    .where(eq(runs.id, runId));
  if (!row) notFound();
  const { run, ws, provider, by } = row;
  // The workspace's own code host (gustwork#212): a GitLab workspace says "merge request" on any install.
  const host = await workspaceHostKind(ws);
  const { terms: t, links } = await codeHost(host);
  const branchUrl = (branch: string) => links.branch(pushForkOf(ws) ?? ws.repo, branch);
  // A hand-off may build on another branch than the workspace's (gustwork#207). A run on someone's pull request follows that instead.
  const storedBase = typeof run.inputs.base === "string" ? run.inputs.base : "";
  const otherBase = run.branch && typeof run.inputs.prNumber !== "number" && storedBase && storedBase !== ws.baseBranch ? storedBase : null;
  const access = await workspaceForPage(ws.id);
  if (!access) notFound();
  if (access.denied) return <NoAccess reason={access.denied} />;
  const [events, usage, phases, noUsage, stack, newer, prs, deploys, stages] = await Promise.all([
    // stack.item events show as the Stack table, not one by one.
    db
      .select()
      .from(runEvents)
      .where(and(eq(runEvents.runId, run.id), ne(sql`${runEvents.event}->>'type'`, "stack.item")))
      .orderBy(asc(runEvents.id)),
    runUsage(run.id),
    runPhases(run.id),
    // Cost is spend: shown to people who may see usage (View usage), like the Usage page.
    denial("view_usage"),
    db.select().from(stackItems).where(eq(stackItems.runId, run.id)).orderBy(asc(stackItems.position)),
    // Answering the agent's question continues the branch in a newer run, which takes the stack over.
    run.branch
      ? db
          .select({ id: runs.id, blueprint: runs.blueprint })
          .from(runs)
          // Not itself: the database keeps microseconds that the Date passed back here has lost.
          .where(and(eq(runs.workspaceId, ws.id), eq(runs.branch, run.branch), ne(runs.id, run.id), gt(runs.createdAt, run.createdAt)))
          .orderBy(desc(runs.createdAt))
          .limit(1)
      : Promise.resolve([]),
    // Following the run's PRs past merge (docs/deploys.md).
    db.select().from(pullRequests).where(eq(pullRequests.runId, run.id)).orderBy(asc(pullRequests.stackPosition), asc(pullRequests.number)),
    db.select().from(deployments).where(eq(deployments.runId, run.id)).orderBy(desc(deployments.updatedAt)),
    runStages([run]),
  ]);
  // The newest failed or rolled-back deploy that is still the latest report for its environment and PR.
  const problem =
    run.deployStatus && isBadDeploy(run.deployStatus)
      ? deploys.find((d) => isBadDeploy(d.status) && !deploys.some((o) => o.pullRequestId === d.pullRequestId && o.environment === d.environment && o.updatedAt > d.updatedAt))
      : undefined;
  const [investigator] = problem?.investigatedBy ? await db.select({ name: users.name }).from(users).where(eq(users.id, problem.investigatedBy)) : [];
  const [investigateModels, noPlans] = problem ? await Promise.all([modelOptions(await currentUser(), access.ws), workDenial("write_plans", access.ws)]) : [{ options: [], restricted: false }, null];
  const continuedIn = newer[0] ? { runId: newer[0].id, restack: newer[0].blueprint === "restack-stack" } : undefined;
  const live = isLive(run.status);
  const cost = runCost(phases, { ms: run.sandboxMs, rateUsd: run.sandboxRateUsd });
  // A finished stack that still owns its branch can be retried, and can take a plan change.
  const owns = stack.length > 0 && !continuedIn && !live;
  // The steps whose pull request is still a draft on the code host: each can be marked ready on its own.
  const draftPrs = new Map(
    prs.filter((p) => p.draft === true && p.state !== "merged" && p.state !== "closed").map((p) => [p.number, { id: p.id, pending: readyPending(p), error: p.readyError }]),
  );
  const noMarkReady = draftPrs.size ? await workDenial("hand_off", access.ws) : null;
  const [noHandoff, planChange] = owns ? await Promise.all([workDenial("hand_off", access.ws), planChangeFor(run, stack, access.ws)]) : [null, null];
  // After the run, the worker keeps open PRs in step with GitHub: look again now and then.
  const syncing = stack.some((i) => stackStillSyncing(i, { ...run, superseded: !!continuedIn }));
  const checkTimes = events
    .map((e) => e.event as RunEvent)
    .flatMap((e): { label: string; ok: boolean; durationMs: number; attempt: number; timedOut?: boolean }[] => {
      if (e.type === "check.finished") return [{ label: `${e.phase === "autofix" ? "autofix: " : ""}${e.name}`, ok: e.ok, durationMs: e.durationMs, attempt: e.attempt, timedOut: e.timedOut }];
      // Tests that ran count as one more check. "None ran" has no time to show.
      if (e.type === "tests.finished" && e.ran !== "none" && e.ok !== undefined) {
        return [{ label: e.ran === "full" ? "tests (full suite)" : `tests (${n(e.count)} of ${n(e.total)})`, ok: e.ok, durationMs: e.durationMs ?? 0, attempt: e.attempt, timedOut: e.timedOut }];
      }
      return [];
    });
  const ciSummary = describeCi(
    events.flatMap((e) => {
      const ev = e.event as RunEvent;
      return ev.type === "ci.result" ? [ev] : [];
    }),
    t,
  );
  const fixing = events.findLast((e) => (e.event as RunEvent).type.startsWith("fix_round."))?.event as RunEvent | undefined;
  // Every rule file any agent step of this run was given, in the order they were first used.
  const rules = [...new Set(events.flatMap((e) => { const ev = e.event as RunEvent; return ev.type === "rules.applied" ? ev.files : []; }))];
  const creatorTeams = run.createdBy ? (await db.select({ teamId: teamMembers.teamId }).from(teamMembers).where(eq(teamMembers.userId, run.createdBy))).map((t) => t.teamId) : [];
  const me = await currentUser();
  // "Allow this host" on blocked requests, for people who may edit the run's environment.
  const [env] = run.environmentId && events.some((e) => (e.event as Ev).type === "egress.blocked") ? await db.select({ id: environments.id, name: environments.name, unitId: environments.unitId }).from(environments).where(eq(environments.id, run.environmentId)) : [];
  const allowHost: AllowHost =
    env && checkIn(me, "manage_environments", { unitId: env.unitId }).allowed
      ? { envName: env.name, href: (target) => `/admin/environments?${new URLSearchParams({ env: env.id, allow: target, run: run.id })}` }
      : undefined;
  const cancel = checkCancelRun(me, { createdBy: run.createdBy, creatorTeams });
  const noCancel = cancel.allowed ? null : explainDenial(cancel, await adminNames());

  // Attaching: who may, whether there is a sandbox to attach to, and who is driving (docs/security.md).
  const take = checkTakeOverRun(me, { createdBy: run.createdBy, creatorTeams });
  // A take-over gives a shell that can push, so a guest team's View access isn't enough (gustwork#221).
  const work = checkWorkspaceWork(me, access.ws);
  const mayTake = take.allowed && work.allowed;
  let noTake: string | null = work.allowed ? null : work.reason;
  if (!take.allowed) {
    const base = check(me, "take_over_runs");
    noTake = base.allowed && by ? `Only ${by} and admins can take over this run.` : explainDenial(base.allowed ? take : base, await adminNames());
  }
  const [takeover] = await db
    .select()
    .from(takeovers)
    .where(and(eq(takeovers.runId, run.id), isNull(takeovers.handedBackAt), isNull(takeovers.endedAt)))
    .orderBy(asc(takeovers.requestedAt))
    .limit(1);
  const hasSandbox = Boolean(run.sandboxId && run.sandboxEndpoints);
  const driving = takeover?.userId === me.id;
  /** The run has ended and its sandbox is being kept for a while. */
  const kept = hasSandbox && !live;
  const shell = mayTake && hasSandbox && (kept || (driving && run.status === "taken_over"));
  const href = (t: string) => (t === "activity" ? `/runs/${run.id}` : `/runs/${run.id}?tab=${t}`);
  // A hand-off waiting for review capacity (gustwork#214): why, and what to review to free a slot.
  const waiting = await waitingView(db, run);
  const noOverride = waiting ? await denial("hand_off_over_review_cap") : null;

  return (
    <div className="page">
      <AutoRefresh active={live || syncing} everyMs={live ? 2000 : 30_000} />
      <PageHeader
        kicker={<Link href="/runs">Runs</Link>}
        title={
          <>
            {blueprintLabel(run.blueprint, t)} <StatusPill status={run.status} stage={stages.get(run.id)} doing={fixing?.type === "fix_round.started" ? "Fixing review findings" : undefined} held={held} reviewHeld={!!run.heldForReviewAt} live />
            {run.deployStatus && <DeployPill status={run.deployStatus} />}
          </>
        }
        actions={
          <>
            {run.sessionId && (
              <Link href={`/w/${ws.id}/s/${run.sessionId}`} className="btn btn-md">
                Open session
              </Link>
            )}
            {hasSandbox &&
              (noTake ? (
                <>
                  <Unavailable reason={noTake} className="btn btn-md">
                    <Plug size={14} strokeWidth={2.25} /> Attach
                  </Unavailable>
                  {/* Whoever took over before their team lost the level can still hand back. */}
                  {driving && take.allowed && <HandBackDialog runId={run.id} driver={takeover!.userName} own />}
                </>
              ) : (
                <>
                  <AttachMenu runId={run.id} terminalHref={href("terminal")} ssh={Boolean(run.sandboxEndpoints?.ssh)} agentWorking={run.status === "running"} />
                  {run.status === "running" && !takeover && <TakeOverDialog runId={run.id} variant="outline" />}
                  {takeover && (driving || can(me, "take_over_any_run")) && <HandBackDialog runId={run.id} driver={takeover.userName} own={driving} />}
                </>
              ))}
            {live &&
              (noCancel ? (
                <Unavailable reason={noCancel} className="btn btn-md">
                  Cancel run
                </Unavailable>
              ) : (
                <ConfirmDialog
                  trigger="Cancel run"
                  title="Cancel this run?"
                  consequences={
                    <>
                      <p>The agent stops where it is and the run ends as Cancelled. Changes it hasn&apos;t pushed to its branch yet may be lost.</p>
                      <p>What it already pushed, and any {t.change} it opened, stays as it is.</p>
                    </>
                  }
                  confirmLabel="Cancel run"
                  pendingLabel="Cancelling…"
                  successMessage="Run cancelled"
                  action={cancelRun.bind(null, run.id)}
                />
              ))}
            {run.prUrl && stack.length === 0 && (
              <a className="btn btn-primary btn-md" href={run.prUrl} target="_blank" rel="noreferrer">
                <GitPullRequest size={14} strokeWidth={2.25} /> Open {t.change}
              </a>
            )}
          </>
        }
      />

      {waiting && <WaitingForReview runId={run.id} view={waiting} denied={noOverride} />}

      <dl className="summary">
        <div>
          <dt>Started</dt>
          <dd>
            <Time date={run.createdAt} />
            {by ? ` by ${by}` : ""}
          </dd>
        </div>
        <div>
          <dt>Duration</dt>
          <dd>{run.startedAt ? duration(run.startedAt, run.finishedAt) : "Not started"}</dd>
        </div>
        {run.readyMs !== null && (
          <div>
            <dt>Time to ready</dt>
            <dd title="From the run starting to its agent starting">{(run.readyMs / 1000).toFixed(1)}s</dd>
          </div>
        )}
        <div>
          <dt>Workspace</dt>
          <dd>
            <Link href={`/w/${ws.id}`} className="link">
              {ws.name}
            </Link>
          </dd>
        </div>
        <div>
          <dt>Model</dt>
          <dd className="code">{run.model}</dd>
        </div>
        <div>
          <dt>Tokens</dt>
          <dd title={`${usage.input.toLocaleString("en")} input, ${usage.cacheWrite.toLocaleString("en")} cache writes, ${usage.cacheRead.toLocaleString("en")} cache reads, ${usage.output.toLocaleString("en")} output`}>
            {usage.calls ? `${tokens(usage.input + usage.cacheWrite + usage.cacheRead)} in, ${tokens(usage.output)} out` : "None yet"}
          </dd>
        </div>
        {!noUsage && (
          <div>
            <dt>{live ? "Cost so far" : "Est. cost"}</dt>
            <dd title={cost.partial ? "Part of this run has no price: set model prices under Settings > Models, and sandbox rates under Settings > Environments" : undefined}>
              {usage.calls || run.sandboxMs ? `${usd(cost.totalUsd)}${cost.partial ? "+" : ""}` : "None yet"}
            </dd>
          </div>
        )}
        {ciSummary && (
          <div>
            <dt>CI</dt>
            <dd>{ciSummary}</dd>
          </div>
        )}
        {stack.length > 0 && (
          <div>
            <dt>Stack</dt>
            <dd>
              {stackProgress(stack)}
              <StackBar items={stack} terms={t} />
            </dd>
          </div>
        )}
      </dl>

      {run.error && (
        <div className="banner" data-tone={run.status === "needs_human" ? "warn" : "bad"} role="alert">
          {run.status === "needs_human" ? <CircleAlert size={18} /> : <CircleX size={18} />}
          <div>
            <strong>{run.status === "needs_human" ? "This run needs you" : "What went wrong"}</strong>
            <pre>{run.error}</pre>
          </div>
        </div>
      )}

      {takeover && live && (
        <div className="banner" data-tone="warn" role="status">
          <Hand size={18} />
          <div>
            {run.status === "taken_over" ? (
              <>
                <strong>{driving ? "You have control. The agent is paused." : `${takeover.userName} is driving. The agent is paused.`}</strong>
                {driving ? "Use the terminal or your editor, then hand back so the agent can continue." : "The agent continues when they hand back."}
              </>
            ) : (
              <>
                <strong>{driving ? "Stopping the agent" : `${takeover.userName} is taking over`}</strong>
                The agent and any command it is running stop within 60 seconds. A clone or a push that is under way finishes first.
              </>
            )}
          </div>
        </div>
      )}

      {stack.length > 0 && (
        <StackTable
          items={stack}
          repo={ws.repo}
          continuedIn={continuedIn}
          actions={owns ? { runId: run.id, denied: noHandoff } : undefined}
          drafts={draftPrs.size && !continuedIn ? { prs: draftPrs, denied: noMarkReady } : undefined}
          notice={planChange && <PlanChange runId={run.id} {...planChange} host={host} />}
          host={host}
        />
      )}
      {stack.length === 0 && live && STACK_BLUEPRINTS.has(run.blueprint) && <StackSkeleton count={expectedSteps(run)} host={host} />}

      {problem && (
        <DeployProblem
          host={host}
          deploy={problem}
          prNumber={prs.find((p) => p.id === problem.pullRequestId)?.number ?? 0}
          models={investigateModels}
          noPlans={noPlans}
          investigated={problem.investigatedAt ? { at: problem.investigatedAt, by: investigator?.name ?? null } : null}
        />
      )}

      <div className="two-col">
        <section aria-label={tab === "terminal" ? "Terminal" : "Activity"}>
          <nav className="tabs" aria-label="Run">
            <Link href={href("activity")} className="tab" aria-current={tab === "activity" ? "page" : undefined}>
              Activity
            </Link>
            <Link href={href("terminal")} className="tab" aria-current={tab === "terminal" ? "page" : undefined}>
              Terminal
            </Link>
          </nav>
          {tab === "terminal" &&
            (shell ? (
              <SandboxTerminal runId={run.id} announce={kept ? "Connected. The run has ended; this shell is yours." : "You have control. The agent is paused."} />
            ) : !hasSandbox && live ? (
              <p className="empty">Waiting for a sandbox. The terminal starts when the agent does.</p>
            ) : (
              <>
                {!hasSandbox && <p className="muted" style={{ marginBottom: 12 }}>This sandbox was removed when the run ended. What the agent ran is below.</p>}
                {hasSandbox && run.status === "running" && !takeover && (
                  <div className="row" style={{ marginBottom: 12, flexWrap: "wrap" }}>
                    <TakeOverDialog runId={run.id} unavailable={noTake} />
                    <span className="muted">Take over to type in the sandbox yourself.</span>
                  </div>
                )}
                {kept && noTake && <p className="muted" style={{ marginBottom: 12 }}>{noTake}</p>}
                <CommandFeed lines={feed(events)} live={live} />
              </>
            ))}
          {tab === "activity" && (
          <div className="activity">
            {events.map((e) => {
              const p = present(e.event as Ev, t, branchUrl, allowHost);
              const Icon = p.icon;
              return (
                <div key={e.id} className="event">
                  <span className="event-icon" data-tone={p.tone}>
                    <Icon size={13} strokeWidth={2.25} />
                  </span>
                  <div>
                    <div className="event-title">{p.title}</div>
                    {p.body && <pre className="code">{p.body}</pre>}
                    {p.link &&
                      (p.link.external ? (
                        <a href={p.link.href} target="_blank" rel="noreferrer" className="btn btn-md event-link">
                          {p.link.label}
                        </a>
                      ) : (
                        <Link href={p.link.href} className="btn btn-md event-link">
                          {p.link.label}
                        </Link>
                      ))}
                    {p.list && p.list.length > 0 && (
                      <details className="test-list">
                        <summary>Which tests, and why</summary>
                        <ul>
                          {p.list.map((t) => (
                            <li key={t.path}>
                              <span className="code">{t.path}</span> <span className="muted">{t.why}</span>
                            </li>
                          ))}
                          {(p.more ?? 0) > 0 && <li className="muted">and {p.more} more</li>}
                        </ul>
                      </details>
                    )}
                  </div>
                  <Time date={e.createdAt} mode="clock" className="faint" />
                </div>
              );
            })}
            {events.length === 0 && <p className="muted" style={{ padding: "12px 0" }}>{live ? "Waiting for a worker to pick this up." : "No activity was recorded."}</p>}
          </div>
          )}
          {tab === "activity" && <Shipped prs={prs} deploys={deploys} host={host} />}
        </section>
        <aside className="rail-wrap">
          <RailDetails title="Details">
          <dl className="details">
            <div>
              <dt>Run ID</dt>
              <dd className="code">{run.id.slice(0, 8)}</dd>
            </div>
            <div>
              <dt>Repository</dt>
              <dd className="code">{ws.repo}</dd>
            </div>
            {run.branch && (
              <div>
                <dt>Branch</dt>
                <dd className="code">{run.branch}</dd>
              </div>
            )}
            {otherBase && (
              <div>
                <dt>Base branch</dt>
                <dd>
                  <span className="code">{otherBase}</span> <span className="muted">instead of the workspace&apos;s {ws.baseBranch}</span>
                </dd>
              </div>
            )}
            <div>
              <dt>Provider</dt>
              <dd>{provider?.name ?? "Removed"}</dd>
            </div>
            <div>
              <dt>Model calls</dt>
              <dd>
                {usage.calls}
                {usage.fallbacks > 0 && <span className="faint"> ({usage.fallbacks} on a fallback)</span>}
                {usage.refused > 0 && <span className="faint">, {usage.refused} refused</span>}
              </dd>
            </div>
            {!noUsage && (phases.length > 0 || run.sandboxMs > 0) && (
              <div>
                <dt>Usage</dt>
                <dd>
                  <ul className="usage-list" aria-label="Cost per part of the run">
                    {phases.map((p) => (
                      <li key={`${p.phase}:${p.model}`}>
                        <span>
                          {phaseLabel(p.phase)}
                          <span className="code faint">{p.model}</span>
                          <span className="faint">
                            {tokens(p.input + p.cacheWrite)} in, {tokens(p.output)} out{p.cacheRead ? `, ${tokens(p.cacheRead)} cache reads` : ""}
                          </span>
                        </span>
                        <span className="num">{p.unpriced ? (p.costUsd ? `${usd(p.costUsd)}+` : "No price set") : usd(p.costUsd)}</span>
                      </li>
                    ))}
                    {run.sandboxMs > 0 && (
                      <li>
                        <span>
                          Sandbox
                          <span className="faint">
                            {formatHours(run.sandboxMs)}
                            {run.sandboxRateUsd !== null ? ` at $${run.sandboxRateUsd}/hour` : ""}
                          </span>
                        </span>
                        <span className="num">{cost.sandboxUsd === null ? "No price set" : usd(cost.sandboxUsd)}</span>
                      </li>
                    )}
                  </ul>
                </dd>
              </div>
            )}
            <div>
              <dt>Agent</dt>
              <dd>{HARNESS_LABEL[run.harness] ?? run.harness}</dd>
            </div>
            {hasSandbox && (
              <div>
                <dt>Sandbox</dt>
                <dd>
                  <span className="code">{run.sandboxId!.slice(0, 12)}</span>
                  {run.sandboxExpiresAt && (
                    <ActionForm action={keepSandbox.bind(null, run.id)} success="Sandbox kept for another hour" className="row" style={{ flexWrap: "wrap", marginTop: 2 }}>
                      <span className="muted">Sandbox stops in {until(run.sandboxExpiresAt)}</span>
                      {mayTake && <button className="link link-btn">Keep for 1 hour</button>}
                    </ActionForm>
                  )}
                </dd>
              </div>
            )}
            {run.startedAt && (
              <div>
                <dt>Rules applied</dt>
                <dd>
                  {rules.length ? (
                    <ul className="plain-list code">
                      {rules.map((f) => (
                        <li key={f}>{f}</li>
                      ))}
                    </ul>
                  ) : (
                    <span className="muted">{live ? "None yet" : "None"}</span>
                  )}
                </dd>
              </div>
            )}
            <div>
              <dt>Created</dt>
              <dd>
                <Time date={run.createdAt} mode="datetime" />
              </dd>
            </div>
            {checkTimes.length > 0 && (
              <div>
                <dt>Local checks</dt>
                <dd>
                  <ul className="check-times">
                    {checkTimes.map((c, i) => (
                      <li key={i} data-ok={c.ok}>
                        <span>
                          {c.label}
                          {c.attempt > 1 ? " (retry)" : ""}
                        </span>
                        <span className="code">{c.ok ? formatMs(c.durationMs) : `${c.timedOut ? "timed out" : "failed"}, ${formatMs(c.durationMs)}`}</span>
                      </li>
                    ))}
                  </ul>
                </dd>
              </div>
            )}
          </dl>
          </RailDetails>
        </aside>
      </div>
    </div>
  );
}
