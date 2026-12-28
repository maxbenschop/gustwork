/**
 * "My work" (issue #21): everything the signed-in person has in flight, built from
 * plain rows so it can be tested without a database. lib/my-work-data.ts loads the rows.
 *
 * What counts as yours: sessions you started, sessions where you started a run, and
 * runs you started outside a session (PR reviews). What waits on you: an unanswered
 * agent question (until a newer run in the session replaces its run), a run handed back or failed (until a later run in the same session
 * or on the same branch replaces it), open comments from teammates on a plan you
 * haven't handed off yet, and a merged change of yours that failed to deploy or was rolled
 * back, until someone asks an agent to investigate it (docs/deploys.md).
 */
import type { CodeHostTerms } from "@gustwork/core";
import type { RunStatus } from "@gustwork/db";
import { blueprintLabel } from "./labels";

export interface WorkRun {
  id: string;
  workspaceId: string;
  workspaceName: string;
  sessionId: string | null;
  blueprint: string;
  status: RunStatus;
  createdBy: string | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  branch: string | null;
  prUrl: string | null;
  error: string | null;
  /** Set while a hand-off waits for review capacity (gustwork#214). */
  heldForReviewAt?: Date | null;
}

export interface WorkSession {
  id: string;
  workspaceId: string;
  workspaceName: string;
  title: string;
  createdBy: string | null;
  createdAt: Date;
}

/** An agent question nobody has answered yet. */
export interface OpenQuestion {
  id: string;
  sessionId: string;
  runId: string | null;
  content: string;
  createdAt: Date;
}

/** A plan that isn't handed off, with the open comments teammates left on its latest version. */
export interface PlanFeedback {
  planId: string;
  sessionId: string;
  title: string;
  version: number;
  openComments: number;
  oldestAt: Date;
}

/** From run events: "PR 2 of 5: ..." logs ("MR 2 of 5: ..." on GitLab) give the stack size, "pr.opened" events the PRs so far. */
export interface PrEvent {
  runId: string;
  kind: "stack" | "opened";
  total?: number;
  /** A continued run found the PR an earlier run opened: it counts for stack progress, not as a PR opened. */
  reused?: boolean;
  at: Date;
}

/** A run of yours whose merged change failed to deploy or was rolled back, not yet investigated. */
export interface BadDeploy {
  runId: string;
  /** For its host's words (gustwork#212). */
  workspaceId?: string;
  workspaceName: string;
  sessionId: string | null;
  /** Set when the run has a session. */
  sessionHref: string | null;
  sessionTitle: string | null;
  blueprint: string;
  status: "failure" | "rolled_back";
  environment: string;
  at: Date;
}

export interface MyWorkInput {
  userId: string;
  now: Date;
  /** Midnight in the viewer's time zone. */
  dayStart: Date;
  sessions: WorkSession[];
  runs: WorkRun[];
  questions: OpenQuestion[];
  plans: PlanFeedback[];
  prEvents: PrEvent[];
  /** Already only yours and not investigated (lib/my-work-data.ts). */
  deploys?: BadDeploy[];
  /** The code host's words, so a review run is an "MR review" on GitLab. GitHub's when left out. */
  terms?: Pick<CodeHostTerms, "abbr">;
  /** Each workspace's host's words, when the install has several (gustwork#212); `terms` otherwise. */
  termsFor?: (workspaceId: string) => Pick<CodeHostTerms, "abbr">;
}

export type NeedsReason = "question" | "handed_back" | "failed" | "plan_comments" | "deploy";

export interface NeedsYouItem {
  key: string;
  reason: NeedsReason;
  title: string;
  href: string;
  workspaceName: string;
  /** "Agent asked a question", "CI still failing after 2 rounds", "Plan has 3 comments". */
  reasonText: string;
  /** The question, or the first line of the error. */
  detail: string | null;
  action: { label: string; href: string };
  since: Date;
  /** The session this item belongs to, if any; used to merge one row per session. */
  sessionId: string | null;
}

/** `waiting`: a hand-off held by its workspace's cap on open agent pull requests until one is reviewed (gustwork#214). */
export type FlightState = "needs_you" | "running" | "queued" | "waiting" | "in_review" | "done" | "failed" | "cancelled";
export type WaitingOn = "You" | "Agent" | "Review" | null;

export interface Progress {
  opened: number;
  total: number;
}

