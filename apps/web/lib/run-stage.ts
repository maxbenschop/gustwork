import type { StackState } from "@gustwork/core";

/**
 * The four stages every agent run passes, as the running status shows them: one stage tick
 * each (docs/design/brand/brand.html, "Run status"). A run's blueprint steps map onto them.
 */
export const RUN_STAGES = ["Plan", "Code", "CI", "Review"] as const;
export type RunStageName = (typeof RUN_STAGES)[number];
/** Index into RUN_STAGES. */
export type RunStage = 0 | 1 | 2 | 3;

const PLAN: RunStage = 0;
const CODE: RunStage = 1;
const CI: RunStage = 2;
const REVIEW: RunStage = 3;

/** A blueprint's `use` (packages/core/src/blueprint.ts). */
export type BlueprintUse = "research" | "plan" | "implement" | "review";

/** `use` of the built-in blueprints (blueprints/*.yaml), by id. */
const BUILT_IN_USE: Record<string, BlueprintUse> = {
  research: "research",
  plan: "plan",
  "map-tests": "research",
  "implement-plan": "implement",
  "implement-stack": "implement",
  "restack-stack": "implement",
  "readiness-fix": "implement",
  "fix-flaky-test": "implement",
  "review-pr": "review",
};

/**
 * What the run is for. Repo blueprints (`repo:<name>`) count as implementing unless their
 * `use` is known: that is what teams write them for.
 */
export function blueprintUse(blueprint: string, use?: BlueprintUse | null): BlueprintUse {
  return use ?? BUILT_IN_USE[blueprint] ?? "implement";
}

/** The stage a run is in before its own work starts (sandbox, checkout, docs): the stage its purpose is about. */
function entryStage(use: BlueprintUse): RunStage {
  return use === "review" ? REVIEW : use === "implement" ? CODE : PLAN;
}

/** Inside a `stack` step, each PR goes through its own code, CI and review; the PR being worked on decides. */
const STACK_STAGE: Record<StackState, RunStage> = {
  waiting: CODE,
  implementing: CODE,
  restacking: CODE,
  needs_you: CODE,
  skipped: CODE,
  failed: CODE,
  ci_running: CI,
  ci_failed: CI,
  in_review: REVIEW,
  changes_requested: REVIEW,
  approved: REVIEW,
  merged: REVIEW,
};

export interface RunPosition {
  /** The run's blueprint id, e.g. "implement-plan" or "repo:upgrade-dependency". */
  blueprint: string;
  /** The blueprint's `use`, when known (repo blueprints). */
  use?: BlueprintUse | null;
  /** `kind` of the step the run last started (the latest `step.started` event), if any. */
  stepKind?: string | null;
  /** State of the stack PR the run last reported (the latest `stack.item` event), when that came after the step started. */
  stackState?: StackState | null;
}

/**
 * Which of the four stages a running run is in. Pure: callers read the step from the run's
 * latest `step.started` or `stack.item` event (lib/run-progress.ts).
 *
 * - Plan: planning and research work, and the setup before it.
 * - Code: the agent changing code, local checks, pushing, restacking.
 * - CI: opening the pull request and waiting for (and fixing) CI.
 * - Review: the reviewers, and review blueprints.
 */
export function runStage({ blueprint, use, stepKind, stackState }: RunPosition): RunStage {
  const purpose = blueprintUse(blueprint, use);
  if (stackState) return STACK_STAGE[stackState] ?? CODE;
  switch (stepKind) {
    case "agent":
      return entryStage(purpose);
    case "checks":
    case "push":
    case "restack":
    case "stack":
      return CODE;
    case "open_pr":
    case "ci_loop":
      return CI;
    case "review":
      return REVIEW;
    default:
      // provision, clone, docs, run, test_map, or nothing started yet.
      return entryStage(purpose);
  }
}

/** "Running, step 3 of 4: CI": what screen readers hear for the stage ticks. `doing` says more than the stage's name. */
export const stageAccessibleName = (stage: RunStage, doing?: string) => `Running, step ${stage + 1} of ${RUN_STAGES.length}: ${doing ?? RUN_STAGES[stage]}`;
