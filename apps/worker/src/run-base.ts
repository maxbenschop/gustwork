import { pushForkOf, type Forge } from "@gustwork/core";

type BaseForge = Pick<Forge, "pullRequestStatus" | "findPullRequest">;

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

/** A run that works on a branch of its own. A run on someone's pull request (a review, review feedback) follows that pull request instead. */
export const ownsBranch = (run: { branch: string | null; inputs: Record<string, unknown> }) => !!run.branch && typeof run.inputs.prNumber !== "number";

/**
 * The base a run started before bases were stored (gustwork#202) is already on, read from the code
 * host: what the stack's first pull request merges into, or the open pull request from the run's
 * branch. Undefined when it has no pull request yet. A failed read is thrown, not skipped: going
 * on with the workspace's base could move open pull requests onto a branch nobody approved.
 */
export async function recordedBase(forge: BaseForge, repo: string, run: { branch: string | null; inputs: Record<string, unknown> }, headRepo?: string): Promise<string | undefined> {
  if (!ownsBranch(run)) return undefined;
  const stack = Array.isArray(run.inputs.stack) ? (run.inputs.stack as { position: number; pr?: { number: number } }[]) : [];
  // The first pull request always merges into the stack's base: restacks only move the ones above a merge onto it.
  const first = stack.filter((i) => typeof i?.pr?.number === "number").sort((a, b) => a.position - b.position)[0];
  if (first) return str((await forge.pullRequestStatus({ repo, pr: first.pr!.number })).base);
  if (stack.length) return undefined;
  return str((await forge.findPullRequest({ repo, head: run.branch!, ...(headRepo ? { headRepo } : {}) }))?.base);
}

/**
 * The branch a run builds on and merges into. It is stored with the run when it is created, and
 * every run that continues it copies it, so a later change to the workspace's base branch only
 * reaches new work. `store` keeps what was worked out for the runs that continue this one.
 */
export async function runBase(
  forge: BaseForge,
  ws: { repo: string; baseBranch: string; pushFork?: string | null },
  run: { branch: string | null; inputs: Record<string, unknown> },
  store: (base: string) => Promise<void>,
): Promise<string> {
  const stored = str(run.inputs.base);
  if (stored) return stored;
  if (!ownsBranch(run)) return ws.baseBranch;
  const base = (await recordedBase(forge, ws.repo, run, pushForkOf(ws))) ?? ws.baseBranch;
  await store(base);
  return base;
}
