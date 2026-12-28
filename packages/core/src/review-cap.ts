/**
 * "Open agent pull requests awaiting review" (gustwork#214). With agents, review becomes the limit:
 * a workspace (and optionally a team, across its workspaces) may cap how many agent pull requests
 * wait for review at once. A hand-off over the cap is saved and waits, and starts by itself once one
 * merges, closes or is approved. Like a blocking budget (docs/decisions.md #4) it stops new work at a
 * clean boundary and never touches work in progress. Pure functions: @gustwork/db counts and holds.
 *
 * What counts, per stack (a stack is one unit, however many pull requests it has):
 * - its pull requests that are open and not approved (in review, or changes requested), and
 * - hand-offs already started (queued and not waiting, running, taken over) that haven't opened one
 *   yet, so ten hand-offs pressed at once don't all slip under a cap of three.
 */

/** The largest cap the settings accept. */
export const MAX_REVIEW_CAP = 100;

/** Reads the setting from a form field: empty means off. Throws a message for the field otherwise. */
export function parseReviewCap(raw: string): number | null {
  const v = raw.trim();
  if (v === "") return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > MAX_REVIEW_CAP) throw new Error(`Enter a whole number from 1 to ${MAX_REVIEW_CAP}, or leave it empty for no cap.`);
  return n;
}

export const reviewCapLabel = (cap: number | null) => (cap === null ? "Off" : String(cap));

/** An agent pull request that waits for review, with the key of the stack it belongs to. */
export interface ReviewLoadPr {
  stack: string;
  url: string;
  repo: string;
  number: number;
  title: string;
}

/** A hand-off that is working and hasn't opened its pull request yet. */
export interface ReviewLoadRun {
  stack: string;
  runId: string;
}

export interface ReviewLoad {
  prs: readonly ReviewLoadPr[];
  running: readonly ReviewLoadRun[];
}

/** How much of the cap is used: open stacks, and hand-offs working on one that has no open pull request yet. */
export function reviewUnits(load: ReviewLoad): { open: number; starting: number; total: number } {
  const open = new Set(load.prs.map((p) => p.stack));
  const starting = new Set(load.running.map((r) => r.stack).filter((s) => !open.has(s)));
  return { open: open.size, starting: starting.size, total: open.size + starting.size };
}

export interface ReviewCapScope {
  kind: "workspace" | "team";
  cap: number;
  /** The team's name, for a team cap. */
  name?: string;
}

/** Why a hand-off waits: the sentence shown on the session, the run and in "My work". */
export function reviewCapReason(scope: ReviewCapScope, load: ReviewLoad): string {
  const u = reviewUnits(load);
  const where = scope.kind === "team" ? `across ${scope.name ? `the ${scope.name} team's` : "this team's"} workspaces` : "in this workspace";
  const prs = `${u.open} agent pull ${u.open === 1 ? "request is" : "requests are"} open`;
  const starting = u.starting ? ` and ${u.starting} ${u.starting === 1 ? "hand-off is" : "hand-offs are"} opening one` : "";
  return `Waiting for review capacity: ${prs}${starting} ${where} (the cap is ${scope.cap}).`;
}

/** What frees a slot, for under the reason. */
export const REVIEW_CAP_NEXT = "It starts by itself when one is merged, closed or approved.";

/** Whether `load` leaves no room under `cap` for one more hand-off. */
export const atReviewCap = (cap: number | null, load: ReviewLoad) => cap !== null && reviewUnits(load).total >= cap;

/** An agent pull request for the backlog over time: when it opened, and when it stopped waiting (merged or closed). */
export interface BacklogPr {
  workspaceId: string;
  createdAt: Date;
  /** Merged or closed; null while still open. */
  endedAt: Date | null;
}

/**
 * The review backlog per workspace at the end of each week (Insights): agent pull requests opened
 * by then and not merged or closed by then. Approval times aren't kept, so an approved pull request
 * still open counts until it merges. `weeks` are Mondays; each point is the following Monday 00:00 UTC,
 * or `now` for a week still under way. Workspaces with no backlog in any week are left out.
 */
export function reviewBacklogByWorkspace(prs: readonly BacklogPr[], weeks: readonly Date[], now: Date): { workspaceId: string; weeks: number[] }[] {
  const WEEK = 7 * 86_400_000;
  const ends = weeks.map((w) => new Date(Math.min(w.getTime() + WEEK, now.getTime())));
  const out = new Map<string, number[]>();
  for (const p of prs) {
    ends.forEach((end, i) => {
      if (p.createdAt >= end || (p.endedAt && p.endedAt < end)) return;
      const row = out.get(p.workspaceId) ?? out.set(p.workspaceId, ends.map(() => 0)).get(p.workspaceId)!;
      row[i]! += 1;
    });
  }
  return [...out.entries()].map(([workspaceId, w]) => ({ workspaceId, weeks: w }));
}
