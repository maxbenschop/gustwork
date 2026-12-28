/**
 * Automatic reviews: which pull request events start a review run. Pure
 * decisions only; the forge package turns webhooks into `PullRequestEvent`s
 * and the web app queues the runs.
 */

import { accessTeams, usable, type TeamAccess } from "./access";
import { RUN_BRANCH_PREFIX } from "./branch-pattern";
import { checkBudgets, type BudgetWithSpend } from "./budgets";

export const AUTO_REVIEW_MODES = ["all", "agent", "none"] as const;
export type AutoReviewMode = (typeof AUTO_REVIEW_MODES)[number];

/** Per-workspace setting. Drafts and bot pull requests are skipped unless switched on. */
export interface AutoReviewSettings {
  /** all: every pull request; agent: only the ones Gustwork's agents opened; none: off. */
  mode: AutoReviewMode;
  drafts: boolean;
  bots: boolean;
}

/**
 * What a new workspace gets (gustwork#194): only agents' pull requests, so a small install's
 * run slots and model budget go to the agent work it was set up for. Matches the column default.
 */
export const DEFAULT_AUTO_REVIEW: AutoReviewSettings = { mode: "agent", drafts: false, bots: false };

/** A mode from a form field, or the default when it is missing or unknown. */
export const parseAutoReviewMode = (v: unknown): AutoReviewMode => (AUTO_REVIEW_MODES as readonly unknown[]).includes(v) ? (v as AutoReviewMode) : DEFAULT_AUTO_REVIEW.mode;

/** Prefixes always taken for agent branches, whatever the patterns in use say. */
export const AGENT_BRANCH_PREFIXES = [RUN_BRANCH_PREFIX] as const;

/** Something happened to a pull request that may call for a review. Forge-neutral. */
export interface PullRequestEvent {
  /** opened, reopened, ready_for_review (left draft), or synchronize (new commits pushed). */
  action: "opened" | "reopened" | "ready_for_review" | "synchronize";
  /** "owner/name" */
  repo: string;
  number: number;
  draft: boolean;
  /** The branch the pull request merges into. */
  baseRef: string;
  headRef: string;
  headSha: string;
  /** For synchronize: the head commit before the push. */
  before?: string;
  /** The head branch lives in another repository. */
  fromFork: boolean;
  /** That repository ("owner/name"), when the code host's event names it: how a workspace's own fork is told from anyone else's (gustwork#213). */
  headRepo?: string;
  authorIsBot: boolean;
}

/**
 * True for pull requests opened from an agent's work branch in the repository itself:
 * one under `prefixes` (the ones the workspace's patterns give), or one the caller
 * knows a run pushed (`knownBranch`, from the stored run branches).
 */
export function isAgentPullRequest(e: Pick<PullRequestEvent, "headRef" | "fromFork">, prefixes: readonly string[] = AGENT_BRANCH_PREFIXES, knownBranch = false): boolean {
  return !e.fromFork && (knownBranch || prefixes.some((p) => p !== "" && e.headRef.startsWith(p) && e.headRef.length > p.length));
}

export type AutoReviewDecision = { review: true } | { review: false; reason: string };

/** Whether `event` should start a review under `settings`, and if not, why. */
export function autoReviewDecision(settings: AutoReviewSettings, event: PullRequestEvent, agent = isAgentPullRequest(event)): AutoReviewDecision {
  const skip = (reason: string): AutoReviewDecision => ({ review: false, reason });
  if (settings.mode === "none") return skip("automatic reviews are off for this workspace");
  if (settings.mode === "agent" && !agent) return skip("only pull requests opened by agents are reviewed automatically");
  if (event.draft && !settings.drafts) return skip("draft pull requests are skipped until they are ready for review");
  // Gustwork's own pull requests are opened by its GitHub App, a bot: they are agent work, not "bots".
  if (event.authorIsBot && !agent && !settings.bots) return skip("pull requests opened by bots are skipped");
  return { review: true };
}

export type AutoReviewTarget = { providerId: string; model: string } | { skipped: string };

/**
 * The model an automatic review runs on. Nobody is signed in, so the workspace's
 * team decides, as it does for a run a person starts (access.ts, budgets.ts):
 * only providers that team may use, and nothing while a blocking budget is used up.
 * The workspace's chosen model ("<providerId>::<model>") wins while it is still
 * enabled and allowed; otherwise the first allowed model. A workspace without a
 * team may use only what every team allows.
 */
export function autoReviewTarget(input: {
  /** Enabled providers, oldest first. */
  providers: readonly { id: string; unitId: string | null; models: readonly string[] }[];
  teams: readonly TeamAccess[];
  budgets: readonly BudgetWithSpend[];
  workspace: { teamId: string | null };
  /** The teams of the person the run is started by, for a workspace without a team. Nobody: none. */
  memberOf?: readonly string[];
  /** The person the run is started by, whose own budget also applies (gustwork#224). Nobody: none. */
  userId?: string | null;
  /** How the refusal names `workspace.teamId` when it is not the workspace's own team (a guest team, gustwork#221). */
  teamLabel?: string;
  chosen: string | null;
  now: Date;
}): AutoReviewTarget {
  const { providers, workspace } = input;
  if (!providers.some((p) => p.models.length)) return { skipped: "no model is enabled (add one under Admin → Models)" };
  const allowed = usable(providers, input.teams, accessTeams(workspace, input.memberOf ?? []), "models").filter((p) => p.models.length);
  if (!allowed.length) return { skipped: `${input.teamLabel ?? "this workspace's team"} may not use any enabled model` };
  const unitId = input.teams.find((t) => t.id === workspace.teamId)?.unitId ?? null;
  const budget = checkBudgets(input.budgets, { teamId: workspace.teamId, providerId: null, unitId, userId: input.userId ?? null }, input.now);
  if (!budget.allowed) return { skipped: budget.reason };
  const [providerId, model] = (input.chosen ?? "").split("::");
  if (providerId && model && allowed.some((p) => p.id === providerId && p.models.includes(model))) return { providerId, model };
  return { providerId: allowed[0]!.id, model: allowed[0]!.models[0]! };
}