export interface FlightRun {
  id: string;
  label: string;
  href: string;
  state: FlightState;
  waitingOn: WaitingOn;
  progress: Progress | null;
  updatedAt: Date;
}

export interface FlightRow {
  key: string;
  name: string;
  href: string;
  workspaceName: string;
  state: FlightState;
  waitingOn: WaitingOn;
  progress: Progress | null;
  updatedAt: Date;
  /** Child runs worth seeing, indented under the session. Empty for a run without a session. */
  runs: FlightRun[];
  doneToday: boolean;
}

export interface MyWork {
  needsYou: NeedsYouItem[];
  inFlight: FlightRow[];
  figures: { running: number; needsYou: number; waitingOnReview: number; prsThisWeek: number };
  today: { prsOpened: number; runsFailed: number };
}

const WEEK = 7 * 86_400_000;
const ACTIVE: RunStatus[] = ["queued", "running", "taken_over"];
const IMPLEMENTS = new Set(["implement-plan", "implement-stack"]);

const sessionHref = (s: { workspaceId: string; id: string }) => `/w/${s.workspaceId}/s/${s.id}`;
const runHref = (r: { id: string }) => `/runs/${r.id}`;
const firstLine = (s: string | null) => s?.split("\n").find((l) => l.trim())?.trim() ?? null;
const latest = (...ds: (Date | null | undefined)[]) => new Date(Math.max(...ds.filter((d): d is Date => !!d).map((d) => d.getTime())));
const runUpdated = (r: WorkRun) => latest(r.createdAt, r.startedAt, r.finishedAt);

/** A handed-back or failed run stops waiting on you once a newer run continues the same work. */
function supersededBy(run: WorkRun, all: WorkRun[]): boolean {
  return all.some(
    (o) =>
      o.id !== run.id &&
      o.createdAt > run.createdAt &&
      (run.sessionId ? o.sessionId === run.sessionId : !o.sessionId && o.blueprint === run.blueprint && o.branch === run.branch && o.workspaceId === run.workspaceId),
  );
}

function runState(run: WorkRun, waiting: boolean): FlightState {
  if (run.status === "needs_human" || run.status === "failed") return waiting ? "needs_you" : run.status === "failed" ? "failed" : "done";
  if (run.status === "succeeded") return IMPLEMENTS.has(run.blueprint) && run.prUrl ? "in_review" : "done";
  if (run.status === "queued" && run.heldForReviewAt) return "waiting";
  // Taken over: a person is driving it, so it is still in flight.
  return run.status === "taken_over" ? "running" : run.status;
}

const WAITING: Record<FlightState, WaitingOn> = {
  needs_you: "You",
  running: "Agent",
  queued: "Agent",
  waiting: "Review",
  in_review: "Review",
  done: null,
  failed: null,
  cancelled: null,
};

/** Session state from its runs: needs you beats running beats in review beats the latest outcome. */
const PRECEDENCE: FlightState[] = ["needs_you", "running", "queued", "waiting", "in_review"];

