import type { Blueprint, Step } from "./blueprint";
import type { StackItem } from "./ports";
import type { BlockingFinding } from "./review";

/**
 * Durable runs. A run records a checkpoint after every finished step. When the
 * worker running it dies, another worker re-queues the run and it skips the
 * steps whose work already lives outside the sandbox (pushed commits, opened
 * PRs, saved plans). Everything else is redone in a fresh sandbox.
 *
 * While an agent works, the engine also saves its unpushed changes every few
 * minutes (`Wip`), outside the sandbox. A resumed run puts them back right after
 * its checkout, so the agent continues from there instead of starting over.
 */

export interface Checkpoint {
  /** Ids of finished steps, in order. */
  completed: string[];
  /** Template variables at that point (step outputs), already redacted. */
  vars: Record<string, string>;
  pr?: { number: number; url: string };
  prs: { number: number; url: string }[];
  /**
   * A stack step in progress: each PR's state, saved as PRs open and finish. A resumed run keeps the
   * finished ones and starts at the first PR that isn't done.
   */
  stack?: StackItem[];
  /** The fix round this run started last. A resumed run goes on with it and never starts another for the same change. */
  fixRound?: FixRound;
}

/** The one attempt a run's agent gets at the blocking findings of Gustwork's review of a change the run opened (gustwork#16). */
export interface FixRound {
  /** The change's number. */
  pr: number;
  /** The commit the review was about: a branch that moved past it has the round's commits. */
  before: string;
  /** The commit the round pushed, or null when the agent changed nothing. Unset until then. */
  commit?: string | null;
  findings: BlockingFinding[];
}

/** Which agent work a `Wip` holds. */
export interface WipMark {
  /** The `agent`, `address` or `stack` step the agent was working in. */
  step: string;
  /** In a stack step: the plan's number of the PR the agent was working on. */
  item?: number;
  /** Saved after the agent finished: the step's work is all there. */
  final: boolean;
}

/**
 * The agent's unpushed work: every change to the working tree since `anchor`, a commit the remote
 * has (the checkout, or the last push). Cleared by every push, so a saved one is never older than it.
 */
export interface Wip extends WipMark {
  anchor: string;
  /** `git diff --binary <anchor> <working tree>`, base64. Empty when nothing changed. */
  patch: string;
  /** Set when an earlier run left this work, not this one before a restart: how that run ended, so the agent knows why it was never pushed. */
  why?: string;
}

/** How many days the work of a run that ended without being able to push it is kept, for the next run on its branch. */
export const KEEP_UNPUSHED_DAYS = 7;

/** What a person does to have an agent go on with work a run left: `item` is set for a stack's step, `plan` when the run implemented one. */
export function goOnWith(left: { item?: number | null; plan: boolean }, toDo: string): string {
  if (left.item !== undefined && left.item !== null) return ` Retry the step to ${toDo}.`;
  return left.plan ? ` Hand off the plan again to ${toDo}.` : "";
}

/** What a run that ended says about agent work it couldn't push. */
export const keptCopyNote = (left: { item?: number | null; plan: boolean }): string => `Gustwork keeps a copy of the agent's work for ${KEEP_UNPUSHED_DAYS} days.${goOnWith(left, "start from it")}`;

/**
 * Rebuild the sandbox: always redone, because a new attempt starts with an empty one.
 * `docs` copies pages into the sandbox for the agent, so it is redone too (a cheap search).
 */
const SETUP_KINDS = new Set<Step["kind"]>(["provision", "clone", "run", "docs"]);

/** Steps that push the work branch: they save the code changes of every step before them. */
const PUSHING_KINDS = new Set<Step["kind"]>(["push", "ci_loop", "stack", "address"]);

/**
 * Steps that open PRs cannot be run twice: when one is interrupted we cannot
 * tell whether the PR was opened, and the forge refuses a second one. A restack
 * interrupted halfway can't tell which branches it already moved. A `stack`
 * step is safe: its checkpoint names each PR it opened and finished, so a
 * resumed run reuses them and starts at the first PR that isn't done.
 */
const UNSAFE_TO_RETRY = new Set<Step["kind"]>(["open_pr", "restack"]);

/**
 * The steps a resumed run skips. Each finished step is skipped only when its
 * result is safe outside the sandbox:
 * - setup steps (`provision`, `clone`, `run`, `docs`) are always redone, to rebuild the sandbox;
 * - an agent step may have changed code, so it is skipped only when a later
 *   finished step pushed that code. Saved output doesn't count: it holds the
 *   agent's answer, not the working tree. A skipped step's output comes back
 *   from the checkpoint's vars;
 * - every other step (pushes, PRs, CI, reviews) saved its own result when it
 *   finished.
 */