export function buildMyWork(input: MyWorkInput): MyWork {
  const { userId, now, dayStart } = input;
  const termsOf = (x: { workspaceId?: string }) => (input.termsFor && x.workspaceId ? input.termsFor(x.workspaceId) : input.terms);
  const weekAgo = new Date(now.getTime() - WEEK);

  const sessionsById = new Map(input.sessions.map((s) => [s.id, s]));
  const runsBySession = new Map<string, WorkRun[]>();
  for (const r of input.runs) if (r.sessionId) runsBySession.set(r.sessionId, [...(runsBySession.get(r.sessionId) ?? []), r]);

  const mySessionIds = new Set(input.sessions.filter((s) => s.createdBy === userId || (runsBySession.get(s.id) ?? []).some((r) => r.createdBy === userId)).map((s) => s.id));
  const myRuns = input.runs.filter((r) => (r.sessionId ? mySessionIds.has(r.sessionId) : r.createdBy === userId));

  // Stack progress per run.
  const progressByRun = new Map<string, Progress>();
  // A reused PR was counted when the earlier run opened it.
  const openedEvents = input.prEvents.filter((e) => e.kind === "opened" && !e.reused);
  for (const e of input.prEvents) {
    const p = progressByRun.get(e.runId) ?? { opened: 0, total: 0 };
    if (e.kind === "stack") p.total = Math.max(p.total, e.total ?? 0);
    else p.opened += 1;
    progressByRun.set(e.runId, p);
  }
  const progressOf = (r: WorkRun): Progress | null => {
    if (r.blueprint !== "implement-stack") return null;
    const p = progressByRun.get(r.id);
    return p && p.total > 0 ? { opened: Math.min(p.opened, p.total), total: p.total } : null;
  };

  // ── Needs you ──
  // A question stops waiting on you once the agent stopped waiting on it: a newer run in the
  // session (a reply in the composer, a rerun) replaced its run, or it is over a week old.
  const questions = input.questions.filter(
    (q) => q.createdAt >= weekAgo && !(runsBySession.get(q.sessionId) ?? []).some((r) => r.id !== q.runId && r.createdAt > q.createdAt),
  );
  const questionRuns = new Set(questions.map((q) => q.runId).filter(Boolean));
  const needs: NeedsYouItem[] = [];
  for (const q of questions) {
    const s = sessionsById.get(q.sessionId);
    if (!s || !mySessionIds.has(s.id)) continue;
    needs.push({
      key: `q:${q.id}`,
      reason: "question",
      title: s.title,
      href: sessionHref(s),
      workspaceName: s.workspaceName,
      reasonText: "Agent asked a question",
      detail: firstLine(q.content),
      action: { label: "Answer", href: `${sessionHref(s)}#question-${q.id}` },
      since: q.createdAt,
      sessionId: s.id,
    });
  }
  const waitingRuns = new Set<string>();
  for (const r of myRuns) {
    if (r.status !== "needs_human" && r.status !== "failed") continue;
    if (questionRuns.has(r.id) || supersededBy(r, input.runs)) continue;
    const finished = r.finishedAt ?? r.createdAt;
    if (finished < weekAgo) continue;
    waitingRuns.add(r.id);
    const s = r.sessionId ? sessionsById.get(r.sessionId) : undefined;
    const handedBack = r.status === "needs_human";
    needs.push({
      key: `r:${r.id}`,
      reason: handedBack ? "handed_back" : "failed",
      title: s ? s.title : blueprintLabel(r.blueprint, termsOf(r)),
      href: s ? sessionHref(s) : runHref(r),
      workspaceName: r.workspaceName,
      reasonText: handedBack ? "Handed back to you" : `${blueprintLabel(r.blueprint, termsOf(r))} failed`,
      detail: firstLine(r.error),
      action: { label: handedBack ? "Take a look" : "See what failed", href: runHref(r) },
      since: finished,
      sessionId: r.sessionId,
    });
  }
  // Runs waiting on an unanswered question are waiting on you too, through the question row.
  for (const r of myRuns) if (questionRuns.has(r.id) && r.status === "needs_human") waitingRuns.add(r.id);
  for (const p of input.plans) {
    const s = sessionsById.get(p.sessionId);
    if (!s || !mySessionIds.has(s.id) || p.openComments === 0) continue;
    needs.push({
      key: `p:${p.planId}`,
      reason: "plan_comments",
      title: p.title,
      href: sessionHref(s),
      workspaceName: s.workspaceName,
      reasonText: `Plan has ${p.openComments} ${p.openComments === 1 ? "comment" : "comments"}`,
      detail: `Version ${p.version}`,
      action: { label: "Review comments", href: sessionHref(s) },
      since: p.oldestAt,
      sessionId: s.id,
    });
  }
  for (const d of input.deploys ?? []) {
    const rolledBack = d.status === "rolled_back";
    needs.push({
      key: `d:${d.runId}`,
      reason: "deploy",
      title: d.sessionTitle ?? blueprintLabel(d.blueprint, termsOf(d)),
      href: d.sessionHref ?? runHref({ id: d.runId }),
      workspaceName: d.workspaceName,
      reasonText: `${rolledBack ? "Rolled back" : "Deploy failed"} in ${d.environment}`,
      detail: `A merged change from this run ${rolledBack ? "was rolled back" : "failed to deploy"}.`,
      action: { label: "Investigate", href: runHref({ id: d.runId }) },
      since: d.at,
      sessionId: d.sessionId,
    });
  }
  needs.sort((a, b) => a.since.getTime() - b.since.getTime());

  // ── In flight ──
  const flightRun = (r: WorkRun): FlightRun => {
    const state = runState(r, waitingRuns.has(r.id));
    return { id: r.id, label: blueprintLabel(r.blueprint, termsOf(r)), href: runHref(r), state, waitingOn: WAITING[state], progress: progressOf(r), updatedAt: runUpdated(r) };
  };
  const notable = (r: WorkRun, f: FlightRun) =>
    f.state === "needs_you" || f.state === "running" || f.state === "queued" || f.state === "waiting" || (f.state === "in_review" && r.createdAt >= weekAgo) || f.updatedAt >= dayStart;

  const rows: FlightRow[] = [];
  for (const id of mySessionIds) {
    const s = sessionsById.get(id)!;
    const sRuns = [...(runsBySession.get(id) ?? [])].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const flights = sRuns.map((r) => ({ r, f: flightRun(r) }));
    const children = flights.filter(({ r, f }) => notable(r, f)).map(({ f }) => f);
    const needsHere = needs.some((n) => n.sessionId === id);
    const newest = flights[0]?.f;
    const state: FlightState = needsHere ? "needs_you" : (PRECEDENCE.find((st) => children.some((c) => c.state === st)) ?? newest?.state ?? "done");
    const updatedAt = latest(s.createdAt, ...flights.map(({ f }) => f.updatedAt), ...needs.filter((n) => n.sessionId === id).map((n) => n.since));
    const doneToday = (state === "done" || state === "failed" || state === "cancelled") && updatedAt >= dayStart;
    const inFlight = PRECEDENCE.includes(state) || doneToday;
    if (!inFlight) continue;
    const stack = flights.find(({ r }) => r.blueprint === "implement-stack");
    rows.push({
      key: `s:${s.id}`,
      name: s.title,
      href: sessionHref(s),
      workspaceName: s.workspaceName,
      state,
      waitingOn: WAITING[state],
      progress: stack?.f.progress ?? null,
      updatedAt,
      runs: children,
      doneToday,
    });
  }
  for (const r of myRuns) {
    if (r.sessionId) continue;
    const f = flightRun(r);
    if (!notable(r, f)) continue;
    const doneToday = (f.state === "done" || f.state === "failed" || f.state === "cancelled") && f.updatedAt >= dayStart;
    rows.push({ key: `r:${r.id}`, name: f.label, href: f.href, workspaceName: r.workspaceName, state: f.state, waitingOn: f.waitingOn, progress: f.progress, updatedAt: f.updatedAt, runs: [], doneToday });
  }
  rows.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());

  const myRunIds = new Set(myRuns.map((r) => r.id));
  const myOpened = openedEvents.filter((e) => myRunIds.has(e.runId));
  return {
    needsYou: needs,
    inFlight: rows,
    figures: {
      running: myRuns.filter((r) => ACTIVE.includes(r.status)).length,
      needsYou: needs.length,
      waitingOnReview: rows.filter((r) => r.state === "in_review").length,
      prsThisWeek: myOpened.filter((e) => e.at >= weekAgo).length,
    },
    today: {
      prsOpened: myOpened.filter((e) => e.at >= dayStart).length,
      runsFailed: myRuns.filter((r) => r.status === "failed" && (r.finishedAt ?? r.createdAt) >= dayStart).length,
    },
  };
}