export function stepsToSkip(bp: Blueprint, cp: Checkpoint | null | undefined, wip?: WipMark | null): Set<string> {
  if (!cp) return new Set();
  const done = new Set(cp.completed);
  const lastPush = lastPushAt(bp, cp);
  // Unpushed work that is put back after the checkout: it holds every agent step before the one it
  // was saved in, and that step too once the agent had finished it.
  const at = usableWip(bp, cp, wip) && wip!.item === undefined ? bp.steps.findIndex((s) => s.id === wip!.step) : -1;
  return new Set(
    bp.steps
      .filter((s, i) => {
        if (!done.has(s.id) || SETUP_KINDS.has(s.kind)) return false;
        if (s.kind === "agent") return i < lastPush || (at >= 0 && (i < at || (i === at && wip!.final)));
        return true;
      })
      .map((s) => s.id),
  );
}

/** The index of the last finished step that pushed, or -1. */
function lastPushAt(bp: Blueprint, cp: Checkpoint | null | undefined): number {
  const done = new Set(cp?.completed ?? []);
  let last = -1;
  bp.steps.forEach((s, i) => {
    if (done.has(s.id) && PUSHING_KINDS.has(s.kind)) last = i;
  });
  return last;
}

/**
 * Whether a run can put `wip` back: it names an agent or address step (or, with `item`, a stack step)
 * of this blueprint that a checkout comes before, and no finished push came after it.
 */
export function usableWip(bp: Blueprint, cp: Checkpoint | null | undefined, wip: WipMark | null | undefined): boolean {
  if (!wip) return false;
  const i = bp.steps.findIndex((s) => s.id === wip.step);
  const step = bp.steps[i];
  if (!step || !(wip.item === undefined ? ["agent", "address"] : ["stack"]).includes(step.kind)) return false;
  if (!bp.steps.slice(0, i).some((s) => s.kind === "clone")) return false;
  return i > lastPushAt(bp, cp);
}

export type Recovery = { action: "resume" } | { action: "fail"; reason: string };

/** How many times one run may be re-queued after its worker died, so a run that crashes workers can't loop forever. */
export const MAX_RESUMES = 2;

/** Decides what to do with a run whose worker stopped heartbeating. */
export function planRecovery(input: {
  blueprint: Blueprint | undefined;
  checkpoint: Pick<Checkpoint, "completed"> | null | undefined;
  /** How often this run was already re-queued after a crash (shutdown hand-offs don't count). */
  resumes: number;
  /** The worker shut down cleanly and handed the run back: a deploy, not a crash, so MAX_RESUMES doesn't apply. */
  handedOff?: boolean;
  /** Epoch ms when the run's time limit runs out. */
  deadline: number;
  now: number;
}): Recovery {
  const died = "The worker running this run stopped (it crashed or was restarted)";
  const bp = input.blueprint;
  if (!bp) return { action: "fail", reason: `${died}, and its blueprint no longer exists.` };
  if (input.now >= input.deadline) return { action: "fail", reason: `${died}, and the run is past its time limit.` };
  if (!input.handedOff && input.resumes >= MAX_RESUMES) return { action: "fail", reason: `${died} ${input.resumes + 1} times. Not retrying again.` };
  const done = new Set(input.checkpoint?.completed ?? []);
  const interrupted = bp.steps.find((s) => !done.has(s.id));
  if (!interrupted) return { action: "fail", reason: `${died} after its last step finished; check its pull request.` };
  if (UNSAFE_TO_RETRY.has(interrupted.kind)) {
    return { action: "fail", reason: `${died} during step "${interrupted.id}", which ${interrupted.kind === "restack" ? "rewrites stacked branches" : "opens pull requests"} and can't safely run twice. Check the repository for a half-finished ${interrupted.kind === "restack" ? "restack" : "pull request"}.` };
  }
  return { action: "resume" };
}

/** A blueprint's overall time limit in milliseconds. */
export const timeLimitMs = (bp: Blueprint) => bp.timeoutMinutes * 60_000;

/** "12 hours", "90 minutes". */
export function formatLimit(minutes: number): string {
  if (minutes % 60 === 0) return `${minutes / 60} hour${minutes === 60 ? "" : "s"}`;
  return `${minutes} minutes`;
}