export type FlightFilter = "all" | "running" | "in_review" | "done_today";

export const FLIGHT_FILTERS: { key: FlightFilter; label: string; match: (r: FlightRow) => boolean }[] = [
  { key: "all", label: "All", match: () => true },
  { key: "running", label: "Running", match: (r) => r.state === "running" || r.state === "queued" },
  { key: "in_review", label: "Waiting on review", match: (r) => r.state === "in_review" || r.state === "waiting" },
  { key: "done_today", label: "Done today", match: (r) => r.doneToday },
];

/**
 * What the live-update poller compares: one entry per row, keyed by row, valued by
 * what a person would notice changing. Times are left out so a ticking "4m ago" isn't an update.
 */
export function signature(work: MyWork): Record<string, string> {
  const out: Record<string, string> = {};
  for (const n of work.needsYou) out[`needs:${n.key}`] = n.reasonText;
  for (const r of work.inFlight) {
    out[r.key] = [r.state, r.progress ? `${r.progress.opened}/${r.progress.total}` : "", ...r.runs.map((c) => `${c.id}:${c.state}`)].join(",");
  }
  return out;
}

/** How many rows were added, removed or changed between two signatures. */
export function countChanges(before: Record<string, string>, after: Record<string, string>): number {
  let n = 0;
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) if (before[k] !== after[k]) n++;
  return n;
}
