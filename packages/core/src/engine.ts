import { withRequiredReviewers } from "./org-policy";
import { z } from "zod";
import type { Blueprint, Step } from "./blueprint";
import { CONFIG_FILE, DEFAULT_CHECK_TIMEOUT_SECONDS, LEGACY_LINT_SCRIPT, parseChecksConfig, scopeChecks, type CheckCommand, type ChecksConfig } from "./checks";
import { PullRequestExists, RepoUnreachable } from "./ports";
import { WHOLE_OUTPUT_BYTES } from "./output";
import { CI_CONFIG_PATHSPECS, DEFAULT_CI_SETTINGS, describeIgnored, ignoresCheck, isHostCiConfig, NO_CI_GRACE_MINUTES, OTHER_CI_GRACE_MINUTES, REQUIRED_CHECK_GRACE_MINUTES, type CiSettings, type IgnoredCheck } from "./ci";
import type { ChatModel, CiOutcome, CiStatus, IssueRef, Clock, DocsSearch, ExecResult, Forge, Handback, Harness, Mergeable, ModelAccess, Origin, ReviewThread, RunEvent, Sandbox, SandboxProvider, StackItem, StackState, TakeoverControl, TestMapStore, ToolGateway, UncheckedOutcome } from "./ports";
import type { Checkpoint, FixRound, Wip } from "./recovery";
import { formatLimit, goOnWith, keptCopyNote, stepsToSkip, usableWip } from "./recovery";
import { baseBranchNote } from "./base-branch";
import { changeNote, forkStackProblem, type RelatedChange } from "./change";
import { cleanText } from "./clean-text";
import { redactDeep } from "./redact";
import { CARRIED_STACK_STATES, forcePushBlocked, forcePushRefusal, planRestack, rewritesReviewedWarning, stackLogLine, type RestackMode } from "./stack";
import { changeRef, changeRefIsMerge, changeRefNumber, codeHostTerms, workflowPushBlocked, workflowRefusal, WORKFLOWS_DIR, type CodeHostTerms } from "./code-host";
import { DOC_SOURCE_LABELS, docFileName } from "./docs";
import { defaultReply, FEEDBACK_LIMITS, parseReplies, parseSummary, pendingThreads, plainReply, renderThreads, REPLIES_FILE } from "./feedback";
import { ipAllowListRefusal } from "./ip-allow-list";
import { collectRules, renderRules, RULE_PATHSPECS } from "./rules";
import {
  blockingFindings,
  findingsToFollowUp,
  findingThread,
  fixedReply,
  foldComments,
  FOLLOW_UP_LIMITS,
  FOLLOW_UP_SYSTEM,
  followUpUser,
  incompleteAnswer,
  parseFollowUp,
  parseReviewerOutput,
  planReview,
  renderBlockingFindings,
  renderReviewMessage,
  REVIEW_FORMAT,
  reviewLimits,
  roundToFollowUp,
  threadsToResolve,
  type BlockingFinding,
  type FollowUpItem,
  type ReviewConfig,
  type ReviewerResult,
} from "./review";
import { CODEOWNERS_PATHS, ownersOf, parseCodeowners, type OwnerShare } from "./review-inbox";
import { issueLink, matchesPattern, MAX_REQUESTED_REVIEWERS, MAX_TEMPLATE_CHARS, oneLineTitle, parsePrText, PR_TEXT_SYSTEM, reviewerNames, templatePaths, unmet, withIssueLink, workTitle, type PrConventions, type PrText } from "./pr-conventions";
import { describeFindings, redactSecrets, scanDiff } from "./secrets";
import { cloneScript, REPO_DIR, sh, WARM_MARKER } from "./snapshot";
import { finishCheckout } from "./submodules";
import { outsidePaths, safeWorkspacePaths, workspacePathsSection, type CloneOptions } from "./checkout";
import { addSignature, identityRefusal, settleCommit, type CommitSettings, type CommitSigner } from "./commit-identity";
import { render, type PromptLoader } from "./template";
import { describeApprovals, type ToolCall, type ToolSelection } from "./tools";
import { fence, fenceVars, UNTRUSTED_NOTICE, withNotice } from "./untrusted";
import { clipDiff, REVIEW_USER } from "./evals";
import { describeTestFindings, isTestPath, scanTestWeakening } from "./test-guard";
import { chooseTests, detectRunner, listCommand, MAX_REPORTED_TESTS, NO_AFFECTED_TESTS, parseListing, parseTestMap, TEST_MAP_FILE, testCommand, type NativeRunner, type Selection, type TestsConfig } from "./test-select";

/** Agents write scratch files here (plan, notes, questions). Never committed, except COMMITTED_GUSTWORK_FILES. */
export const SCRATCH_DIR = ".gustwork";
/** The clone's second remote when the workspace pushes to a fork (gustwork#213): the run's branches live there. */
export const FORK_REMOTE = "fork";
export const QUESTION_FILE = `${SCRATCH_DIR}/question.md`;
/** The `docs` step copies matching pages of connected docs sources here. */
export const DOCS_DIR = `${SCRATCH_DIR}/docs`;
/** Per page and per run, so a few huge pages can't crowd out the code. */
/** CI polls in a row the code host may fail to answer before the run stops and asks for a person (#175). */
export const MAX_CI_POLL_FAILURES = 5;
/**
 * While CI is pending, the code host is asked whether the change still merges into its base on the
 * first poll and then on every this-many-th. A change that conflicts gets no `pull_request` CI at
 * all on GitHub, so without the question the run would wait out the whole CI timeout (#177).
 */
export const MERGEABLE_EVERY_POLLS = 3;
/** How many left-out checks a `ci.result` event and a stack step carry; the step log names more. */
const MAX_IGNORED_REPORTED = 20;
/** Most conflicting files named when a conflict with the base stops the run. */
const MAX_CONFLICT_FILES = 30;
const MAX_DOC_PAGE_CHARS = 40_000;
const MAX_DOCS_CHARS = 150_000;
/** After a take-over is requested the agent may finish what it is doing for this long, then it is stopped. */
export const TAKEOVER_GRACE_MS = 60_000;
/** Repo config under SCRATCH_DIR that belongs in the repo: local checks (and test selection) config, and the legacy check script. */
export const COMMITTED_GUSTWORK_FILES = [`${SCRATCH_DIR}/config.yml`, `${SCRATCH_DIR}/lint.sh`];
/**
 * Takes every checked-out submodule's entry out of what is staged (gustwork#208). A run never changes which
 * commit a submodule is pinned to: it cannot push to a submodule's repository, and a checkout that fell behind
 * (the base moved the pin and was merged in) would otherwise be staged by `git add -A` as a change back.
 */
export const KEEP_SUBMODULE_PINS = `{ [ ! -f .gitmodules ] || git submodule foreach --quiet 'git -C "$toplevel" reset -q -- "$sm_path"'; }`;
/**
 * Stages every change except agent scratch files. The committed config files
 * are added one by one, and only when they exist or are tracked (so a deletion
 * is staged too), because `git add` fails on a pathspec that matches nothing.
 * Scratch is staged and then unstaged rather than excluded by pathspec: git
 * rejects `:(exclude).gustwork` when a repo gitignores `.gustwork/`, and `-f`
 * commits the config files in such repos.
 */
export const STAGE_CHANGES_CMD = stageChangesCmd(false);
/**
 * `sparse`: the clone checks out only the workspace's directories (gustwork#206). Without
 * `--sparse`, `git add` refuses a file outside them and fails; with it, what the agent did
 * elsewhere is committed too, and the engine says so in the run log.
 */
export function stageChangesCmd(sparse: boolean): string {
  const add = sparse ? "git add --sparse" : "git add";
  return (
    `${add} -A -- . && git reset -q -- ${SCRATCH_DIR} && ` +
    `for f in ${COMMITTED_GUSTWORK_FILES.join(" ")}; do ` +
    `if [ -e "$f" ] || git ls-files --error-unmatch -- "$f" >/dev/null 2>&1; then ${add} -f -A -- "$f" || exit 1; fi; ` +
    `done && ${KEEP_SUBMODULE_PINS}`
  );
}

export interface RunInputs {
  repo: string; // "owner/name"
  base: string; // base branch
  /** The workspace's base branch, for a run on a branch of its own: its pull request says so when `base` is another one (gustwork#207). */
  workspaceBase?: string;
  branch?: string; // work branch, required for push/open_pr
  question?: string;
  plan?: string;
  /** The title `plan` is stored under. Unset for a run without a stored plan, or queued before titles were passed on: `workTitle` derives one. */
  title?: string;
  /** Where `plan` came from, in a sentence's ending for a pull request body ("an approved plan"). */
  planSource?: string;
  instructions?: string;
  history?: string;
  /** Review an existing PR instead of one opened by this run. */
  prNumber?: number;
  /**
   * The stack as the last run on this branch left it. A continued stack keeps the steps that are
   * done and reuses existing PRs; a restack moves the open PRs above a merged one.
   */
  stack?: StackItem[];
  /** Tool calls a person approved after an earlier run paused on them (`toolCallKey`s). */
  approvedToolCalls?: string[];
  /** The repository's review settings (workspace settings in the web app). */
  review?: ReviewConfig;
  /** Organization policy: reviewers every review runs, whatever the blueprint or workspace asks for. */
  requiredReviewers?: string[];
  /**
   * Review only the commits after this one (a full commit SHA): the head the
   * last review saw. Ignored when it is no longer an ancestor of the head, or
   * when the base branch was merged in since.
   */
  since?: string;
  /** The commit a review was queued for (a full SHA). The review checks it out when the pull request has moved on. */
  headSha?: string;
  /** The issue the session started from: its pull requests name it, so merging them closes it (pr-conventions.ts). */
  issue?: IssueRef;
  /**
   * Who the run's commits come from, and their `Co-authored-by` and `Signed-off-by` trailers
   * (commit-identity.ts). Unset: commits come from `gustwork[bot]` as before, with no trailers.
   */
  commit?: CommitSettings;
  /** The workspace's CI settings (ci.ts): whether to wait for CI, and the run's cap on CI fix pushes. Unset: wait, no cap. */
  ci?: CiSettings;
  /**
   * The workspace's "Mark ready when CI passes and Gustwork's review has no blocking findings"
   * (gustwork#204). Unset: every change stays a draft until a person marks it ready.
   */
  readyWhenGreen?: boolean;
  /**
   * The workspace's "Fix blocking findings once before asking for review" (gustwork#16): blocking
   * findings of Gustwork's review of a change this run opened go back to its agent, once. Unset: they
   * are left for a person.
   */
  fixFindings?: boolean;
  /**
   * How a restack moves the open pull requests above a merged one (gustwork#205): `rebase` and
   * force-push, or `merge` the new base in and push a fast-forward. Unset: `rebase`.
   */
  restackMode?: RestackMode;
  /**
   * How the workspace clones (gustwork#206): blobless unless `partial` is false, and with `paths`
   * only those directories checked out. Unset: a blobless clone of the whole repository.
   */
  clone?: CloneOptions;
  /**
   * The plan steps this run implements, by number, when the plan is one change across several
   * repositories and the others are implemented by other runs (gustwork#213, change.ts). Unset: all of them.
   */
  steps?: number[];
  /**
   * False on every leg of such a change but the last: its last pull request is not the one that
   * finishes the work, so it says "Part of" the session's issue and leaves it open. Unset: the
   * run's last pull request closes the issue.
   */
  closesIssue?: boolean;
  /** The repositories that change spans, this one included, in the plan's order. */
  changeRepos?: string[];
  /** The pull requests the change's earlier runs opened in the other repositories: this run's pull requests link them. */
  related?: RelatedChange[];
  /** What the agent is told about the rest of the change (`changeBrief`): `{{change}}` in a prompt. */
  change?: string;
  /** What a planner is told about the repositories linked to the workspace (`linkedReposBrief`): `{{linked_repos}}` in a prompt. */
  linked_repos?: string;
  /**
   * The fork the run's branches are pushed to, when the workspace pushes to a fork (gustwork#213):
   * the clone and the base come from `repo`, the branches go to this one, and pull requests are
   * opened in `repo` from it. Unset: branches are pushed to `repo`.
   */
  headRepo?: string;
}

export interface EngineDeps {
  sandboxes: SandboxProvider;
  harness: Harness;
  forge: Forge;
  /**
   * Where the sandbox clones from and pushes to. It must not carry a git host
   * credential: the worker points it at its git gateway, which adds one.
   */
  origin: (repo: string) => Origin | Promise<Origin>;
  chat: ChatModel;
  prompts: PromptLoader;
  clock: Clock;
  /**
   * Asked before every step and when a step fails. A returned reason stops the
   * run as failed with that message, for example once the model gateway has
   * refused further calls because the run spent its budget.
   */
  halt?: () => string | undefined;
  /**
   * Asked when an agent gives up: why its latest model call failed and what to do about it, for the
   * first line of the run's error, or undefined when the model answered. `said` is what the agent
   * printed. Agents often leave the reason out (gustwork#406).
   */
  modelFailure?: (said: string) => string | undefined;
  /**
   * The keys behind the run's virtual one. The run never gets them, but a provider can echo one in an
   * error, so they are cut from what a failed agent said. From nothing else: the "key" of a local
   * server is often an ordinary word.
   */
  providerKeys?: readonly string[];
  /**
   * Asked before each stack step after the first one this run implements.
   * Returns why the stack must pause (a blocking budget was reached), or null.
   * The step in progress always finishes first (docs/decisions.md #4); the
   * paused step is "needs you", and Retry step continues once there is budget.
   */
  budgetGate?: () => Promise<string | null>;
  /** The workspace's connected docs. Unset when it has none. */
  docs?: DocsSearch;
  /**
   * Called when the run moves to another part of its work: a step ("implement"),
   * a PR of a stack ("implement · PR 2"), or a part of a step ("implement · CI round 1",
   * "review · security"). The worker tags model calls with it, so cost shows per part.
   */
  onPhase?: (phase: string) => void;
  /** Required by blueprints whose steps list `tools`. */
  tools?: ToolGateway;
  /** Lets a person take the sandbox over mid-run. Without it, runs cannot be paused. */
  takeovers?: TakeoverControl;
  /** Coverage maps for test selection. Without it, selection uses the test runner or paths, and `test_map` steps fail. */
  testMaps?: TestMapStore;
  /**
   * Signs the run's commits before they are pushed. Runs in the worker: the key never enters the
   * sandbox, only the signed commit object does. Unset: commits are pushed unsigned.
   */
  signCommit?: CommitSigner;
}

/** How the worker steers one run of a blueprint. */
export interface RunControl {
  /**
   * Stops the run: the sandbox is destroyed at once (which kills the agent),
   * nothing else is emitted, and the result is "cancelled" with the abort
   * reason's message as its error.
   */
  signal?: AbortSignal;
  /** The checkpoint of an earlier attempt: its durable steps are skipped. */
  resume?: Checkpoint;
  /** Called after every finished step (and as a stack's PRs open and finish), so a later attempt can resume. */
  onCheckpoint?: (c: Checkpoint) => void | Promise<void>;
  /** The unpushed agent work an earlier attempt saved: put back after the checkout. */
  wip?: Wip;
  /**
   * Keeps the agent's unpushed work outside the sandbox: called every few minutes while an agent
   * works and when it finishes, and with null once a push has the work. Without it nothing is saved.
   */
  saveWip?: (w: Wip | null) => Promise<void>;
  /** Asked when the run is stopped: true saves the agent's work before the sandbox goes (a shutdown, not a cancel). */
  keepWorkOnStop?: () => boolean;
}

/** How often an agent's unpushed work is saved while it works. */
export const WIP_EVERY_MS = 5 * 60_000;
/** Above this (base64) the work is not saved: a resumed run starts the step over. */
export const MAX_WIP_CHARS = 24 * 1024 * 1024;
/** For messages: how much of a command's output the engine reads. */
const WHOLE_OUTPUT_MB = WHOLE_OUTPUT_BYTES / 1024 ** 2;
/** What the run page says when a resumed run got its work back. */
export const RESUMED_WITH_WORK = "Resumed with work from before the restart";
/** Logged when a resumed stack finds a PR's work already pushed, and goes on from CI instead of running the agent again. */
export const RESUMED_PUSHED = "Resumed after the restart with this step's work already pushed";

export interface RunResult {
  status: "succeeded" | "failed" | "needs_human" | "cancelled";
  error?: string;
  /** Set when the run ended with agent work it couldn't push: the copy `RunControl.saveWip` was last given is all there is of it. */
  unpushed?: boolean;
  /** Set when the agent paused to ask a question. */
  question?: string;
  vars: Record<string, string>;
  pr?: { number: number; url: string };
  prs: { number: number; url: string }[];
}

class NeedsHuman extends Error {}
/** The code host refused the push, or didn't answer it. */
class PushFailed extends Error {}
class NeedsInput extends NeedsHuman {
  constructor(
    readonly question: string,
    readonly toolCalls?: ToolCall[],
  ) {
    super(toolCalls ? question : `The agent has a question:\n${question}`);
  }
}

export interface StackedPr {
  number: number;
  title: string;
  body: string;
}

/**
 * Finds the PR stack in a plan: headings like "### PR 2 — Thread the method through quoting".
 * A plan without one is treated as a single PR.
 */
export function parsePrStack(plan: string): StackedPr[] {
  const lines = plan.split("\n");
  const heading = /^#{2,4}\s*PR\s*(\d+)\s*[—–:-]\s*(.+?)\s*$/i;
  const out: StackedPr[] = [];
  let cur: StackedPr | undefined;
  for (const line of lines) {
    const m = heading.exec(line);
    if (m) {
      if (cur) out.push(cur);
      cur = { number: Number(m[1]), title: m[2]!, body: "" };
    } else if (cur) {
      if (/^#{1,2}\s/.test(line)) {
        out.push(cur);
        cur = undefined;
      } else cur.body += `${line}\n`;
    }
  }
  if (cur) out.push(cur);
  return out.map((p) => ({ ...p, body: p.body.trim() }));
}

/**
 * Steps a newer plan version adds to a stack that is already under way: the PRs
 * in its stack whose numbers the stack doesn't have. Changes to steps the stack
 * already has are left alone; their PRs exist and may be in review.
 */
export function addedSteps(stack: { number: number }[], plan: string): StackedPr[] {
  const have = new Set(stack.map((s) => s.number));
  return parsePrStack(plan).filter((p) => !have.has(p.number));
}

/**
 * Executes a blueprint step by step. Every step reports events through
 * `emit`, so the UI can show live progress. The sandbox is always destroyed
 * (the worker's provider may keep it a little longer for people to attach).
 */
export async function runBlueprint(
  bp: Blueprint,
  inputs: RunInputs,
  model: ModelAccess,
  deps: EngineDeps,
  rawEmit: (e: RunEvent) => void | Promise<void>,
  control: RunControl = {},
): Promise<RunResult> {
  const { signal, resume } = control;
  /** Values that must never leave the run: the model key, and the forge token once we know it. */
  const secrets: string[] = [model.apiKey];
  const redact = (s: string) => redactSecrets(cleanText(s), secrets);
  /** The code host's own words, for everything people read: log lines, stack notes and what is posted on the host ("merge request", "MR" on GitLab). */
  const words = codeHostTerms(deps.forge.kind);
  // Everything the UI, the database and the forge see goes through redaction first.
  // Once the run is stopped, steps still unwinding in the background must stay quiet.
  const emit = async (e: RunEvent) => {
    if (!signal?.aborted) await rawEmit(redactDeep(e, redact));
  };
  // Redacted before it is cut to length: half a secret would no longer be recognized.
  const title = workTitle({ title: redact(inputs.title ?? ""), plan: redact(inputs.plan ?? ""), instructions: redact(inputs.instructions ?? "") });
  const vars: Record<string, string> = {
    ...Object.fromEntries(Object.entries(inputs).filter((e): e is [string, string] => typeof e[1] === "string")),
    title, // after the inputs, whose own `title` is neither redacted nor one line
    ...resume?.vars,
  };
  // A review fetches the change's head as `{{branch}}`. A host without a ref for it over git
  // (Bitbucket Cloud) names the branch to fetch instead.
  const changeNumber = inputs.branch ? changeRefNumber(inputs.branch) : undefined;
  if (changeNumber !== undefined && deps.forge.changeHead && !resume?.vars?.branch) {
    vars.branch = await deps.forge.changeHead({ repo: inputs.repo, pr: changeNumber });
  }
  /** The ref to fetch a change's head from: the host's own (`changeRef`), or its branch where the host has none. */
  const headRefOf = async (pr: number) => (deps.forge.changeHead ? deps.forge.changeHead({ repo: inputs.repo, pr }).catch(() => changeRef(deps.forge.kind, pr)) : changeRef(deps.forge.kind, pr));
  let sandbox: Sandbox | undefined;
  const prs: { number: number; url: string }[] = [...(resume?.prs ?? [])];
  let pr: RunResult["pr"] = resume?.pr ?? (inputs.prNumber ? { number: inputs.prNumber, url: "" } : undefined);
  /** True once this run opened `pr` itself (or an earlier attempt of it did, before a resume). */
  let ownPr = Boolean(resume?.pr) && !inputs.prNumber;

  /** The commit checked out, or undefined when git can't say (only the agent's saved work needs it). */
  const headCommit = async (step: string) => {
    const r = await exec(step, "git rev-parse HEAD", true);
    return r.exitCode === 0 && COMMIT_ID.test(r.stdout.trim()) ? r.stdout.trim() : undefined;
  };
  /** The agent work being done now, for saving it (`control.saveWip`): set while an agent of an `agent` or `stack` step works. */
  let wipKey: { step: string; item?: number } | undefined;
  /** The commit the remote has that the working tree's unpushed changes are on: the checkout, then each push. */
  let anchor: string | undefined;
  /** Work an agent did, or started on, that no push has sent yet, and the branch it belongs on: what `keepWork` saves when the run fails. */
  let unpushed: { step: string; branch: string } | undefined;
  /** The branch the work was pushed to, until this run has a pull request for it. */
  let withoutChange: string | undefined;
  /** The agent whose step a later run starts again to go on with that work: the last `agent` or `address` step reached, or the pull request a stack is at. */
  let mark: { step: string; item?: number } | undefined;

  /** Throws once the run is stopped, so a step unwinding in the background does nothing more. */
  const live = () => {
    if (signal?.aborted) throw stopReason(signal);
  };
  // Stopping destroys the sandbox right away: that kills the agent and every
  // command in it, and makes the step that was running fail fast.
  let onAbort: (() => void) | undefined;
  /** The save of the agent's work on a shutdown, which the sandbox waits for. */
  let savingOnStop: Promise<void> | undefined;
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => {
      const keep = wipKey && control.saveWip && control.keepWorkOnStop?.();
      savingOnStop = (keep ? saveWip(false).catch(() => {}) : Promise.resolve()).then(() => sandbox?.destroy().catch(() => {}));
      reject(stopReason(signal!));
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
  stopped.catch(() => {});

  /** Waits, but wakes up (by throwing) as soon as the run is stopped. */
  const sleep = (ms: number) => Promise.race([deps.clock.sleep(ms), stopped]);
  const need = (): Sandbox => {
    live();
    if (!sandbox) throw new Error("no sandbox: add a `provision` step first");
    return sandbox;
  };
  const exec = async (step: string, cmd: string, allowFail = false, allowTruncated = false) => {
    const r = await need().exec(cmd, { cwd: REPO_DIR, signal, maxOutput: WHOLE_OUTPUT_BYTES });
    if (r.exitCode !== 0 && !allowFail) {
      throw new Error(`[${step}] command failed (${r.exitCode}): ${cmd}\n${tail(r.stderr || r.stdout)}`);
    }
    // What is read here has to be whole: part of a list or a diff would pass for all of it.
    if (r.truncated && !allowTruncated) throw new Error(`[${step}] command printed more than ${WHOLE_OUTPUT_MB} MB: ${cmd}`);
    return r;
  };

  /**
   * The git remote the run's own branches live on: `fork` when the workspace pushes to a fork
   * (added by the clone step), else `origin`. The base branch always comes from `origin`.
   */
  const headRemote = inputs.headRepo ? FORK_REMOTE : "origin";
  /** The repository the run's branches are in, for the forge: the fork, or the repository itself. */
  const headRepo = inputs.headRepo ?? inputs.repo;
  /** `headRepo` for the forge calls that take one: left out when the branches are in the repository itself. */
  const fromFork = inputs.headRepo ? { headRepo: inputs.headRepo } : {};

  /**
   * Fetches the branch a change merges into as `origin/<base>`, whatever remote it is on. With a
   * fork, a stack step's base is the step below it, which only the fork has; any other base is the
   * repository's own, so origin is asked first.
   */
  const fetchBaseCmd = (base: string, depth = "") => {
    const from = (remote: string) => `git fetch -q ${depth}${remote} ${sh(`+refs/heads/${base}:refs/remotes/origin/${base}`)}`;
    return inputs.headRepo && base !== inputs.base ? `{ ${from("origin")} 2>/dev/null || ${from(headRemote)}; }` : from("origin");
  };

  /**
   * What a stack step's branch sits on, when that is another step's branch and not the base. The
   * remote has those commits already, but a continued run fetched them into a local branch only, so
   * every push of the step's branch (its own, work in progress before a question, a CI fix) has to
   * be told to leave them out. Set by the stack loop before the step's agent starts.
   */
  const stackedOn = new Map<string, string>();

  /** The workspace's directories, when it covers only part of the repository (gustwork#206). */
  const workspacePaths = safeWorkspacePaths(inputs.clone?.paths);
  /** Files outside them the run log has named already. */
  const reportedOutside = new Set<string>();

  /**
   * Stages every change but agent scratch files. In a workspace with directories it then names,
   * once per file, what the branch changes outside them: the change is kept (the task may need
   * it), and the people reading the run or the pull request know to look.
   */
  const stage = async (step: string) => {
    await exec(step, stageChangesCmd(workspacePaths.length > 0));
    if (!workspacePaths.length) return;
    const base = sh(`origin/${inputs.base}`);
    const r = await exec(step, `git diff --cached --name-only "$(git merge-base ${base} HEAD 2>/dev/null || echo HEAD)" --`, true);
    if (r.exitCode !== 0) return;
    const files = r.stdout.split("\n").map((f) => f.trim()).filter((f) => f && !f.startsWith(`${SCRATCH_DIR}/`));
    const outside = outsidePaths(files, workspacePaths).filter((f) => !reportedOutside.has(f));
    if (!outside.length) return;
    for (const f of outside) reportedOutside.add(f);
    const shown = outside.slice(0, 20);
    await emit({
      type: "log",
      step,
      message:
        `Changed outside this workspace's directories (${workspacePaths.join(", ")}): ${shown.join(", ")}${outside.length > shown.length ? ` and ${outside.length - shown.length} more` : ""}. ` +
        `The ${outside.length === 1 ? "change is" : "changes are"} in the branch; check that ${outside.length === 1 ? "it belongs" : "they belong"} there.`,
    });
  };

  /** Whether there is nothing to push: no staged change, and no commit since `since`. */
  const nothingToPush = async (step: string, since: string) => {
    const staged = await exec(step, "git diff --cached --quiet", true);
    const ahead = await exec(step, `git rev-list --count ${sh(since)}..HEAD`, true);
    return staged.exitCode === 0 && ahead.exitCode === 0 && ahead.stdout.trim() === "0";
  };

  /**
   * Puts HEAD on the run's branch when the agent left it elsewhere: only what HEAD holds is checked
   * before a push, and only the branch is pushed. Commits the agent made on a branch of its own come
   * along when they sit on top of the run's.
   */
  const ontoBranch = async (step: string, branch: string) => {
    const ref = sh(`refs/heads/${branch}`);
    const r = await exec(
      step,
      `[ "$(git symbolic-ref -q HEAD)" = ${ref} ] || ! git rev-parse -q --verify ${ref} >/dev/null || ` +
        `if git merge-base --is-ancestor ${ref} HEAD; then git checkout -q -B ${sh(branch)}; ` +
        `elif [ -z "$(git rev-list -n 1 HEAD --not --remotes ${ref})" ]; then git checkout -q ${sh(branch)}; ` +
        `else echo "The agent left its commits on $(git symbolic-ref -q --short HEAD || echo "no branch"), and they don't sit on top of the branch" ${sh(branch)} >&2; exit 1; fi`,
      true,
    );
    if (r.exitCode !== 0) throw new Error(`[${step}] nothing was pushed to ${branch}: ${tail(r.stderr || r.stdout, 800).trim()}`);
  };

  const commitAndPush = async (step: string, message: string, branch = inputs.branch) => {
    if (!branch) throw new Error(`[${step}] no work branch set`);
    const below = [stackedOn.get(branch)].filter((b): b is string => !!b);
    // .gustwork/ holds agent scratch files (plan, notes, questions); keep them out of commits.
    await stage(step);
    const staged = await exec(step, "git diff --cached --quiet", true);
    if (staged.exitCode !== 0) await exec(step, `git commit -q -m ${sh(redact(message))}`);
    await ontoBranch(step, branch);
    // Someone may push between the look at the remote and the push: look again, a few times at most.
    for (let attempt = 1; ; attempt++) {
      const remoteTip = await takeInRemoteCommits(step, branch);
      // Every commit the push would send, including any the agent made itself. Commits the remote
      // branch already has stay as they are: a continued run fetched them into a local branch, not a
      // remote-tracking ref, so `--remotes` alone would count (and rewrite) them too.
      const onRemote = remoteTip ? [remoteTip, ...below] : below;
      await settleOutgoing(step, onRemote);
      await scanOutgoing(step);
      await stopForWorkflows(step, branch, onRemote);
      const pushed = await exec(step, `git push -q -u ${headRemote} ${sh(branch)}`, true);
      if (pushed.exitCode === 0) {
        // The remote has the work now: nothing to keep across a restart until the agent changes more.
        anchor = await headCommit(step);
        unpushed = undefined;
        hasCopy = false;
        await control.saveWip?.(null).catch(() => {});
        return;
      }
      refusedForPerson(pushed, branch);
      if (attempt >= 3) throw new PushFailed(`[${step}] command failed (${pushed.exitCode}): git push -q -u ${headRemote} ${sh(branch)}\n${tail(pushed.stderr || pushed.stdout)}`);
    }
  };

  /**
   * Pushes work that isn't finished to its branch: before a question or a tool approval, and when the
   * run fails. A run that goes on from there may find the step below in a stack merged or restacked,
   * so the commit names the one it was made on (`moveUnfinished`).
   */
  const pushUnfinished = async (step: string, subject: string, branch: string) => {
    const below = stackedOn.get(branch);
    const on = below ? (await exec(step, `git merge-base ${sh(below)} HEAD`, true)).stdout.trim() : "";
    const message = on ? `${subject}\n\n${STACKED_ON}: ${on}` : subject;
    if (on && anchor) {
      // The agent committed everything itself: a commit without changes says it then.
      await stage(step);
      await exec(step, `git diff --cached --quiet && [ -n "$(git rev-list -n 1 ${anchor}..HEAD)" ] && git commit -q --allow-empty -m ${sh(message)}`, true);
    }
    await commitAndPush(step, message, branch);
  };

  /** What `keepWork` came to: asked once, by whichever of a stack's step and the run fails first. */
  let kept: Promise<string | undefined> | undefined;
  /**
   * Saves what the agent did when the run fails before its push (gustwork#372). Resolves with what the
   * run's error then says about it, or undefined when there is nothing to save.
   */
  const keepWork = (err: unknown) => (kept ??= keepUnpushed(err));
  /**
   * The work goes to its branch as an unfinished commit, through every check a push goes through and
   * without a pull request. What those checks or the code host refuse is not pushed another way: it
   * stays in the copy outside the sandbox, which the next run on the branch starts from.
   */
  const keepUnpushed = async (err: unknown): Promise<string | undefined> => {
    if (signal?.aborted || !inputs.branch) return undefined;
    const said: string[] = [];
    if (unpushed && anchor) {
      const { step, branch } = unpushed;
      // A push that was just refused is not tried again.
      let refused = err instanceof NeedsHuman || err instanceof PushFailed;
      if (!refused) {
        try {
          // A git that was killed with the agent leaves its locks behind, and a rebase half done.
          await exec(step, `rm -f "$(git rev-parse --absolute-git-dir)"/*.lock; git rebase --abort 2>/dev/null`, true);
          await stage(step);
          if (await nothingToPush(step, anchor)) {
            hasCopy = false;
            return undefined;
          }
          await pushUnfinished(step, "gustwork: unfinished work", branch);
        } catch (e) {
          live();
          refused = true;
          said.push(`The agent's work so far couldn't be pushed: ${redact(e instanceof Error ? e.message : String(e))}`);
        }
      }
      if (!refused) {
        await emit({ type: "work.unfinished", step, branch, commit: anchor });
        return `The agent's work so far is on the branch ${branch}, unfinished.${goOnWith(workLeft(), "continue from there")}`;
      }
      // Steps after the agent's may have changed more than its last copy has.
      wipKey = mark;
      await saveWip(false).catch(() => {});
      wipKey = undefined;
    } else if (withoutChange) {
      return `The agent's work is on the branch ${withoutChange}, but this run opened no ${words.change} for it.${goOnWith(workLeft(), "continue from there")}`;
    }
    if (leavesCopy()) said.push(keptCopyNote(workLeft()));
    else if (wipTooBig) said.push("The agent's work is too large for Gustwork to keep a copy of: it is only in this run's sandbox, until that is removed.");
    return said.join("\n") || undefined;
  };
  /** Whether the run ends with a copy that is worth keeping: only another run on the same branch can start from it. */
  const leavesCopy = () => hasCopy && Boolean(inputs.branch);
  /** Whether the run implements a stored plan, which a person can hand off again (a readiness fix has only a title for one). */
  const fromPlan = Boolean(inputs.plan && inputs.title);
  /** Whose work it is that was kept, for the sentence that says how to go on with it. */
  const workLeft = () => ({ item: mark?.item, plan: fromPlan && bp.steps.some((s) => s.id === mark?.step && s.kind === "agent") });

  /**
   * Stops a push that would send a change to a workflow file when the host refuses those from
   * Gustwork's credential (a GitHub App without the `workflows` permission, #203), naming the files.
   * Only the commits the push would send count: a workflow change a person already pushed to the
   * branch or to the step below it in a stack (`pushed`: commits the remote has), or that came in
   * with the base, is theirs.
   */
  const stopForWorkflows = async (step: string, branch: string, pushed: string[] = []) => {
    if (!deps.forge.refusesWorkflowPushes) return;
    const keep = pushed.filter(Boolean).map(sh).join(" ");
    // `--cc`: of a merge, only the files it changed itself. A merge of the base brings in commits the remote already has.
    const touched = await exec(step, `git -c core.quotePath=false log --cc --no-renames --name-only --format= HEAD --not --remotes ${keep} -- ${WORKFLOWS_DIR}`);
    const files = [...new Set(touched.stdout.split("\n").map((l) => l.trim()).filter(Boolean))].sort();
    if (files.length) throw new NeedsHuman(workflowPushBlocked(files, branch));
  };

  /**
   * A push the host refused for something only a person can change: who the commits come from or
   * how they are signed (says so with the settings link), or a workflow file Gustwork may not push.
   */
  const refusedForPerson = (pushed: { stdout: string; stderr: string }, branch: string) => {
    const workflows = workflowRefusal(`${pushed.stderr}\n${pushed.stdout}`);
    if (workflows) throw new NeedsHuman(workflowPushBlocked(workflows, branch));
    const refused = identityRefusal(`${pushed.stderr}\n${pushed.stdout}`);
    if (!refused) return;
    const where = inputs.commit?.settingsUrl ? `: ${inputs.commit.settingsUrl}` : " (workspace settings → Commits)";
    throw new NeedsHuman(
      `${words.name} refused the push because of who the commits come from or how they are signed. Nothing was pushed.\n${refused}\n` +
        `Change the commit author, sign-off or signing key in this workspace's commit settings${where}, then retry the step.`,
    );
  };

  /**
   * Rewrites every commit the push would send (oldest first) with the workspace's committer, the
   * `Co-authored-by` and `Signed-off-by` trailers and, with a signer, a signature made in the
   * worker. Commits that already look like that keep their ids, so settling twice changes nothing.
   * Commits reachable from a remote-tracking ref or from `pushed` (commits the remote already has)
   * are never touched: rewriting them would make the push a non-fast-forward.
   */
  const settleOutgoing = async (step: string, pushed: string[] = []) => {
    const settings = inputs.commit;
    if (!settings && !deps.signCommit) return;
    const keep = pushed.filter(Boolean).map(sh).join(" ");
    const listed = (await exec(step, `git rev-list --reverse --topo-order HEAD --not --remotes ${keep}`)).stdout.split("\n").map((l) => l.trim()).filter(Boolean);
    if (!listed.length) return;
    const committer = settings ?? { identity: await gitIdentity(step) };
    const ids = new Map<string, string>();
    for (const id of listed) {
      const raw = (await exec(step, `git cat-file commit ${sh(id)}`)).stdout;
      let next = settleCommit(raw, committer, ids);
      if (deps.signCommit) next = addSignature(next, await deps.signCommit(next));
      if (next === raw) continue;
      const written = (await exec(step, `printf '%s' ${sh(next)} | git hash-object -t commit -w --stdin`)).stdout.trim();
      if (!COMMIT_ID.test(written)) throw new Error(`[${step}] could not write the settled commit for ${id.slice(0, 7)}`);
      ids.set(id, written);
    }
    const old = listed[listed.length - 1]!;
    const tip = ids.get(old);
    if (!tip) return;
    await exec(step, `git update-ref HEAD ${sh(tip)} ${sh(old)}`);
    const signed = deps.signCommit ? ", signed" : "";
    await emit({ type: "log", step, message: `Commits come from ${committer.identity.name} <${committer.identity.email}>${signed}` });
  };

  /** Merge restacks (gustwork#205): nothing is rewritten, so every push is an ordinary fast-forward. */
  const merging = inputs.restackMode === "merge";
  /** Pushes a stack step's branch after it moved to another base: `was` is the tip it has on the remote. */
  const pushMoved = async (step: string, o: { position: number; branch: string; was: string }) => {
    const push = `git push -q ${merging ? "" : `--force-with-lease=${sh(`${o.branch}:${o.was}`)} `}${headRemote} ${sh(o.branch)}`;
    const pushed = await exec(step, push, true);
    if (pushed.exitCode === 0) return;
    refusedForPerson(pushed, o.branch);
    const refused = merging ? undefined : forcePushRefusal(`${pushed.stderr}\n${pushed.stdout}`);
    if (refused) throw new NeedsHuman(forcePushBlocked({ position: o.position, branch: o.branch, refused: redact(refused) }, words));
    throw new Error(`[${step}] command failed (${pushed.exitCode}): ${push}\n${tail(pushed.stderr || pushed.stdout)}`);
  };

  /** The clone's own `user.name` and `user.email`. */
  const gitIdentity = async (step: string) => {
    const name = (await exec(step, "git config user.name", true)).stdout.trim();
    const email = (await exec(step, "git config user.email", true)).stdout.trim();
    return { name: name || "gustwork[bot]", email: email || "bot@gustwork.local" };
  };

  /**
   * Puts the run's unpushed commits on top of what a person pushed to `branch` meanwhile ("Update
   * branch", an applied suggestion, a quick fix), so the push never needs to overwrite their commits.
   * A change that does not apply on top of theirs is for a person to sort out. Returns the remote
   * branch's tip (an ancestor of HEAD from then on), or undefined when the branch isn't pushed yet.
   */
  const takeInRemoteCommits = async (step: string, branch: string): Promise<string | undefined> => {
    const lsRemote = `git ls-remote --exit-code --heads ${headRemote} ${sh(`refs/heads/${branch}`)}`;
    const listed = await exec(step, lsRemote, true);
    // 2 is git's "no such branch"; anything else is a remote that could not be reached.
    if (listed.exitCode !== 0 && listed.exitCode !== 2) throw new Error(`[${step}] command failed (${listed.exitCode}): ${lsRemote}\n${tail(listed.stderr || listed.stdout)}`);
    const tip = listed.stdout.trim().split(/\s+/)[0] ?? "";
    // Not pushed yet, or the remote has nothing this clone lacks.
    if (!COMMIT_ID.test(tip)) return undefined;
    if ((await exec(step, `git cat-file -e ${tip}^{commit} 2>/dev/null && git merge-base --is-ancestor ${tip} HEAD`, true)).exitCode === 0) return tip;
    await exec(step, `git fetch -q ${headRemote} ${sh(`+refs/heads/${branch}:refs/remotes/${headRemote}/${branch}`)}`);
    const theirs = (await exec(step, `git log -n 5 --format='%h %s (%an)' HEAD..${tip}`, true)).stdout.trim();
    const rebased = await exec(step, `git rebase -q ${tip}`, true);
    if (rebased.exitCode !== 0) {
      await exec(step, "git rebase --abort", true);
      throw new NeedsHuman(
        `Someone pushed to the branch ${branch} while this run was working, and the run's changes don't apply on top of theirs. ` +
          `Nothing was pushed, and their commits are untouched.\nPushed meanwhile:\n${theirs || tip}\n${tail(rebased.stderr || rebased.stdout, 800)}`,
      );
    }
    await emit({ type: "log", step, message: `Someone pushed to ${branch} meanwhile (${theirs.split("\n")[0] || tip.slice(0, 7)}); the run's commits now sit on top of theirs` });
    return tip;
  };

  /** Stops a push that would send what looks like a secret (in any commit not yet on the remote) or, with `protectTests`, weaken tests. */
  const scanOutgoing = async (step: string) => {
    const outgoing = await exec(step, "git log -p --no-color --format= HEAD --not --remotes", false, true);
    if (outgoing.truncated) throw new NeedsHuman(`Push blocked: the changes are over ${WHOLE_OUTPUT_MB} MB as a diff, too large to check for secrets. Nothing was pushed.`);
    const findings = scanDiff(outgoing.stdout, secrets);
    if (findings.length) {
      throw new NeedsHuman(`Push blocked: the changes contain what looks like a secret. Nothing was pushed.\n${describeFindings(findings)}`);
    }
    if (bp.protectTests) {
      // The whole change against the base, not just this push: a test removed in an earlier round still counts.
      const all = await exec(step, `git diff --no-color origin/${sh(inputs.base)} HEAD`, false, true);
      if (all.truncated) throw new NeedsHuman(`Push blocked: the changes are over ${WHOLE_OUTPUT_MB} MB as a diff, too large to check whether they weaken tests. Nothing was pushed.`);
      const weakened = scanTestWeakening(all.stdout);
      if (weakened.length) {
        throw new NeedsHuman(
          `Push blocked: the changes delete, skip, retry or weaken tests or raise their timeouts, which this blueprint does not allow. Nothing was pushed.\n${describeTestFindings(weakened)}`,
        );
      }
    }
  };

  /** The numbers of the PRs this run found open and went on with, instead of opening them. */
  const reusedPrs = new Set<number>();

  /**
   * The open PR a continued run already has for `head`, pointed at `base`. A run continued after a
   * question or a retry pushes to the same branch, and code hosts allow only one open PR per head.
   * Announced as `pr.opened` with `reused`, so the continued run (a new run row) links the same PR.
   */
  const reusePr = async (step: string, head: string, base: string, known?: { number: number; url: string }) => {
    live();
    const found = await deps.forge.findPullRequest({ repo: inputs.repo, head, ...fromFork });
    if (!found) return undefined;
    if (found.base !== base) await deps.forge.updatePullRequestBase({ repo: inputs.repo, pr: found.number, base });
    const reused = { number: found.number, url: found.url || known?.url || "" };
    reusedPrs.add(reused.number);
    if (!prs.some((p) => p.number === reused.number)) prs.push(reused);
    pr = reused;
    // The work branch is Gustwork's, so its PR is too: an earlier run of this session opened it.
    ownPr = true;
    vars.pr_url = reused.url;
    await emit({ type: "log", step, message: `Reusing ${words.change} ${words.sigil}${reused.number} for ${head}` });
    await emit({ type: "pr.opened", ...reused, reused: true });
    return reused;
  };

  /** The step (or stack PR) running now; sub-phases are named after it. */
  let phaseBase = "";
  const enterPhase = (label: string) => {
    phaseBase = label;
    deps.onPhase?.(label);
  };
  /** Runs `fn` as a named part of the current phase, then returns to the phase. */
  const inPhase = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    const outer = phaseBase;
    deps.onPhase?.(`${outer} · ${label}`);
    try {
      return await fn();
    } finally {
      deps.onPhase?.(outer);
    }
  };

  /**
   * The rule files for this agent step: the root rules plus those of the directories
   * the task mentions. Only tracked files count, and a failure here never fails the run.
   */
  const rulesFor = async (step: string) => {
    const text = (vars.pr_body !== undefined ? RULE_CONTEXT_PR : RULE_CONTEXT).map((k) => vars[k] ?? "").join("\n");
    const rules = await collectRules(
      {
        list: async () => {
          const r = await exec(step, `git ls-files -z -- ${RULE_PATHSPECS.map(sh).join(" ")}`, true);
          return r.exitCode === 0 ? r.stdout.split("\0").filter(Boolean) : [];
        },
        read: (path) => need().readFile(`${REPO_DIR}/${path}`).catch(() => undefined),
      },
      text,
    );
    if (rules.applied.length) await emit({ type: "rules.applied", step, files: rules.applied.map((r) => r.path) });
    if (rules.skipped?.length) await emit({ type: "log", step, message: `Left out ${rules.skipped.length} rule file(s) that did not fit in the prompt: ${rules.skipped.join(", ")}` });
    return renderRules(rules);
  };

  /** Hand-backs the agent has not been told about yet. */
  const handbacks: (Handback & { diff: string })[] = [];

  /** The working tree as a git tree id, without touching the real index. Undefined before the clone. */
  const snapshot = async (index = "gustwork-takeover-index") => {
    if (!sandbox) return undefined;
    const r = await sandbox.exec(
      `export GIT_INDEX_FILE="$(git rev-parse --absolute-git-dir)/${index}" && git add${workspacePaths.length ? " --sparse" : ""} -A -- . ':(exclude)${SCRATCH_DIR}' && git write-tree`,
      { cwd: REPO_DIR },
    );
    return r.exitCode === 0 ? r.stdout.trim() : undefined;
  };

  /** The work an earlier attempt or an earlier run saved, until the checkout it belongs after puts it back. */
  let pendingWip = control.wip && usableWip(bp, resume, control.wip) ? control.wip : undefined;
  /** Whether `control.saveWip` holds agent work that no push has sent. */
  let hasCopy = Boolean(pendingWip?.patch);
  /** The step whose agent is told, the next time it starts, that earlier work is back. `why`: how the run that left it ended, when that is not this one. */
  let resumedIn: { step: string; item?: number; why?: string; conflicts?: string[] } | undefined;
  /** What the checked-out branch is compared with, when it had commits of its own before this run: told to its agent once. */
  let continued: string | undefined;
  let wipTooBig = false;

  /**
   * Saves the agent's changes since `anchor` outside the sandbox (`control.saveWip`), so a run
   * resumed after a restart can put them back. Never fails the run: the work is still in the sandbox.
   */
  const saveWip = async (final: boolean) => {
    const key = wipKey;
    if (!control.saveWip || !key || !anchor || !sandbox) return;
    const tree = await snapshot("gustwork-wip-index");
    if (!tree) return;
    const file = `"$(git rev-parse --absolute-git-dir)/gustwork-wip.patch"`;
    const r = await sandbox.exec(`git diff --binary --full-index ${sh(anchor)} ${sh(tree)} > ${file} && base64 < ${file} | tr -d '\n'; rc=$?; rm -f ${file}; exit $rc`, { cwd: REPO_DIR, maxOutput: MAX_WIP_CHARS + 1 });
    if (r.exitCode !== 0) return;
    const patch = r.stdout.trim();
    if (patch.length > MAX_WIP_CHARS) {
      if (!wipTooBig) await emit({ type: "log", step: key.step, message: "The agent's changes are too large to keep across a worker restart: a restart would start this step over" });
      wipTooBig = true;
      return;
    }
    await control.saveWip({ ...key, final, anchor, patch });
    hasCopy = patch !== "";
  };

  /** Puts back the work an earlier attempt or run saved, on the checkout this attempt made for `branch`. False if it no longer applies. */
  const restoreWip = async (step: string, w: Wip, branch: string | undefined): Promise<boolean> => {
    pendingWip = undefined;
    const from = w.why === undefined ? "from before the restart" : "an earlier run left";
    const ok = async (conflicts: string[] = []) => {
      resumedIn = { step: w.step, ...(w.item === undefined ? {} : { item: w.item }), ...(w.why === undefined ? {} : { why: w.why, conflicts }) };
      if (branch && w.patch) unpushed = { step: w.step, branch };
      const how = w.why === undefined ? RESUMED_WITH_WORK : "Started from the work an earlier run left, which never got pushed";
      await emit({
        type: "log",
        step,
        message: conflicts.length ? `${how}. ${conflicts.length === 1 ? "1 file" : `${conflicts.length} files`} changed meanwhile, so the agent settles the conflicts: ${conflicts.slice(0, MAX_CONFLICT_FILES).join(", ")}` : `${how}${w.final ? "" : ": the agent continues from there"}`,
      });
      return true;
    };
    if (!w.patch) return ok();
    const dir = (await exec(step, "git rev-parse --absolute-git-dir")).stdout.trim();
    const apply = async (how = "") => {
      await need().writeFile(`${dir}/gustwork-wip.b64`, w.patch);
      return exec(step, `base64 -d < ${sh(`${dir}/gustwork-wip.b64`)} > ${sh(`${dir}/gustwork-wip.patch`)} && git apply ${how}--binary --whitespace=nowarn ${sh(`${dir}/gustwork-wip.patch`)}; rc=$?; rm -f ${sh(`${dir}/gustwork-wip.b64`)} ${sh(`${dir}/gustwork-wip.patch`)}; exit $rc`, true);
    };
    let r = await apply();
    if (r.exitCode === 0) return ok();
    if (w.why !== undefined) {
      // The base moved since that run. A three-way merge needs the files as they were then; what doesn't fit is the agent's to settle.
      await exec(step, `git cat-file -e ${sh(`${w.anchor}^{commit}`)} 2>/dev/null || git fetch -q --depth 1 ${headRemote} ${sh(w.anchor)}`, true);
      r = await apply("--3way ");
      const conflicts = (await exec(step, "git diff --name-only --diff-filter=U", true)).stdout.split("\n").map((f) => f.trim()).filter(Boolean);
      // It stages what it applied: an agent's changes are not staged.
      await exec(step, "git reset -q", true);
      if (r.exitCode === 0 || conflicts.length) return ok(conflicts);
    }
    await emit({ type: "log", step, message: `Couldn't put back the work ${from} (${clip(tail(r.stderr || r.stdout, 300).trim(), 300)}). Starting it over.` });
    return false;
  };

  /** Notes, for the agent about to work on the checked-out branch, whether an earlier run did some of the work on it. */
  const seeEarlierWork = async (step: string, baseRef: string) => {
    continued = (await exec(step, `git log -n 1 --format=%h ${sh(baseRef)}..HEAD`, true)).stdout.trim() ? baseRef : undefined;
  };

  /**
   * If someone has asked to take over, waits here until they hand back.
   * Called between steps and wherever a step waits, so the agent is never working at the same time.
   * Returns the hand-backs, with the number of files each changed.
   */
  const pauseForTakeover = async (step: string) => {
    const done: { by: string; filesChanged: number }[] = [];
    for (let t = deps.takeovers?.takeover(); t; t = deps.takeovers?.takeover()) {
      const before = await snapshot();
      await emit({ type: "takeover.started", step, by: t.by });
      // Cancelling the run ends the wait.
      const h = await Promise.race([t.handback, stopped]);
      const after = before && (await snapshot());
      let diff = "";
      let filesChanged = 0;
      if (before && after && before !== after) {
        diff = (await exec(step, `git diff ${before} ${after}`, true, true)).stdout;
        filesChanged = (await exec(step, `git diff --name-only ${before} ${after}`, true)).stdout.split("\n").filter(Boolean).length;
      }
      handbacks.push({ ...h, diff });
      done.push({ by: h.by, filesChanged });
      await emit({ type: "takeover.ended", step, by: h.by, note: h.note, filesChanged });
    }
    return done;
  };

  /**
   * A signal for work that a take-over may interrupt. It aborts when the grace period after
   * the request is over, or earlier at `atBoundary` (the work reached a good place to stop),
   * and when the run itself is stopped.
   */
  const interruptOnTakeover = () => {
    const stop = new AbortController();
    let finished = false;
    let atBoundary = () => {};
    const unsubscribe = deps.takeovers?.onTakeover(() => {
      void Promise.race([new Promise<void>((resolve) => (atBoundary = resolve)), deps.clock.sleep(TAKEOVER_GRACE_MS)]).then(() => {
        if (!finished) stop.abort();
      });
    });
    return {
      signal: signal ? AbortSignal.any([signal, stop.signal]) : stop.signal,
      atBoundary: () => atBoundary(),
      done: () => {
        finished = true;
        unsubscribe?.();
      },
      /** True when the work was cut short for a take-over. */
      interrupted: () => stop.signal.aborted,
    };
  };

  /**
   * Runs a command that a take-over may interrupt: it is stopped when the grace period is
   * over, and runs again from the start after the hand-back. Only for commands that may
   * run twice (a `run` step, a local check); a clone or a push finishes first instead.
   */
  const execInterruptible = async (step: string, cmd: string, opts: { env?: Record<string, string>; timeoutMs?: number; maxOutput?: number; onAttempt?: () => void } = {}) => {
    const { onAttempt, ...rest } = opts;
    for (;;) {
      await pauseForTakeover(step);
      const stop = interruptOnTakeover();
      onAttempt?.();
      let r;
      try {
        r = await need().exec(cmd, { cwd: REPO_DIR, ...rest, signal: stop.signal });
      } finally {
        stop.done();
      }
      live();
      if (!stop.interrupted()) return { ...r, stdout: cleanText(r.stdout), stderr: cleanText(r.stderr) };
      await emit({ type: "log", step, message: "Stopped this command for the take-over. It runs again after the hand-back." });
    }
  };

  /** Saves the agent's work every WIP_EVERY_MS while it runs, until `stop`. */
  const keepSaving = () => {
    if (!control.saveWip) return undefined;
    let done = false;
    let wake = () => {};
    const woken = new Promise<void>((resolve) => (wake = resolve));
    const loop = (async () => {
      while (!done) {
        await Promise.race([deps.clock.sleep(WIP_EVERY_MS), woken]);
        if (done || signal?.aborted) break;
        await saveWip(false).catch(() => {});
      }
    })();
    return {
      stop: async () => {
        done = true;
        wake();
        await loop;
      },
    };
  };

  /** Runs the coding agent, streams its activity, and pauses the run if it left a question. */
  const runAgent = async (step: string, template: string, limit: AgentLimit, wipBranch?: string, tools: ToolSelection[] = [], keep?: { item?: number }) => {
    if (tools.length && !deps.tools) throw new Error(`[${step}] this step lists tools, but the worker has no tool gateway`);
    const timeoutMs = limit.minutes * 60_000;
    let r: ExecResult;
    let tookMs: number;
    let held: ToolCall[] = [];
    for (;;) {
      await pauseForTakeover(step);
      await exec(step, `rm -f ${QUESTION_FILE}`, true);
      const told = handbacks.length;
      const body = render(await deps.prompts(template), fenceVars(vars));
      const rules = await rulesFor(step);
      // Told once: the first time this step's agent starts after its earlier work was put back.
      const resumed = keep && resumedIn?.step === step && resumedIn.item === keep.item ? resumedIn : undefined;
      if (resumed) resumedIn = undefined;
      const earlier = earlierWorkSection(keep ? continued : undefined, resumed);
      if (keep) continued = undefined;
      const prompt = withNotice((rules ? `${body.trimEnd()}\n\n${rules}` : body) + workspacePathsSection(workspacePaths) + handbackSection(handbacks) + earlier + (resumed && resumed.why === undefined ? RESUMED_SECTION : ""));
      const pending: Promise<unknown>[] = [];
      // Reported without holding the agent up, and awaited once it is done: an event that can't be stored fails
      // this run. Handled until then as well, because Node ends the process for a rejection nobody handles.
      const report = (e: RunEvent) => {
        const sent = emit(e);
        sent.catch(() => {});
        pending.push(sent);
      };
      const session = tools.length
        ? await deps.tools!.open({
            step,
            tools,
            approved: inputs.approvedToolCalls ?? [],
            onCall: (c) => report({ type: "tool.call", step, ...c }),
            onResult: (r) => report({ type: "tool.result", step, ...r }),
          })
        : undefined;
      // Let the agent finish its current tool call: stop at its next activity, or when the grace period is over.
      const stop = interruptOnTakeover();
      if (keep) wipKey = { step, ...(keep.item === undefined ? {} : { item: keep.item }) };
      // Never to the branch of a change that is only being reviewed.
      if (wipBranch && changeNumber === undefined) unpushed = { step, branch: wipBranch };
      const saver = keep ? keepSaving() : undefined;
      const started = deps.clock.now();
      try {
        r = await deps.harness.run(need(), {
          prompt,
          model,
          cwd: REPO_DIR,
          timeoutMs,
          signal: stop.signal,
          onActivity: (activity) => {
            report({ type: "agent.activity", step, activity });
            stop.atBoundary();
          },
          ...(session ? { mcpServers: session.servers, env: session.env } : {}),
        });
        held = session?.pending() ?? [];
      } finally {
        tookMs = deps.clock.now() - started;
        stop.done();
        await saver?.stop();
        await session?.close();
      }
      await Promise.all(pending);
      live();
      // Stopped for a take-over: wait for the hand-back, then start the agent again with what changed.
      if (stop.interrupted()) continue;
      handbacks.splice(0, told);
      break;
    }
    // The step's work is done but not pushed yet: a restart before the push keeps it, and needn't run the agent again.
    if (keep && r.exitCode === 0 && !held.length) await saveWip(true).catch(() => {});
    wipKey = undefined;
    if (held.length) {
      // Keep the work so far: approving starts a new run from this branch, with these calls allowed once.
      if (wipBranch) await pushUnfinished(step, "gustwork: work in progress before tool approval", wipBranch);
      throw new NeedsInput(describeApprovals(held), held);
    }
    if (r.exitCode !== 0) {
      // Redacted before it is cut to length: half a key would no longer be recognized.
      const said = tail(redactSecrets(r.stderr, [...secrets, ...(deps.providerKeys ?? [])]));
      const why = deps.modelFailure?.(said);
      // A sandbox stops an agent at its time limit with a kill, whose exit code is the same as that of one killed for its memory: the clock tells them apart.
      const ended =
        tookMs >= timeoutMs - 1000
          ? `Stopped: the agent reached its time limit of ${formatLimit(limit.minutes)}. Raise ${limit.option} for this step in the ${bp.name} blueprint if it needs longer.`
          : agentFailed(deps.harness.name, r.exitCode, said);
      throw new Error(`[${step}] ${why ? `${why}\n` : ""}${ended}`);
    }
    const q = await need().exec(`cat ${QUESTION_FILE} 2>/dev/null`, { cwd: REPO_DIR });
    if (q.exitCode === 0 && q.stdout.trim()) {
      // Keep the work so far: the answer starts a new run from this branch.
      if (wipBranch) await pushUnfinished(step, "gustwork: work in progress before question", wipBranch);
      throw new NeedsInput(q.stdout.trim());
    }
    return cleanText(r.stdout).trim();
  };

  /** Local checks from the base branch's `.gustwork/config.yml`, read once after cloning so the agent cannot edit them. */
  let checksConfig: ChecksConfig | undefined;

  const loadChecks = async (step: string) => {
    const r = await exec(step, `git show ${sh(`origin/${inputs.base}:${CONFIG_FILE}`)}`, true);
    const configFile = CONFIG_FILE;
    if (r.exitCode !== 0) {
      // Older repos keep a single executable lint script instead.
      const legacy = await exec(step, `test -x ${LEGACY_LINT_SCRIPT}`, true);
      if (legacy.exitCode === 0) {
        checksConfig = { autofix: [], checks: [{ name: "lint", run: LEGACY_LINT_SCRIPT, timeoutSeconds: DEFAULT_CHECK_TIMEOUT_SECONDS }] };
        await emit({ type: "log", step, message: `Local checks: ${LEGACY_LINT_SCRIPT}` });
      }
      return;
    }
    try {
      const scoped = scopeChecks(parseChecksConfig(r.stdout), workspacePaths);
      checksConfig = scoped.config;
      if (scoped.skipped.length) await emit({ type: "log", step, message: `Skipping local checks for other directories: ${scoped.skipped.join(", ")}` });
    } catch (err) {
      const why = err instanceof z.ZodError ? z.prettifyError(err) : err instanceof Error ? err.message : String(err);
      await emit({ type: "log", step, message: `Ignoring ${configFile}: it is not valid\n${why}` });
      return;
    }
    const { autofix, checks } = checksConfig;
    if (autofix.length || checks.length) {
      await emit({ type: "log", step, message: `Local checks from ${configFile}: ${[...autofix, ...checks].map((c) => c.name).join(", ")}` });
    }
  };

  /**
   * Clones and branch fetches are shallow, so a branch cut before the base's newest 50 commits shares
   * no commit with the base here, and `git diff base...HEAD` fails with "no merge base" (#174).
   * Fetches more history of `refs` (branches on the remote, the base first) until `baseRef` and HEAD
   * meet: a few hundred commits, then more, then all of it. Never fails the run: when the two share no
   * history at all, the caller's own git command says so.
   */
  const ensureMergeBase = async (step: string, baseRef: string, refs: string[]) => {
    const found = async () => (await exec(step, `git merge-base ${sh(baseRef)} HEAD`, true)).exitCode === 0;
    if (await found()) return true;
    for (const depth of [...DEEPEN_BY, undefined]) {
      if ((await exec(step, "git rev-parse --is-shallow-repository", true)).stdout.trim() !== "true") break;
      // `--refmap=` stops the fetch from moving origin/<base>: the run keeps comparing against the base it cloned.
      const deepen = (which: string[], remote = "origin") => exec(step, `git fetch -q --refmap= ${depth ? `--deepen=${depth}` : "--unshallow"} ${remote} ${which.map(sh).join(" ")}`, true);
      // One ref that is not on the remote (a branch not pushed yet) fails the whole fetch: the base alone is the one that matters most.
      if ((await deepen(refs)).exitCode !== 0 && refs.length > 1) await deepen(refs.slice(0, 1));
      // With a fork, the run's own branches are there and not on origin: each is deepened where it is.
      if (inputs.headRepo) for (const ref of refs) await deepen([ref], headRemote);
      if (await found()) {
        await emit({ type: "log", step, message: `Fetched more history to find where this branch left ${baseRef} (${depth ? `${depth} more commits` : "all of it"})` });
        return true;
      }
    }
    await emit({ type: "log", step, message: `This branch shares no history with ${baseRef}, even after fetching more of it` });
    return false;
  };

  /** Files changed since `baseRef`, committed or not, one per line. Targeted checks read it from `GUSTWORK_CHANGED_FILES`. */
  const changedFiles = async (step: string, baseRef: string) => {
    // Clones are shallow, so a long-lived branch can lose its merge base. Then diff against the
    // base's tip instead: that also lists the base's own recent changes, but never misses ours.
    const r = await exec(
      step,
      `if mb=$(git merge-base ${sh(baseRef)} HEAD 2>/dev/null); then git diff --name-only --diff-filter=d "$mb" --; ` +
        `else echo ${NO_MERGE_BASE}; git diff --name-only --diff-filter=d ${sh(baseRef)} --; fi; git ls-files --others --exclude-standard`,
      true,
    );
    const lines = r.stdout.split("\n").map((f) => f.trim());
    if (lines.includes(NO_MERGE_BASE)) {
      await emit({ type: "log", step, message: `No merge base with ${baseRef} in the shallow clone; GUSTWORK_CHANGED_FILES compares against its tip, so it may list more files than this run changed` });
    }
    const files = lines.filter((f) => f && f !== NO_MERGE_BASE && !f.startsWith(`${SCRATCH_DIR}/`));
    return [...new Set(files)].join("\n");
  };

  /**
   * The environment every check gets. The changed-file list always goes to a file, because one
   * env string over 128 KiB stops the sandbox from starting the command at all. Small lists are
   * also passed inline; large ones are left out rather than cut short, which would hide files.
   */
  const checkEnv = async (step: string, baseRef: string) => {
    const files = await changedFiles(step, baseRef);
    const changed = files ? files.split("\n") : [];
    const path = `${REPO_DIR}/${CHANGED_FILES_FILE}`;
    await need().writeFile(path, files ? `${files}\n` : "");
    const env: Record<string, string> = { GUSTWORK_BASE: baseRef, GUSTWORK_CHANGED_FILES_PATH: path };
    if (new TextEncoder().encode(files).length <= MAX_CHANGED_FILES_ENV_BYTES) env.GUSTWORK_CHANGED_FILES = files;
    else {
      const count = files.split("\n").length;
      await emit({ type: "log", step, message: `${count} changed files is too many for GUSTWORK_CHANGED_FILES, so it is not set; checks can read the list from $GUSTWORK_CHANGED_FILES_PATH` });
    }
    return { env, changed };
  };

  /** Runs one command under its time limit, in a way a take-over may interrupt. */
  const execCheck = async (step: string, c: Pick<CheckCommand, "run" | "timeoutSeconds">, env: Record<string, string>, maxOutput?: number) => {
    let started = deps.clock.now();
    const limitMs = c.timeoutSeconds * 1000;
    // The limit is enforced inside the sandbox, so a hung check and everything it started is
    // killed there. The worker-side timeout only backstops a sandbox that stops responding.
    const r = await execInterruptible(step, withTimeout(c), {
      env,
      timeoutMs: limitMs + CHECK_KILL_GRACE_SECONDS * 1000 + 30_000,
      maxOutput,
      onAttempt: () => (started = deps.clock.now()),
    });
    const durationMs = Math.max(0, deps.clock.now() - started);
    const ok = r.exitCode === 0;
    const timedOut = !ok && (r.exitCode === 124 || durationMs >= limitMs);
    const output = ok
      ? undefined
      : timedOut
        ? `Timed out after ${c.timeoutSeconds}s and was stopped.${(r.stdout + r.stderr).trim() ? `\n${tail([r.stdout, r.stderr].filter((s) => s.trim()).join("\n").trim(), 2500)}` : ""}`
        : tail([r.stdout, r.stderr].filter((s) => s.trim()).join("\n").trim(), 3000);
    return { ok, exitCode: r.exitCode, timedOut, durationMs, output: output ?? "", stdout: r.stdout, stderr: r.stderr, truncated: r.truncated };
  };

  const runCheck = async (step: string, c: CheckCommand, phase: "autofix" | "check", attempt: number, env: Record<string, string>) => {
    const r = await execCheck(step, c, env);
    const { ok, durationMs, timedOut, output } = r;
    await emit({ type: "check.finished", step, phase, name: c.name, ok, durationMs, attempt, ...(timedOut ? { timedOut } : {}), ...(output ? { output } : {}) });
    return r;
  };

  /** Coverage maps already looked up this run, by merge base. */
  const mapsByBase = new Map<string, Promise<Awaited<ReturnType<TestMapStore["find"]>>>>();

  /**
   * Picks and runs the tests this change affects (test-select.ts), or the full suite, or none, and
   * says which and why. Returns the failure for the agent, if the tests failed.
   */
  const runTests = async (step: string, cfg: TestsConfig, attempt: number, env: Record<string, string>, changed: string[], baseRef: string) => {
    const lines = (out: string) => out.split("\n").map((l) => l.trim()).filter(Boolean);
    const listed = await exec(step, "git ls-files --cached --others --exclude-standard", true, true);
    const allFiles = lines(listed.stdout).filter((f) => !f.startsWith(`${SCRATCH_DIR}/`));
    const total = allFiles.filter(isTestPath).length;
    const finish = (e: Omit<Extract<RunEvent, { type: "tests.finished" }>, "type" | "step" | "attempt" | "total">) =>
      emit({ type: "tests.finished", step, attempt, total, ...e, ...(e.files ? { files: e.files.slice(0, MAX_REPORTED_TESTS) } : {}) });
    if (!changed.length) {
      await finish({ ran: "none", count: 0, reason: "No files changed, so no tests ran here" });
      return undefined;
    }
    const mb = await exec(step, `git merge-base ${sh(baseRef)} HEAD`, true);
    const mergeBase = mb.exitCode === 0 && mb.stdout.trim() ? mb.stdout.trim() : baseRef;
    const listing = async (cmd: string) => {
      const r = await execCheck(step, { run: cmd, timeoutSeconds: SELECTOR_TIMEOUT_SECONDS }, env, WHOLE_OUTPUT_BYTES);
      if (!r.ok) throw new Error(r.timedOut ? `timed out after ${SELECTOR_TIMEOUT_SECONDS}s` : r.output || `exit ${r.exitCode}`);
      if (r.truncated) throw new Error(`it printed more than ${WHOLE_OUTPUT_MB} MB`);
      return r.stdout;
    };
    const selection: Selection = listed.truncated ? { kind: "full", reason: "this repository has too many files to pick tests from" } : await chooseTests(cfg, {
      changed,
      files: async () => allFiles,
      map: async () => {
        if (!deps.testMaps) return undefined;
        if (!mapsByBase.has(mergeBase)) {
          mapsByBase.set(
            mergeBase,
            (async () => {
              const log = await exec(step, `git rev-list --max-count=${MAP_LOOKBACK_COMMITS} ${sh(mergeBase)}`, true);
              const commits = log.exitCode === 0 ? lines(log.stdout) : [];
              return commits.length ? deps.testMaps!.find(inputs.repo, commits) : undefined;
            })(),
          );
        }
        return mapsByBase.get(mergeBase)!;
      },
      runner: async () => {
        const pkg = await need().readFile(`${REPO_DIR}/package.json`).catch(() => undefined);
        const testmon = await exec(step, "test -f .testmondata", true);
        return detectRunner({ packageJson: pkg, hasTestmonData: testmon.exitCode === 0 });
      },
      native: async (runner: NativeRunner) => parseListing(runner, await listing(listCommand(runner, { base: mergeBase, changed })), REPO_DIR),
      command: async () => lines(await listing(cfg.selector!)).map((f) => f.replace(/^\.\//, "")),
    });

    let cmd: string;
    let ran: "selected" | "full";
    let label: string;
    if (selection.kind === "selected") {
      if (!selection.tests.length) {
        await finish({ ran: "none", by: selection.by, count: 0, note: selection.note, reason: NO_AFFECTED_TESTS });
        return undefined;
      }
      cmd = testCommand(cfg.run, selection.tests.map((t) => t.path));
      ran = "selected";
      label = `${selection.tests.length} selected by ${selection.by}`;
    } else if (cfg.full) {
      cmd = cfg.full;
      ran = "full";
      label = "full suite";
    } else {
      await finish({ ran: "none", by: selection.by, count: 0, reason: `${capitalize(selection.reason)}. No full test command is set (tests.full), so no tests ran here` });
      return undefined;
    }
    const files = selection.kind === "selected" ? selection.tests : undefined;
    await emit({ type: "log", step, message: ran === "selected" ? `Running ${files!.length} of ${total} test files (selected by ${selection.by})` : `Running the full test suite: ${selection.kind === "full" ? selection.reason : ""}` });
    const r = await execCheck(step, { run: cmd, timeoutSeconds: cfg.timeoutSeconds }, env);
    await finish({
      ran,
      by: selection.by,
      count: files ? files.length : total,
      files,
      note: selection.kind === "selected" ? selection.note : undefined,
      reason: selection.kind === "full" ? capitalize(selection.reason) : undefined,
      ok: r.ok,
      durationMs: r.durationMs,
      ...(r.timedOut ? { timedOut: true } : {}),
      ...(r.output ? { output: r.output } : {}),
    });
    if (r.ok) return undefined;
    return `### tests (${label}, ${r.timedOut ? `timed out after ${cfg.timeoutSeconds}s` : `exit ${r.exitCode}`})\n$ ${cmd}\n\n${r.output || "(no output)"}`;
  };

  /**
   * Autofix, then checks. If a check fails, the agent gets the failures once,
   * then autofix and checks run again. Whatever still fails is left to CI:
   * the local checks are there to save a CI round, not to replace it.
   */
  const localChecks = async (step: string, o: { baseRef: string; fixPrompt: string; limit: AgentLimit; branch?: string }) => {
    const tests = checksConfig?.tests?.select === "off" ? undefined : checksConfig?.tests;
    if (!checksConfig || (!checksConfig.autofix.length && !checksConfig.checks.length && !tests)) return;
    const { autofix, checks } = checksConfig;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const { env, changed } = await checkEnv(step, o.baseRef);
      for (const c of autofix) await runCheck(step, c, "autofix", attempt, env);
      const failures: string[] = [];
      let total = 0;
      for (const c of checks) {
        const r = await runCheck(step, c, "check", attempt, env);
        total += r.durationMs;
        if (!r.ok) failures.push(`### ${c.name} (${r.timedOut ? `timed out after ${c.timeoutSeconds}s` : `exit ${r.exitCode}`})\n$ ${c.run}\n\n${r.output || "(no output)"}`);
      }
      // Tests after the checks: a type error is cheaper to report than the test failures it causes.
      // They count as one more check, and fail into the same single fix attempt.
      const count = checks.length + (tests ? 1 : 0);
      if (tests) {
        const started = deps.clock.now();
        const failed = await runTests(step, tests, attempt, env, changed, o.baseRef);
        total += Math.max(0, deps.clock.now() - started);
        if (failed) failures.push(failed);
      }
      const secs = formatMs(total);
      if (!failures.length) {
        if (count) await emit({ type: "log", step, message: `Local checks passed (${count} in ${secs})` });
        return;
      }
      if (attempt === 2) {
        await emit({ type: "log", step, message: `Local checks still failing after one fix attempt (${failures.length} of ${count}); pushing so CI has the final say` });
        return;
      }
      await emit({ type: "log", step, message: `Local checks failed (${failures.length} of ${count} in ${secs}); giving the agent one attempt to fix them` });
      vars.check_failures = failures.join("\n\n");
      await inPhase("fix checks", () => runAgent(step, o.fixPrompt, o.limit, o.branch));
    }
  };

  /**
   * "<head> <base tip>" pairs a merge was already tried for: a host slow to notice isn't believed
   * twice about the same two commits. A base that moved again is a new pair, and is tried again.
   */
  const mergedInto = new Set<string>();

  /**
   * Asks the code host whether the change still merges into its base. When it conflicts, merges the
   * base into the branch here: a clean merge is pushed (true: CI starts again on the new commit); a
   * real conflict is for a person, named with its files (#177). True when the branch's head moved.
   */
  const updateFromBase = async (step: string, change: { pr: number; base: string }, branch: string): Promise<boolean> => {
    let mergeable: Mergeable;
    try {
      mergeable = (await deps.forge.pullRequestStatus({ repo: inputs.repo, pr: change.pr })).mergeable;
    } catch {
      // The CI poll next to this one decides what a code host that doesn't answer means for the run.
      live();
      return false;
    }
    if (mergeable !== "conflicting") return false;
    const at = async () => (await exec(step, "git rev-parse HEAD")).stdout.trim();
    const before = await at();
    // A person may have resolved it on the branch already ("Update branch", a merge of their own): start from their commits.
    try {
      await takeInRemoteCommits(step, branch);
    } catch (err) {
      if (err instanceof NeedsHuman) throw err;
      live();
      // A git remote that didn't answer is no more the end of the run than a code host that didn't (#175): asked again at the next check.
      await emit({ type: "log", step, message: `${words.name} reports that this ${words.abbr} conflicts with ${change.base}, but the branch ${branch} couldn't be read from the remote; trying again: ${clip(err instanceof Error ? err.message : String(err), 300)}` });
      return (await at()) !== before;
    }
    const head = await at();
    const remote = `origin/${change.base}`;
    // Not shallow: the commits between the base this clone has and the base's tip are what the merge needs.
    const fetched = await exec(step, fetchBaseCmd(change.base), true);
    if (fetched.exitCode !== 0) {
      // Not marked as tried: the next check fetches again.
      await emit({ type: "log", step, message: `${words.name} reports that this ${words.abbr} conflicts with ${change.base}, but ${change.base} couldn't be fetched; trying again: ${clip(fetched.stderr || fetched.stdout, 300)}` });
      return head !== before;
    }
    const tip = (await exec(step, `git rev-parse ${sh(remote)}`)).stdout.trim();
    // True when their commits came in: CI judges those now.
    if (mergedInto.has(`${head} ${tip}`)) return head !== before;
    await ensureMergeBase(step, remote, [change.base, branch]);
    // Only now, with the merge about to run: a fetch that failed above is tried again at the next check.
    mergedInto.add(`${head} ${tip}`);
    const merged = await exec(step, `git merge -q --no-edit -m ${sh(`gustwork: merge ${change.base} into ${branch}`)} ${sh(remote)}`, true);
    if (merged.exitCode !== 0) {
      const files = (await exec(step, "git diff --name-only --diff-filter=U", true)).stdout.split("\n").map((f) => f.trim()).filter(Boolean);
      await exec(step, "git merge --abort", true);
      const nothing = `Nothing was pushed, and the branch ${branch} is as it was.`;
      if (!files.length) {
        throw new NeedsHuman(`This ${words.abbr} conflicts with \`${change.base}\`, and merging \`${change.base}\` into the branch failed. ${nothing}\n${tail(merged.stderr || merged.stdout, 800)}`);
      }
      const shown = files.slice(0, MAX_CONFLICT_FILES);
      throw new NeedsHuman(
        `This ${words.abbr} conflicts with \`${change.base}\`: ${files.length === 1 ? "1 file was" : `${files.length} files were`} changed on both sides in ways that don't merge. ` +
          `${nothing}\nConflicting files:\n${shown.map((f) => `- ${f}`).join("\n")}` +
          (files.length > shown.length ? `\n- and ${files.length - shown.length} more` : ""),
      );
    }
    if ((await at()) === head) {
      await emit({ type: "log", step, message: `${words.name} reports that this ${words.abbr} conflicts with ${change.base}, but ${change.base} is already merged into the branch here; waiting for CI` });
      return head !== before;
    }
    await commitAndPush(step, `gustwork: merge ${change.base} into ${branch}`, branch);
    mergedInto.add(`${await at()} ${tip}`);
    await emit({ type: "log", step, message: `This ${words.abbr} conflicted with ${change.base}, which moved while CI ran. Merged ${change.base} into ${branch} without conflicts and pushed; CI starts again` });
    return true;
  };

  /** What the CI loop reports as it goes, for the stack's per-PR states. */
  type CiReport =
    | { state: "running" }
    | { state: "failed"; round: number; maxRounds: number; checks?: CiStatus["checks"] }
    | { state: "passed"; checks?: CiStatus["checks"]; ignored?: IgnoredCheck[] }
    /** CI didn't judge the change, and why (`uncheckedBecause`). */
    | { state: "unchecked"; outcome: UncheckedOutcome }
    /** CI failed and the run has no CI fix pushes left: the change goes on as it is. */
    | { state: "not_fixed"; checks?: CiStatus["checks"]; why: string };

  const ci = inputs.ci ?? DEFAULT_CI_SETTINGS;
  /** CI fix pushes this run made, across every PR of a stack: what the workspace's cap counts. */
  let ciFixes = 0;
  /** What CI and Gustwork's own review said about each change, in this run: what `markReadyWhenGreen` goes by. */
  /**
   * `blocking` is set only when every reviewer's answer could be read; `unread` when one or more couldn't.
   * `found`: the blocking findings of the latest review. `open`: what is left after a fix round, its own
   * findings (`earlier`) and new ones in the fix (`fresh`).
   */
  type Verdict = { ci?: CiOutcome; blocking?: number; unread?: boolean; found?: BlockingFinding[]; open?: { earlier: number; fresh: number } };
  const verdicts = new Map<number, Verdict>();
  const verdict = (change: number, v: Verdict) => verdicts.set(change, { ...verdicts.get(change), ...v });
  const ciResult = (step: string, outcome: CiOutcome, change?: { pr: number }, ignored?: IgnoredCheck[]) => {
    if (change) verdict(change.pr, { ci: outcome });
    return emit({ type: "ci.result", step, ...(change ? { pr: change.pr } : {}), outcome, fixesUsed: ciFixes, ...(ci.maxFixes !== null ? { maxFixes: ci.maxFixes } : {}), ...(ignored?.length ? { ignored } : {}) });
  };
  /**
   * The check name patterns the CI loop leaves alone (gustwork#210): the workspace's, and the
   * repository's own from `ci.ignoreChecks` in the base branch's `.gustwork/config.yml`. Read once per run.
   */
  let ciIgnored: Promise<string[]> | undefined;
  const ciIgnore = (step: string) =>
    (ciIgnored ??= (async () => {
      let own = checksConfig?.ci?.ignoreChecks;
      if (!checksConfig) {
        // No `clone` step loaded the config in this attempt (a resumed run), or it was not valid.
        const r = await exec(step, `git show ${sh(`origin/${inputs.base}:${CONFIG_FILE}`)}`, true);
        try {
          if (r.exitCode === 0) own = parseChecksConfig(r.stdout).ci?.ignoreChecks;
        } catch {
          // `loadChecks` has said so already.
        }
      }
      const patterns = [...new Set([...(ci.ignoreChecks ?? []), ...(own ?? [])])];
      if (patterns.length) await emit({ type: "log", step, message: `CI checks never waited for or fixed here: ${patterns.join(", ")}` });
      return patterns;
    })());
  /**
   * The workspace's "Mark ready when CI passes and Gustwork's review has no blocking findings":
   * takes a draft this run pushed out of draft once both hold, in this run. Anything less leaves it
   * a draft for a person to mark ready: CI that wasn't waited for, isn't configured or was left
   * failing, no review by Gustwork, a reviewer whose answer couldn't be read, or a blocking finding.
   * It never merges, and a host that refuses doesn't fail the run.
   */
  const markReadyWhenGreen = async (step: string, change: number, settled = false) => {
    if (!inputs.readyWhenGreen) return;
    const v = verdicts.get(change) ?? {};
    // A single change's CI and review are steps of their own: whichever comes last decides. A stack's step is `settled` after both.
    if (!settled && (v.ci === undefined || (v.blocking === undefined && !v.unread))) return;
    const stays = (why: string) => emit({ type: "log", step, message: `${words.sigil}${change} stays a draft: ${why}` });
    if (v.ci !== "passed") return stays(v.ci === "not_fixed" ? "CI failed and was not fixed" : "CI didn't check it");
    if (v.unread) return stays("Gustwork's review couldn't be read");
    if (v.blocking === undefined) return stays("Gustwork didn't review it");
    if (v.blocking > 0) return stays(`Gustwork's review has ${v.blocking === 1 ? "1 blocking finding" : `${v.blocking} blocking findings`}`);
    try {
      if ((await deps.forge.pullRequestStatus({ repo: inputs.repo, pr: change })).draft !== true) return;
      live();
      await deps.forge.setDraft({ repo: inputs.repo, pr: change, draft: false });
    } catch (err) {
      live();
      return emit({ type: "log", step, message: `Couldn't mark ${words.sigil}${change} ready for review: ${clip(redact(err instanceof Error ? err.message : String(err)), 300)}` });
    }
    await emit({ type: "log", step, message: `Marked ${words.sigil}${change} ready for review: CI passed and Gustwork's review has no blocking findings` });
    await emit({ type: "pr.ready", number: change });
  };
  /** The CI systems' config files in the checkout (ci.ts), or undefined when git can't say. Asked once per run. */
  let ciConfigFiles: Promise<string[] | undefined> | undefined;
  const ciConfig = (step: string) =>
    (ciConfigFiles ??= exec(step, `git ls-files -- ${CI_CONFIG_PATHSPECS.map(sh).join(" ")}`, true).then((r) => (r.exitCode === 0 ? r.stdout.split("\n").filter(Boolean) : undefined)));

  /**
   * Waits for CI on the pushed head and fixes failures, up to `maxRounds` runs of CI. Returns how
   * it ended; a failure it can't fix any more throws NeedsHuman, unless `capped` is "continue" and
   * the run's CI fix pushes (the workspace's cap) ran out: then the change goes on as it is.
   */
  const ciLoop = async (
    step: string,
    o: { maxRounds: number; fixPrompt: string; limit: AgentLimit; timeoutMinutes: number; pollSeconds: number; checks: boolean; tools: ToolSelection[]; capped?: "stop" | "continue" },
    branch: string,
    baseRef: string,
    report: (r: CiReport) => void | Promise<void> = () => {},
    /** The change CI runs for and the branch it merges into: asked about while CI is pending. */
    change?: { pr: number; base: string },
  ): Promise<CiOutcome> => {
    if (!ci.wait) {
      await emit({ type: "log", step, message: `Not waiting for CI: this workspace has "Don't wait for CI" on. The local checks ran before the push; the ${words.abbr} is marked not checked by CI` });
      await report({ state: "unchecked", outcome: "not_waited" });
      await ciResult(step, "not_waited", change);
      return "not_waited";
    }
    for (let round = 1; round <= o.maxRounds; round++) {
      let sha = (await exec(step, "git rev-parse HEAD")).stdout.trim();
      let deadline = deps.clock.now() + o.timeoutMinutes * 60_000;
      // Since when nothing (no check, status or pipeline) has reported on `sha`.
      let quietSince = deps.clock.now();
      // A poll the code host didn't answer counts as "still running" (#175): one rate limit or bad
      // gateway mustn't throw away a run whose agent, push and PR are done. Each failure in a row
      // doubles the wait; after MAX_CI_POLL_FAILURES of them a person has to look.
      let failures = 0;
      const ignore = await ciIgnore(step);
      // The branch whose rules say which checks are required: the change's base, or the one the work is compared with.
      const mergesInto = change?.base ?? baseRef.replace(/^origin\//, "");
      // Since when only required checks nothing reported for are missing (status.awaiting), and those given up on.
      let awaitingSince: number | undefined;
      let missing: string[] | undefined;
      // Since when every check that has reported is on the ignore list (status.onlyIgnored).
      let onlyIgnoredSince: number | undefined;
      // Since when the host has said that no workflow ran, or that every check was skipped (status.unchecked).
      let uncheckedSince: number | undefined;
      const poll = async (): Promise<CiStatus> => {
        try {
          const s = await deps.forge.ciStatus({ repo: inputs.repo, ref: sha, branch, base: mergesInto, ...(ignore.length ? { ignore } : {}), ...(missing ? { expectMissing: false } : {}) });
          failures = 0;
          return s;
        } catch (err) {
          live();
          // The repository itself is gone or closed to Gustwork: asking again won't change that.
          if (err instanceof RepoUnreachable) throw err;
          const why = err instanceof Error ? err.message : String(err);
          if (++failures >= MAX_CI_POLL_FAILURES) {
            throw new NeedsHuman(`Couldn't read the CI status from the code host, ${failures} times in a row. CI may still be running. The last answer:\n${tail(why, 2000)}`);
          }
          await emit({ type: "log", step, message: `Couldn't read the CI status (try ${failures} of ${MAX_CI_POLL_FAILURES}), trying again: ${clip(why, 300)}` });
          return { state: "pending", failures: "" };
        }
      };
      let status = await poll();
      const named = (names: string[]) => (names.length ? ` (${names.slice(0, 8).join(", ")}${names.length > 8 ? `, ${names.length - 8} more` : ""})` : "");
      /** Ends the wait without a verdict, and says why. `gone`: required checks that never reported. */
      const goOnUnchecked = async (outcome: UncheckedOutcome, why: string, gone: string[] = []) => {
        await emit({ type: "log", step, message: `${why}. Moving on; the ${words.abbr} is marked not checked by CI` });
        const left = [...(status.ignored ?? []), ...gone.map((name) => ({ name, state: "pending" as const, why: "missing" as const }))];
        const ignored = left.length ? left.slice(0, MAX_IGNORED_REPORTED) : undefined;
        if (ignored) await emit({ type: "log", step, message: `Left out of CI round ${round}: ${describeIgnored(left, 30)}` });
        await report({ state: "unchecked", outcome });
        await ciResult(step, outcome, change, ignored);
        return outcome;
      };
      let polls = 0;
      while (status.state === "pending") {
        if (change && polls++ % MERGEABLE_EVERY_POLLS === 0 && (await updateFromBase(step, change, branch))) {
          // CI judges the merge now, with a full timeout of its own.
          sha = (await exec(step, "git rev-parse HEAD")).stdout.trim();
          awaitingSince = missing = onlyIgnoredSince = uncheckedSince = undefined;
          deadline = deps.clock.now() + o.timeoutMinutes * 60_000;
          quietSince = deps.clock.now();
        }
        // A poll that failed (failures > 0) says nothing either way about CI: only a real answer
        // ends the "no CI" grace window (something reported) or closes it (still nothing).
        if (failures > 0) {
          // Keep quietSince: the code host didn't answer.
        } else if (!status.none) quietSince = Infinity;
        else if (status.stalled && deps.clock.now() - quietSince >= NO_CI_GRACE_MINUTES * 60_000) {
          // The code host says nothing will report until a person does something: say what, now.
          throw new NeedsHuman(`CI won't start on its own. ${status.stalled}`);
        } else if (deps.clock.now() - quietSince >= NO_CI_GRACE_MINUTES * 60_000 && (await ciConfig(step))?.length === 0) {
          // Nothing reported for minutes and nothing configured: waiting out the timeout would only hold the sandbox.
          await emit({ type: "log", step, message: `No CI configured for this repository: nothing reported on ${sha.slice(0, 7)} within ${NO_CI_GRACE_MINUTES} minutes and no CI config file was found. Moving on; the ${words.abbr} is marked not checked by CI` });
          await report({ state: "unchecked", outcome: "no_ci" });
          await ciResult(step, "no_ci", change);
          return "no_ci";
        } else if (!status.onlyIgnored && deps.clock.now() - quietSince >= OTHER_CI_GRACE_MINUTES * 60_000) {
          // Another system's config is there, but that system never said it started: most likely it isn't connected.
          // The host must have nothing to come either: no config of its own CI, or its word that nothing ran.
          const files = (await ciConfig(step)) ?? [];
          const others = files.filter((f) => !isHostCiConfig(deps.forge.kind, f));
          if (others.length && (others.length === files.length || status.unchecked === "not_run")) {
            const required = (status.list ?? []).map((c) => c.name).filter((name) => !ignoresCheck(ignore, name));
            return goOnUnchecked("not_run", `Nothing reported on ${sha.slice(0, 7)} within ${OTHER_CI_GRACE_MINUTES} minutes, though the repository has ${others.slice(0, 3).join(", ")}: that CI is most likely not connected to it`, required);
          }
        }
        if (!status.unchecked || failures > 0) {
          if (failures === 0) uncheckedSince = undefined;
        } else if (status.unchecked === "skipped") {
          // Not at once: a check from elsewhere may be on its way. One the run gave up on has had its time.
          if (missing || deps.clock.now() - (uncheckedSince ??= deps.clock.now()) >= NO_CI_GRACE_MINUTES * 60_000) {
            const which = named((status.list ?? []).filter((c) => c.skipped).map((c) => c.name));
            return goOnUnchecked("skipped", `Every check that counts on ${sha.slice(0, 7)} was skipped${which}, as jobs that leave out drafts are: nothing was tested`, missing);
          }
        } else {
          // Nothing reported at all, so what is listed are the checks the base branch requires: those get their longer wait.
          const required = (status.list ?? []).map((c) => c.name).filter((name) => !ignoresCheck(ignore, name));
          const minutes = required.length ? REQUIRED_CHECK_GRACE_MINUTES : NO_CI_GRACE_MINUTES;
          const over = deps.clock.now() - (uncheckedSince ??= deps.clock.now()) >= minutes * 60_000;
          // The host speaks for its own CI only: with another system's config in the repository, a check may still come from there.
          if (over && (await ciConfig(step))?.every((f) => isHostCiConfig(deps.forge.kind, f))) {
            const merge = required.length ? `. ${mergesInto} requires ${required.join(", ")}, so the ${words.abbr} can't merge until ${required.length === 1 ? "it reports" : "they report"}` : "";
            return goOnUnchecked("not_run", `No ${words.ciRun} ran for ${sha.slice(0, 7)} within ${minutes} minutes: this repository's ${words.ciRun}s leave this ${words.abbr} out, by branch, path or event, or are turned off${merge}`, required);
          }
        }
        if (!status.onlyIgnored || failures > 0) {
          if (failures === 0) onlyIgnoredSince = undefined;
        } else if (missing || deps.clock.now() - (onlyIgnoredSince ??= deps.clock.now()) >= REQUIRED_CHECK_GRACE_MINUTES * 60_000) {
          // Checks reported, none of them counts, and nothing that counts is coming: the required
          // checks were given up on already, or none turned up in the same grace period. Without
          // this exit the wait would run to the timeout with nothing to wait for.
          const which = named((status.list ?? []).map((c) => c.name));
          return goOnUnchecked("only_ignored", `Every check that reported on ${sha.slice(0, 7)} is on the ignore list${which}${missing ? "" : `, and no other check turned up within ${REQUIRED_CHECK_GRACE_MINUTES} minutes`}: nothing is left to judge CI by`, missing);
        }
        if (!status.awaiting?.length || failures > 0) {
          if (failures === 0) awaitingSince = undefined;
        } else if (deps.clock.now() - (awaitingSince ??= deps.clock.now()) >= REQUIRED_CHECK_GRACE_MINUTES * 60_000 && !status.mayStillCome) {
          // Listed as required, but no job for it was ever queued for this commit: judge by what did report.
          missing = status.awaiting;
          const gone = new Set(missing);
          // No required check reported at all: the checks that did report are all there is, and every one counts (judgeCi).
          const noneRequired = status.list !== undefined && !status.list.some((c) => c.required && !gone.has(c.name));
          await emit({
            type: "log",
            step,
            message: `${mergesInto} requires ${missing.length === 1 ? `the check ${missing[0]}` : `the checks ${missing.join(", ")}`}, but nothing reported for ${missing.length === 1 ? "it" : "them"} on ${sha.slice(0, 7)} within ${REQUIRED_CHECK_GRACE_MINUTES} minutes of ${noneRequired ? "other checks reporting" : "the other checks passing"}. Going on without ${missing.length === 1 ? "it" : "them"}${noneRequired ? ", by every check that did report" : ""}; the ${words.abbr} can't merge until ${missing.length === 1 ? "it reports" : "they report"}`,
          });
          status = await poll();
          continue;
        }
        if (deps.clock.now() > deadline) throw new NeedsHuman(`CI did not finish within ${o.timeoutMinutes} minutes`);
        await sleep(o.pollSeconds * 1000 * 2 ** Math.max(0, failures - 1));
        live();
        const taken = await pauseForTakeover(step);
        if (taken.length) {
          // The person may have changed or pushed code: publish what they left and judge that commit instead.
          await commitAndPush(step, `gustwork: changes made by ${taken.map((t) => t.by).join(", ")} while in control`, branch);
          sha = (await exec(step, "git rev-parse HEAD")).stdout.trim();
          awaitingSince = missing = onlyIgnoredSince = uncheckedSince = undefined;
          deadline = deps.clock.now() + o.timeoutMinutes * 60_000;
          quietSince = deps.clock.now();
        }
        status = await poll();
      }
      await emit({ type: "log", step, message: `CI round ${round}: ${status.state}` });
      // Checks that failed or are still running and don't decide this: not required by the base branch, or on an ignore list.
      const left = [...(status.ignored ?? []), ...(missing ?? []).map((name) => ({ name, state: "pending" as const, why: "missing" as const }))];
      const ignored = left.length ? left.slice(0, MAX_IGNORED_REPORTED) : undefined;
      if (ignored) await emit({ type: "log", step, message: `Left out of CI round ${round}: ${describeIgnored(left, 30)}` });
      if (status.state === "success") {
        await report({ state: "passed", checks: status.checks, ignored });
        await ciResult(step, "passed", change, ignored);
        return "passed";
      }
      if (status.cancelled) {
        // CI stops working on a commit once a newer one is pushed. That one is then the commit to judge, and this no round.
        await takeInRemoteCommits(step, branch);
        const head = (await exec(step, "git rev-parse HEAD")).stdout.trim();
        if (head !== sha) {
          await emit({ type: "log", step, message: `CI on ${sha.slice(0, 7)} was cancelled because ${branch} has a newer commit; waiting for CI on ${head.slice(0, 7)}` });
          round--;
          continue;
        }
      }
      if (round === o.maxRounds) throw new NeedsHuman(`CI still failing after ${o.maxRounds} rounds:\n${tail(status.failures, 4000)}`);
      if (ci.maxFixes !== null && ciFixes >= ci.maxFixes) {
        const why =
          ci.maxFixes === 0
            ? "this workspace doesn't let runs push CI fixes"
            : `this run already made ${ci.maxFixes === 1 ? "the 1 CI fix push" : `all ${ci.maxFixes} CI fix pushes`} the workspace allows`;
        if (o.capped !== "continue") throw new NeedsHuman(`CI failed, and ${why}:\n${tail(status.failures, 4000)}`);
        await emit({ type: "log", step, message: `CI failed and was not fixed: ${why}. The ${words.abbr} goes on to review as it is` });
        await report({ state: "not_fixed", checks: status.checks, why });
        await ciResult(step, "not_fixed", change, ignored);
        return "not_fixed";
      }
      await report({ state: "failed", round, maxRounds: o.maxRounds, checks: status.checks });
      ciFixes++;
      vars.ci_failures = status.failures;
      await inPhase(`CI round ${round}`, () => runAgent(step, o.fixPrompt, o.limit, branch, o.tools));
      if (o.checks) await localChecks(step, { baseRef, fixPrompt: "@agents/fix-checks.md", limit: o.limit, branch });
      await commitAndPush(step, `gustwork: fix CI (round ${round})`, branch);
      await report({ state: "running" });
    }
    // The last round returns or throws above.
    throw new Error(`[${step}] CI loop ran out of rounds`);
  };

  /**
   * A review queued for one commit reviews that commit, even when more were pushed before
   * the run fetched the pull request: those get their own review (`since` this one).
   */
  const checkoutReviewedCommit = async (step: string, target: { number: number; own?: boolean }) => {
    // A pull request this run opened is reviewed as the run built it: its branch is checked out already.
    if (changeRefIsMerge(deps.forge.kind)) return target.own ? undefined : checkoutMergeHostHead(step, target.number);
    const sha = inputs.headSha;
    if (!sha || !COMMIT_ID.test(sha)) return;
    if ((await exec(step, "git rev-parse HEAD", true)).stdout.trim() === sha) return;
    if ((await exec(step, `git checkout -q ${sha}`, true)).exitCode === 0) {
      await emit({ type: "log", step, message: `The ${words.change} moved on; reviewing commit ${sha.slice(0, 7)}, which this review was queued for` });
    } else {
      await emit({ type: "log", step, message: `Commit ${sha.slice(0, 7)} is no longer part of this ${words.change}; reviewing its current head` });
    }
  };

  /**
   * Azure DevOps serves a pull request only as a merge into its target (`changeRef`), written
   * asynchronously after each push and never while the pull request conflicts. That ref may be
   * stale or missing (`fetch-pr` then tolerates the failure), so its second parent is not trusted:
   * the queued commit (or, without one, the head the host reports) is fetched by id and checked out.
   * When that commit is gone, the host's current head is reviewed; when no head can be checked out
   * the run fails, rather than reviewing some other commit under the queued one's name.
   */
  const checkoutMergeHostHead = async (step: string, pr: number) => {
    const here = async (sha: string) => {
      if ((await exec(step, "git rev-parse HEAD", true)).stdout.trim() === sha) return true;
      await exec(step, `git cat-file -e ${sha}^{commit} 2>/dev/null || git fetch -q --depth 200 origin ${sha}`, true);
      return (await exec(step, `git checkout -q ${sha}`, true)).exitCode === 0;
    };
    const queued = inputs.headSha && COMMIT_ID.test(inputs.headSha) ? inputs.headSha : undefined;
    if (queued && (await here(queued))) return;
    const current = (await deps.forge.pullRequestStatus({ repo: inputs.repo, pr })).headSha;
    if (!COMMIT_ID.test(current) || !(await here(current))) {
      throw new Error(`[${step}] Couldn't fetch the head commit of ${words.change} ${pr}${COMMIT_ID.test(current) ? ` (${current.slice(0, 7)})` : ""}`);
    }
    if (queued) await emit({ type: "log", step, message: `Commit ${queued.slice(0, 7)} is no longer part of this ${words.change}; reviewing its current head` });
  };

  /**
   * Whether a re-review may cover only `since..HEAD`. Not after a force-push dropped `since`,
   * and not when the push merged the base branch in ("Update branch"): `since..HEAD` would then
   * hold everything that landed on the base in between, none of it this pull request's work.
   * Expects `origin/<base>` to be fetched. When in doubt, the whole pull request is reviewed.
   */
  const incrementalFrom = async (step: string, since: string, base: string): Promise<boolean> => {
    const full = async (why: string) => {
      await emit({ type: "log", step, message: `${why}; reviewing all of it` });
      return false;
    };
    if (!COMMIT_ID.test(since) || (await exec(step, `git merge-base --is-ancestor ${since} HEAD`, true)).exitCode !== 0) {
      return full(`Commit ${since.slice(0, 7)} is no longer part of this ${words.change}`);
    }
    const origin = sh(`origin/${base}`);
    const [before, now] = [await exec(step, `git merge-base ${since} ${origin}`, true), await exec(step, `git merge-base HEAD ${origin}`, true)];
    if (before.exitCode !== 0 || now.exitCode !== 0 || !before.stdout.trim()) return full(`Could not tell which commits of ${base} this ${words.change} already had`);
    if (before.stdout.trim() !== now.stdout.trim()) return full(`The push since ${since.slice(0, 7)} merged ${base} into this ${words.change}`);
    return true;
  };

  /**
   * Follow-up on a re-review: asks the model, once, which of Gustwork's own open findings in the
   * files the new commits changed are fixed. Each fixed one gets a short reply in Gustwork's own
   * words and, where the host can, its thread is resolved. Only threads Gustwork started are read
   * (`own`): a thread a person opened is never answered or resolved here. Nothing in it fails the
   * review: a finding that could not be followed up on stays open, as before. Resolves with how
   * many findings were marked fixed (`unmarked`: fixed without a thread to say so in), and with the fingerprints of the fixed ones among `round`'s:
   * the blocking findings of a fix round, asked about wherever they are and first. `roundOnly`
   * leaves every other finding alone.
   */
  const followUp = async (step: string, pr: number, diff: string, head: string | undefined, round: readonly BlockingFinding[] = [], roundOnly = false): Promise<FollowedUp> => {
    const none = NOT_FOLLOWED_UP;
    const problem = async (what: string, err: unknown) => {
      live(); // a stopped run stops here too
      await emit({ type: "log", step, message: `${what}: ${clip(redact(err instanceof Error ? err.message : String(err)), 300)}` });
    };
    const resolve = deps.forge.resolvesThreads && deps.forge.resolveThread ? deps.forge.resolveThread.bind(deps.forge) : undefined;
    const where = (t: Pick<ReviewThread, "path" | "line">) => `${t.path}${t.line ? `:${t.line}` : ""}`;
    let threads: ReviewThread[] = [];
    try {
      threads = await deps.forge.reviewThreads({ repo: inputs.repo, pr, own: true });
    } catch (err) {
      await problem("Couldn't read the earlier findings to follow up on", err);
      // A fix round's own findings are known without the host.
      if (!round.length) return none;
    }
    const mine = roundToFollowUp(round, threads);
    const others = roundOnly ? [] : findingsToFollowUp(threads, diff).filter((t) => !mine.some((m) => m.thread?.id === t.id));
    const open: FollowUpItem[] = [...mine, ...others.map((thread) => ({ path: thread.path, line: thread.line, body: thread.body, thread }))].slice(0, FOLLOW_UP_LIMITS.findings);
    const unresolved = resolve && !roundOnly ? threadsToResolve(threads) : [];
    // Findings an earlier review answered as fixed while the host refused the resolve: only the resolve is tried again.
    for (const thread of unresolved) {
      live();
      try {
        await resolve!({ repo: inputs.repo, pr, thread: thread.id });
      } catch (err) {
        await problem(`Still couldn't resolve the fixed finding on ${where(thread)}`, err);
      }
    }
    if (!open.length) return none;
    live();
    let fixed: number[];
    try {
      const out = await inPhase("follow-up on earlier findings", () =>
        deps.chat.complete({ model, system: `${FOLLOW_UP_SYSTEM}\n\n${UNTRUSTED_NOTICE}`, user: followUpUser(open, clipDiff(diff)) }),
      );
      fixed = parseFollowUp(out, open.length);
    } catch (err) {
      await problem("Couldn't ask whether the earlier findings are fixed", err);
      return none;
    }
    let marked = 0;
    let unmarked = 0;
    for (const i of fixed) {
      const { thread } = open[i]!;
      live();
      // No thread to answer: the finding was only in the review's summary.
      if (!thread) {
        unmarked++;
        continue;
      }
      // Resolve first: a refused resolve is then written into the reply, and a later review tries it again.
      let resolvePending = false;
      if (resolve) {
        try {
          await resolve({ repo: inputs.repo, pr, thread: thread.id });
        } catch (err) {
          resolvePending = true;
          await problem(`Couldn't resolve the fixed finding on ${where(thread)}; the next review tries again`, err);
        }
      }
      try {
        await deps.forge.replyToReviewThread({ repo: inputs.repo, pr, thread: thread.id, body: fixedReply(head, { resolvePending }) });
        marked++;
      } catch (err) {
        await problem(`Couldn't mark the finding on ${where(thread)} as fixed`, err);
      }
    }
    await emit({
      type: "log",
      step,
      message: `Follow-up on ${words.sigil}${pr}: ${marked + unmarked} of ${open.length} earlier ${open.length === 1 ? "finding" : "findings"}${round.length ? "" : " in the changed files"} ${marked + unmarked === 1 ? "is" : "are"} fixed${marked && !deps.forge.resolvesThreads ? ` (${words.name} threads are left for a person to resolve)` : ""}`,
    });
    return { marked, unmarked, fixed: new Set(fixed.flatMap((i) => open[i]!.fingerprint ?? [])) };
  };

  /**
   * Runs each reviewer over the diff and posts one GitHub review: a summary plus
   * line comments with a severity. Findings an earlier review already posted are skipped.
   * With `since`, only the commits pushed after it are reviewed (`incrementalFrom`), and
   * Gustwork's earlier findings in the files they changed are followed up on (`followUp`).
   * `round` is the fix round whose commits these are: its findings that aren't confirmed fixed still
   * count, on top of what this review finds.
   */
  const review = async (step: string, stepReviewers: string[], base: string, target?: { number: number; own?: boolean }, since?: string, round?: FixRound) => {
    const configured = inputs.review?.reviewers?.filter(Boolean) ?? [];
    const reviewers = withRequiredReviewers(stepReviewers.length && configured.length ? configured : stepReviewers, inputs.requiredReviewers);
    if (target) await checkoutReviewedCommit(step, target);
    // An explicit destination: a single-branch clone (`--branch <base>`) would otherwise only write FETCH_HEAD
    // for any other branch, such as the previous PR's in a stack, and `origin/<base>` below would not exist.
    await exec(step, fetchBaseCmd(base));
    const incremental = since ? await incrementalFrom(step, since, base) : false;
    if (!incremental) await ensureMergeBase(step, `origin/${base}`, [base]);
    const diff = (await exec(step, incremental ? `git diff ${since}..HEAD` : `git diff ${sh(`origin/${base}...HEAD`)}`, false, true)).stdout;
    if (!diff.trim()) {
      await emit({ type: "log", step, message: "Empty diff, nothing to review" });
      return "";
    }
    vars.diff = clipDiff(diff);
    const user = render(incremental ? `${REVIEW_INCREMENTAL}\n\n${REVIEW_USER}` : REVIEW_USER, fenceVars(vars));
    const results: ReviewerResult[] = [];
    for (const name of reviewers) {
      live(); // a stopped run must not spend more model tokens
      const system = `${await deps.prompts(`@reviewers/${name}.md`)}\n\n${REVIEW_FORMAT}\n\n${UNTRUSTED_NOTICE}`;
      const out = await inPhase(`reviewer ${name}`, () => deps.chat.complete({ model, system, user })).catch(incompleteAnswer);
      const result = parseReviewerOutput(name, out);
      if (result.unparsed) await emit({ type: "log", step, message: `Reviewer ${name}: ${result.unparsed}` });
      results.push(result);
    }
    if (!target) {
      const body = redact(renderReviewMessage(results));
      await emit({ type: "output", kind: "message", content: body });
      return body;
    }

    // Counted before findings an earlier review already posted are left out: they still stand.
    // A reviewer whose answer couldn't be read found nothing we know of, which is not "nothing blocking":
    // the count stands only when every reviewer was read, and there was one. It replaces an earlier review's.
    const unread = results.some((r) => r.unparsed);
    const found = blockingFindings(results, diff);
    const commitId = (await exec(step, "git rev-parse HEAD")).stdout.trim() || undefined;
    const earlier = await deps.forge.reviewHistory({ repo: inputs.repo, pr: target.number });
    // Only after a push whose commits can be told apart: a full re-review has no "new commits" to judge a fix by.
    // A fix round's findings are judged by its own commits then.
    const roundDiff = !round || incremental ? diff : round.commit ? (await exec(step, `git diff ${sh(round.before)} ${sh(round.commit)}`, true, true)).stdout : "";
    const followed = incremental || (round && roundDiff.trim()) ? await followUp(step, target.number, roundDiff, commitId, round?.findings, !incremental) : NOT_FOLLOWED_UP;
    const fixed = followed.marked + followed.unmarked;
    // This review may cover only the new commits and then says nothing about the findings before them: one that isn't confirmed fixed is open.
    const left = (round?.findings ?? []).filter((f) => !followed.fixed.has(f.fingerprint));
    const fresh = found.filter((f) => !left.some((l) => l.fingerprint === f.fingerprint));
    const open = { earlier: left.length, fresh: fresh.length };
    verdict(target.number, { blocking: results.length && !unread ? left.length + fresh.length : undefined, unread, found, open });
    // Line comments go only on lines of the diff that was reviewed: on a re-review, the new commits.
    // Bitbucket shows HTML as text, so the findings below the threshold get a heading there instead of <details>.
    const collapse = deps.forge.kind !== "bitbucket" && deps.forge.kind !== "bitbucket-dc";
    const planned = redactDeep(planReview(results, diff, earlier, { ...reviewLimits(inputs.review), collapse }), redact);
    const notes = [
      ...(incremental ? [`Covers the commits pushed since \`${since!.slice(0, 7)}\`.`] : []),
      ...(fixed ? [`${fixed} earlier ${fixed === 1 ? "finding was" : "findings were"} fixed by these commits${followed.unmarked ? "" : " and marked as fixed"}.`] : []),
      ...(left.length ? [`${left.length} earlier blocking ${left.length === 1 ? "finding is" : "findings are"} still open.`] : []),
    ];
    if (notes.length) planned.body = planned.body.replace(REVIEW_HEADING, `${REVIEW_HEADING}\n\n${notes.join(" ")}`);
    if (planned.nothingNew) {
      await emit({ type: "log", step, message: `No new findings; ${planned.alreadyPosted} already posted on #${target.number}` });
      return planned.body;
    }
    // GitHub forbids requesting changes on your own pull request.
    const event = planned.blocking && inputs.review?.requestChanges && !target.own ? "REQUEST_CHANGES" : "COMMENT";
    const comments = planned.comments.map((c) => ({ path: c.path, line: c.line, startLine: c.startLine, body: c.body }));
    live();
    try {
      await deps.forge.postReview({ repo: inputs.repo, pr: target.number, body: planned.body, event, commitId, comments });
    } catch (err) {
      if (!comments.length) throw err;
      // Usually a line GitHub does not consider part of the diff: post the findings in the body instead.
      await emit({ type: "log", step, message: `Line comments were refused, posting them in the review body: ${redact(String(err)).slice(0, 300)}` });
      await deps.forge.postReview({ repo: inputs.repo, pr: target.number, body: foldComments(planned), event, commitId });
    }
    await emit({ type: "log", step, message: `Posted review on #${target.number}: ${comments.length} line comments, ${event === "REQUEST_CHANGES" ? "changes requested" : "comment only"}` });
    // Nits don't count as issues in the review inbox.
    const lesser = results.flatMap((r) => r.findings).filter((f) => f.severity === "should_fix").length;
    const blocking = open.earlier + open.fresh;
    await emit({ type: "review.posted", number: target.number, findings: lesser + blocking, blocking, body: planned.body.slice(0, 20_000), ...(unread ? { incomplete: true } : {}) });
    return planned.body;
  };

  /** The fix round this run started last, also in an earlier attempt: there is never a second one for the same change. */
  let fixRound = resume?.fixRound;
  const roundOn = (change: number) => (fixRound?.pr === change ? fixRound : undefined);

  /**
   * The workspace's "Fix blocking findings once before asking for review" (gustwork#16), for a change
   * this run opened and has just reviewed: the agent gets the blocking findings, its fix is pushed as
   * new commits, CI runs again (`ci`), and the new commits are reviewed. One round: what is blocking
   * after it stays in the verdict, so the change stays a draft for a person.
   *
   * The round is saved (`save`) before the agent starts. A resumed run goes on after the push when the
   * branch has moved past the reviewed commit. Resolves with the last review's text when there was one.
   */
  const fixBlocking = async (
    step: string,
    o: {
      change: number;
      branch: string;
      base: string;
      baseRef: string;
      reviewers: string[];
      limit: AgentLimit;
      checks: boolean;
      tools: ToolSelection[];
      /** Waits for CI on the fix. Unset: a later step does, or the blueprint doesn't wait for it. */
      ci?: () => Promise<CiOutcome>;
      save: () => Promise<void>;
      /** Told before the agent starts. */
      starting?: (findings: number) => Promise<void>;
    },
  ): Promise<string | undefined> => {
    const head = async () => (await exec(step, "git rev-parse HEAD")).stdout.trim();
    const counted = (n: number) => `${n} blocking ${n === 1 ? "finding" : "findings"}`;
    const name = `${words.sigil}${o.change}`;
    let round = roundOn(o.change);
    if (!round) {
      const v = verdicts.get(o.change);
      if (!inputs.fixFindings || !v?.found?.length) return;
      const skipped = (why: string) => emit({ type: "log", step, message: `The ${counted(v.found!.length)} on ${name} ${v.found!.length === 1 ? "is" : "are"} left for a person: ${why}` }).then(() => undefined);
      if (v.unread) return skipped("the review is incomplete");
      if (v.ci === "not_fixed") return skipped("CI failed and was not fixed");
      const paused = await deps.budgetGate?.();
      if (paused) return skipped(`budget reached. ${paused}`);
      round = fixRound = { pr: o.change, before: await head(), findings: v.found };
      await o.save();
      await emit({ type: "fix_round.started", number: o.change, findings: round.findings.length });
    }
    const { findings } = round;
    // Until the new commits are reviewed, and when nothing was pushed, every finding stands.
    verdict(o.change, { blocking: findings.length, unread: false, open: { earlier: findings.length, fresh: 0 } });
    const finished = async (commit: string | null) => {
      const { open, unread } = verdicts.get(o.change)!;
      await emit({ type: "fix_round.finished", number: o.change, findings: findings.length, fixed: findings.length - open!.earlier, left: open!.earlier + open!.fresh, commit, ...(unread ? { incomplete: true } : {}) });
    };

    if (round.commit === undefined && (await head()) === round.before) {
      await o.starting?.(findings.length);
      Object.assign(vars, { pr_number: String(o.change), blocking_findings: renderBlockingFindings(findings) });
      await exec(step, `rm -f ${sh(REPLIES_FILE)}`, true);
      await inPhase("fix review findings", () => runAgent(step, "@agents/fix-findings.md", o.limit, o.branch, o.tools));
      delete vars.blocking_findings;
      const answers = parseReplies(await need().readFile(`${REPO_DIR}/${REPLIES_FILE}`).catch(() => ""), findings.length);
      if (o.checks) await localChecks(step, { baseRef: o.baseRef, fixPrompt: "@agents/fix-checks.md", limit: o.limit, branch: o.branch });
      // Decided before the push, which can bring in a commit a person pushed meanwhile: that one is not the agent's fix.
      await stage(step);
      const own = (await head()) !== round.before || (await exec(step, "git diff --cached --quiet", true)).exitCode !== 0;
      if (own) await commitAndPush(step, `gustwork: fix blocking review findings on ${name}`, o.branch);
      round.commit = own ? await head() : null;
      await o.save();
      await emit({ type: "log", step, message: round.commit ? `Pushed ${round.commit.slice(0, 7)} on top of ${o.branch}` : "The agent changed no code" });
      await answerFindings(step, o.change, findings, answers, round.commit);
    } else if (round.commit !== null) {
      await emit({ type: "log", step, message: `Resumed after the restart with the fix for ${name}'s blocking findings already pushed` });
      round.commit ??= await head();
    }
    if (!round.commit) return finished(null).then(() => undefined);

    await o.ci?.();
    const body = await review(step, o.reviewers, o.base, { number: o.change, own: true }, round.before, round);
    await finished(round.commit);
    return body || undefined;
  };

  /**
   * Posts what the agent said about each blocking finding in the finding's thread. After a push, a
   * finding it said nothing about is left to the follow-up, which says when it is fixed. Nothing in
   * it fails the run. A finding without a thread has its answer in the run's log.
   */
  const answerFindings = async (step: string, pr: number, findings: readonly BlockingFinding[], answers: ReadonlyMap<number, string>, pushed: string | null) => {
    const failed = async (what: string, err: unknown) => {
      live();
      await emit({ type: "log", step, message: `${what}: ${clip(redact(err instanceof Error ? err.message : String(err)), 300)}` });
    };
    let threads: ReviewThread[] = [];
    try {
      threads = await deps.forge.reviewThreads({ repo: inputs.repo, pr, own: true });
    } catch (err) {
      await failed("Couldn't read the findings' threads to answer them", err);
    }
    for (const fingerprint of new Set(findings.map((f) => f.fingerprint))) {
      const at = findings.find((f) => f.fingerprint === fingerprint)!;
      const said = [...new Set(findings.flatMap((f, i) => (f.fingerprint === fingerprint ? (answers.get(i + 1) ?? []) : [])))];
      if (!said.length && pushed) continue;
      const reply = said.length ? said.join("\n\n") : defaultReply(null);
      const thread = findingThread(fingerprint, threads);
      live();
      if (!thread) {
        await emit({ type: "log", step, message: `About ${at.file}:${at.line}, which has no thread: ${clip(redact(reply), FEEDBACK_LIMITS.reply)}` });
        continue;
      }
      try {
        await deps.forge.replyToReviewThread({ repo: inputs.repo, pr, thread: thread.id, body: plainReply(redact(reply)) });
      } catch (err) {
        await failed(`Couldn't answer the finding on ${at.file}:${at.line}`, err);
      }
    }
  };

  /**
   * The repository's own pull request conventions, read once from the base branch: `pullRequests` in
   * `.gustwork/config.yml` and the PR template. Never the agent's branch: the agent must not pick its own rules.
   */
  let conventions: Promise<PrConventions> | undefined;
  const prConventions = (step: string) => (conventions ??= loadConventions(step));
  const loadConventions = async (step: string): Promise<PrConventions> => {
    let cfg = checksConfig?.pullRequests;
    if (!checksConfig) {
      // No `clone` step loaded the config in this attempt (a resumed run), or it was not valid.
      const r = await exec(step, `git show ${sh(`origin/${inputs.base}:${CONFIG_FILE}`)}`, true);
      try {
        if (r.exitCode === 0) cfg = parseChecksConfig(r.stdout).pullRequests;
      } catch {
        // `loadChecks` has said so already.
      }
    }
    const paths = cfg?.template ? [cfg.template] : templatePaths(deps.forge.kind);
    let template = "";
    if (paths.length) {
      const refs = paths.map((path) => sh(`origin/${inputs.base}:${path}`)).join(" ");
      const r = await exec(step, `(for r in ${refs}; do if git cat-file -e "$r" 2>/dev/null; then git show "$r"; exit 0; fi; done; exit 1)`, true);
      if (r.exitCode === 0) template = r.stdout.trim().slice(0, MAX_TEMPLATE_CHARS);
    }
    return { titlePattern: cfg?.titlePattern, commitPattern: cfg?.commitPattern, labels: cfg?.labels ?? [], reviewers: cfg?.reviewers, ...(template ? { template } : {}) };
  };

  /** What the model last wrote for this change, kept so the PR that follows a push needs no second call. */
  let drafted: { head: string; text: Partial<PrText> } | undefined;

  /**
   * The title, commit message and description of a change, following the repository's conventions.
   * `fallback` is what the blueprint (or the stack) would write. Where the conventions accept it as it
   * is, it stays, and no model is asked. Otherwise the model proposes the parts that don't fit; a
   * proposal that still breaks the pattern is asked for once more, and then the fallback is used.
   * Never fails the run.
   */
  const prText = async (step: string, o: { fallback: PrText; wanted: { title: boolean; commit: boolean; body: boolean }; task: string; diff: string }): Promise<PrText> => {
    const c = await prConventions(step);
    const out = { ...o.fallback };
    let missing = unmet(c, out, o.wanted);
    if (!missing.length) return out;
    const commitPattern = c.commitPattern ?? c.titlePattern;
    const fits = (key: keyof PrText, value: string | undefined) =>
      Boolean(value) && (key === "title" ? matchesPattern(c.titlePattern, value!) : key === "commit" ? matchesPattern(commitPattern, value!.split("\n")[0] ?? "") : true);
    /** Takes the parts of `text` that fit; returns what is wrong with the rest. */
    const take = (text: Partial<PrText> | undefined) => {
      const wrong: string[] = [];
      for (const key of missing) {
        const value = key === "body" ? text?.body?.slice(0, MAX_PR_BODY_CHARS) : text?.[key];
        if (value && fits(key, value)) out[key] = value;
        else if (!value) wrong.push(`"${key}" is missing`);
        else wrong.push(`"${key}" does not match the pattern ${key === "title" ? c.titlePattern : commitPattern}: ${JSON.stringify(clip(value.split("\n")[0] ?? "", 200))}`);
      }
      missing = unmet(c, out, o.wanted).filter((key) => key !== "body" || out.body === o.fallback.body);
      return wrong;
    };
    const head = (await exec(step, "git rev-parse HEAD", true)).stdout.trim();
    if (drafted?.head === head) take(drafted.text);
    if (!missing.length) return out;
    try {
      const stat = (await exec(step, `${o.diff} --stat`, true)).stdout;
      const diff = (await exec(step, o.diff, true, true)).stdout;
      const user = [
        `The task the change was made for:\n${fence("task", clip(o.task, 4000) || "(none given)")}`,
        c.template ? `The repository's pull request template:\n${fence("template", c.template)}` : "The repository has no pull request template: write a short description of what changed and why.",
        c.titlePattern ? `The title must match this regular expression:\n${fence("title_pattern", c.titlePattern)}` : "",
        commitPattern ? `The first line of the commit message must match this regular expression:\n${fence("commit_pattern", commitPattern)}` : "",
        `Changed files:\n${fence("diffstat", clip(stat, 4000))}`,
        `The diff${diff.length > MAX_PR_TEXT_DIFF_CHARS ? " (cut short)" : ""}:\n${fence("diff", diff.slice(0, MAX_PR_TEXT_DIFF_CHARS))}`,
      ].filter(Boolean);
      let wrong: string[] = [];
      for (let attempt = 1; attempt <= 2 && missing.length; attempt++) {
        const again = wrong.length ? `\n\nYour last answer could not be used: ${wrong.join("; ")}. Answer again, with the whole JSON object.` : "";
        const answer = await inPhase("PR text", () => deps.chat.complete({ model, system: withNotice(PR_TEXT_SYSTEM), user: user.join("\n\n") + again }));
        live();
        const text = parsePrText(answer);
        if (text) drafted = { head, text };
        wrong = take(text);
        if (!text) wrong = ["it was not a JSON object"];
      }
      for (const key of missing) {
        const why = key === "body" ? "The model wrote no description from the repository's template" : `The model's ${key === "commit" ? "commit message" : "title"} did not match the repository's pattern after a second try`;
        await emit({ type: "log", step, message: `${why}; using ${JSON.stringify(clip(o.fallback[key].split("\n")[0] ?? "", 200))}` });
      }
    } catch (err) {
      live();
      await emit({ type: "log", step, message: `Couldn't write the ${words.change}'s text to the repository's conventions, so the usual text is used: ${clip(redact(err instanceof Error ? err.message : String(err)), 300)}` });
    }
    return out;
  };

  /** The line that links a PR to the issue the session started from. Only the PR that finishes the work closes it. */
  const linkIssue = (body: string, closes = true) =>
    // Azure DevOps keeps the first 4,000 characters of a description: there the line goes first, so a long one keeps it.
    inputs.issue ? withIssueLink(body, issueLink(inputs.issue, deps.forge.kind, inputs.repo, closes), deps.forge.kind === "azure-devops") : body;

  /** Above the description of a pull request into another base than the workspace's: a reviewer must not take a hotfix for release/2.4 for a change to main. */
  const baseNote = baseBranchNote(inputs.base, inputs.workspaceBase);
  const withBaseNote = (body: string) => (baseNote ? `${baseNote}\n\n${body}`.trim() : body);

  const openPr = async (step: string, o: { head: string; base: string; title: string; body: string; draft: boolean; labels?: string[]; reviewers?: string[] }) => {
    live();
    let opened: { number: number; url: string };
    let requested: string[] = [];
    try {
      const { problems, requested: took, ...pr } = await deps.forge.openPullRequest({ repo: inputs.repo, ...fromFork, ...o, title: redact(o.title), body: redact(o.body) });
      opened = pr;
      requested = took ?? [];
      for (const problem of problems ?? []) await emit({ type: "log", step, message: clip(problem, 400) });
    } catch (err) {
      // The branch has an open PR after all: the host's search had not caught up with it when `reusePr`
      // looked, or another run of this session opened it since. Go on with that one.
      if (!(err instanceof PullRequestExists)) throw err;
      await emit({ type: "log", step, message: `${words.name} already has an open ${words.change} for ${o.head}; looking for it again` });
      const found = await reusePr(step, o.head, o.base);
      if (!found) throw err;
      return { pr: found, requested };
    }
    prs.push(opened);
    pr = opened;
    ownPr = true;
    vars.pr_url = opened.url;
    await emit({ type: "pr.opened", ...opened });
    return { pr: opened, requested };
  };

  /** A PR's size, changed files and code owners. Undefined (and a log line) when they can't be read. */
  const changeFacts = async (step: string, head: string, baseRef: string) => {
    try {
      const numstat = await exec(step, `git diff --numstat ${sh(baseRef)}...HEAD`, true);
      let additions = 0;
      let deletions = 0;
      const files: string[] = [];
      for (const line of numstat.stdout.split("\n")) {
        const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
        if (!m) continue;
        additions += Number(m[1]) || 0;
        deletions += Number(m[2]) || 0;
        // Renames: "a/{old => new}/b" or "old => new".
        files.push(m[3]!.replace(/\{[^{}]* => ([^{}]*)\}/g, "$1").replace(/^.* => /, "").replace(/\/\//g, "/"));
      }
      const headSha = (await exec(step, "git rev-parse HEAD", true)).stdout.trim();
      let codeowners = "";
      for (const path of CODEOWNERS_PATHS) {
        const r = await exec(step, `git show ${sh(`origin/${inputs.base}:${path}`)}`, true);
        if (r.exitCode === 0 && r.stdout.trim()) {
          codeowners = r.stdout;
          break;
        }
      }
      const owners: OwnerShare[] = ownersOf(parseCodeowners(codeowners), files);
      return { additions, deletions, files: files.slice(0, 3000), headSha, owners };
    } catch (err) {
      live();
      await emit({ type: "log", step, message: `Couldn't collect review facts for ${head}: ${redact(err instanceof Error ? err.message : String(err)).slice(0, 300)}` });
      return undefined;
    }
  };

  /**
   * Opens the PR for `head` (or goes on with the one a continued run already has) with the repository's
   * labels, and tells the review inbox about it: its size, changed files and code owners.
   * For a reused PR the title is only this run's rendering of it (the plan or
   * the instructions may have changed since), so the inbox keeps the title the PR was opened with.
   * CODEOWNERS is read from the base branch, never the agent's branch: the agent must not pick its own reviewer.
   * Reviewers (the configured ones, or else the code owners) are asked on the host once the PR is ready:
   * now when it is not a draft, and by the worker when a draft is marked ready (the `reviewers` it is told).
   */
  const openOrReuse = async (
    step: string,
    o: { head: string; base: string; baseRef: string; title: string; body: string; draft: boolean; known?: { number: number; url: string } },
    stack = { position: 1, total: 1 },
  ) => {
    const reused = await reusePr(step, o.head, o.base, o.known);
    const facts = await changeFacts(step, o.head, o.baseRef);
    const c = await prConventions(step);
    const reviewers = reviewerNames(c.reviewers ?? facts?.owners.map((x) => x.owner) ?? []).slice(0, MAX_REQUESTED_REVIEWERS);
    const askNow = !reused && !o.draft && reviewers.length > 0;
    const fresh = reused ? undefined : await openPr(step, { head: o.head, base: o.base, title: o.title, body: o.body, draft: o.draft, labels: c.labels, reviewers: askNow ? reviewers : [] });
    const opened = reused ?? fresh!.pr;
    withoutChange = undefined;
    // Only the reviewers the host took count as asked. When it took none (the request failed, or it refused
    // every name), the request stays open and the worker's sync asks again. Nothing was asked of a branch
    // that turned out to have an open PR after all.
    const requested = fresh?.requested ?? [];
    const asked = requested.length > 0;
    if (asked) await emit({ type: "log", step, message: `Asked ${requested.join(", ")} to review ${words.sigil}${opened.number}` });
    if (facts) {
      await emit({ type: "pr.facts", ...opened, ...(reusedPrs.has(opened.number) ? { reused: true } : {}), title: redact(o.title), base: o.base, head: o.head, ...facts, stack, reviewers, ...(asked ? { reviewersRequested: true } : {}), ...(fresh ? { draft: o.draft } : {}) });
    }
    return opened;
  };

  /** Finished steps of this run, skipped ones included. */
  const completed: string[] = [];
  /** Steps a resumed run skips; the clone step narrows it when the saved agent work no longer applies. */
  let skip = stepsToSkip(bp, resume, pendingWip);
  /** Saves where the run is, so a later attempt can resume: after each step, and as a stack's PRs open and finish. */
  const saveCheckpoint = async (stack?: StackItem[]) => {
    await control.onCheckpoint?.(redactDeep({ completed: [...completed], vars: { ...vars }, pr, prs: [...prs], ...(stack ? { stack: [...stack] } : {}), ...(fixRound ? { fixRound: { ...fixRound } } : {}) }, redact));
  };

  const handlers: { [K in Step["kind"]]: (s: Extract<Step, { kind: K }>) => Promise<void> } = {
    provision: async (s) => {
      const created = await deps.sandboxes.create({ image: s.image, labels: { blueprint: bp.name } });
      if (signal?.aborted) {
        // Stopped while the sandbox was starting: nobody else will clean it up.
        await created.destroy().catch(() => {});
        throw stopReason(signal);
      }
      sandbox = created;
      const how = sandbox.warm ? " (warm, from the pool)" : "";
      await emit({ type: "log", step: s.id, message: `Sandbox ${sandbox.id.slice(0, 12)} ready${how}` });
    },

    clone: async (s) => {
      const origin = await deps.origin(inputs.repo);
      // The sandbox's own git credential (the run's proxy lease, in http.proxy) must not leave in a commit either.
      secrets.push(...[origin.url, ...Object.values(origin.gitConfig ?? {})].flatMap(urlCredentials));
      const r = await need().exec(cloneScript(origin, inputs.base, inputs.commit?.identity, inputs.clone));
      if (r.exitCode !== 0) {
        const keptOut = ipAllowListRefusal(r.stderr);
        const hint = keptOut ? ` ${keptOut}` : inputs.clone?.partial !== false && /filter/i.test(r.stderr) ? " If this code host's git server refuses partial clones, turn off \"Download file contents on demand\" in the workspace's settings." : "";
        throw new Error(`[${s.id}] clone failed: ${tail(r.stderr)}${hint}`);
      }
      if (workspacePaths.length) await emit({ type: "log", step: s.id, message: `Checked out ${workspacePaths.join(", ")} and the repository root's files; the rest of the repository is not on disk` });
      if (r.stdout.includes(WARM_MARKER)) {
        await emit({ type: "log", step: s.id, message: `Repo snapshot found: fetched only the commits since it was taken` });
      }
      if (inputs.headRepo) {
        // Through the same gateway as origin: it lets the run push there, and only fetch `repo`.
        const fork = await deps.origin(inputs.headRepo);
        secrets.push(...urlCredentials(fork.url));
        await exec(s.id, `{ git remote remove ${FORK_REMOTE} 2>/dev/null || true; } && git remote add ${FORK_REMOTE} ${sh(fork.url)}`);
        await emit({ type: "log", step: s.id, message: `Branches are pushed to the fork ${inputs.headRepo}; ${words.changes} are opened in ${inputs.repo}` });
      }
      if (s.createBranch) {
        if (!inputs.branch) throw new Error(`[${s.id}] createBranch needs a branch input`);
        // Continue an existing branch (for example after answering the agent's question).
        const remote = await exec(s.id, `git ls-remote --exit-code --heads ${headRemote} ${sh(inputs.branch)}`, true);
        if (remote.exitCode === 0) {
          await exec(s.id, `git fetch -q --depth 50 ${headRemote} ${sh(`+refs/heads/${inputs.branch}:refs/heads/${inputs.branch}`)} && git checkout -q ${sh(inputs.branch)}`);
          await emit({ type: "log", step: s.id, message: `Continuing existing branch ${inputs.branch}` });
          // The base may have moved on by more than the clone's depth since the branch was cut.
          await ensureMergeBase(s.id, `origin/${inputs.base}`, [inputs.base, inputs.branch]);
          await seeEarlierWork(s.id, `origin/${inputs.base}`);
        } else {
          await exec(s.id, `git checkout -q -b ${sh(inputs.branch)}`);
        }
      }
      // Submodules in the repositories the workspace allows, and Git LFS files (gustwork#208). After the branch
      // is checked out: a branch that is being continued may pin its submodules to other commits than the base.
      try {
        await finishCheckout((cmd) => need().exec(cmd, { cwd: REPO_DIR, signal }), inputs.repo, origin, inputs.clone ?? {}, (message) => emit({ type: "log", step: s.id, message }));
      } catch (err) {
        throw new Error(`[${s.id}] ${err instanceof Error ? err.message : String(err)}`);
      }
      await loadChecks(s.id);
      anchor = await headCommit(s.id);
      // A resumed run: the agent's unpushed work from before the restart goes back on the fresh checkout.
      // A stack's goes back on its PR's branch instead, once the stack gets there, and so does an `address` step's.
      const kind = bp.steps.find((x) => x.id === pendingWip?.step)?.kind;
      if (pendingWip && kind === "agent" && !(await restoreWip(s.id, pendingWip, inputs.branch))) {
        // The agent steps that work covered must run again.
        skip = stepsToSkip(bp, resume);
      }
    },

    agent: async (s) => {
      let content = await runAgent(s.id, s.prompt, workLimit(s), inputs.branch, s.tools, {});
      if (s.output?.from.startsWith("file:")) {
        const file = s.output.from.slice(5);
        const what = s.output.kind === "plan" ? "plan" : "answer";
        if ((await exec(s.id, `test -s ${sh(file)}`, true)).exitCode === 1) {
          throw new Error(
            `[${s.id}] The agent finished without writing its ${what} to ${file}. ` +
              (content ? `It said this instead. If it asks something, answer that and ask for the ${what} again:\n${clip(redact(content), 4000)}` : `It didn't say why: ask for the ${what} again.`),
          );
        }
        content = (await need().readFile(`${REPO_DIR}/${file}`)).trim();
      }
      vars[s.id] = content;
      if (s.output) await emit({ type: "output", kind: s.output.kind, content });
    },

    docs: async (s) => {
      vars[s.id] = vars.docs = "No connected docs matched.";
      if (!deps.docs) {
        vars[s.id] = vars.docs = "No docs sources are connected to this workspace.";
        await emit({ type: "log", step: s.id, message: "No docs sources are connected to this workspace" });
        return;
      }
      const hits = await deps.docs.search(render(s.query, vars), s.limit);
      const lines: string[] = [];
      let budget = MAX_DOCS_CHARS;
      for (const [i, hit] of hits.entries()) {
        const body = hit.content.slice(0, Math.min(MAX_DOC_PAGE_CHARS, budget));
        if (!body) break;
        budget -= body.length;
        const file = `${DOCS_DIR}/${docFileName(i, hit.title)}`;
        const cut = body.length < hit.content.length ? "\n\n[page truncated]" : "";
        const from = `${hit.source}, ${DOC_SOURCE_LABELS[hit.kind] ?? hit.kind}`;
        await need().writeFile(`${REPO_DIR}/${file}`, `Title: ${hit.title}\nSource: ${from}\nURL: ${hit.url}\n\n${body}${cut}\n`);
        lines.push(`- "${hit.title}" (${from}), cite as ${hit.url}, read it in \`${file}\``);
      }
      if (lines.length) vars[s.id] = vars.docs = lines.join("\n");
      await emit({
        type: "log",
        step: s.id,
        message: lines.length
          ? `Found ${lines.length} docs ${lines.length === 1 ? "page" : "pages"}\n${hits
              .slice(0, lines.length)
              .map((h) => `${h.title} (${h.source}, ${DOC_SOURCE_LABELS[h.kind] ?? h.kind}): ${h.url}`)
              .join("\n")}`
          : "No connected docs matched",
      });
    },

    run: async (s) => {
      // Values are shell-quoted: a branch name or plan must never become shell syntax.
      const quoted = Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, sh(v)]));
      const cmd = render(s.cmd, quoted);
      const r = await execInterruptible(s.id, cmd);
      if (r.exitCode !== 0 && !s.allowFail) throw new Error(`[${s.id}] command failed (${r.exitCode}): ${cmd}\n${tail(r.stderr || r.stdout)}`);
      vars[s.id] = r.stdout.trim();
      const out = (r.stdout || r.stderr).trim();
      if (out) await emit({ type: "log", step: s.id, message: tail(out, 2000) });
    },

    checks: async (s) => localChecks(s.id, { baseRef: `origin/${inputs.base}`, fixPrompt: s.fixPrompt, limit: fixLimit(s), branch: inputs.branch }),

    test_map: async (s) => {
      const cfg = checksConfig?.tests;
      if (!cfg?.map) {
        await emit({ type: "log", step: s.id, message: `${CONFIG_FILE} on ${inputs.base} sets no tests.map, so there is no coverage map to build` });
        return;
      }
      if (!deps.testMaps) throw new Error(`[${s.id}] this worker has nowhere to store coverage maps`);
      const path = `${REPO_DIR}/${TEST_MAP_FILE}`;
      await exec(s.id, `mkdir -p ${sh(SCRATCH_DIR)} && rm -f ${sh(TEST_MAP_FILE)}`);
      await emit({ type: "log", step: s.id, message: `Building the coverage map: ${cfg.map}` });
      const r = await execCheck(s.id, { run: cfg.map, timeoutSeconds: cfg.mapTimeoutSeconds }, { GUSTWORK_TEST_MAP_PATH: path, GUSTWORK_BASE: `origin/${inputs.base}` });
      if (!r.ok) throw new Error(`[${s.id}] tests.map ${r.timedOut ? `timed out after ${cfg.mapTimeoutSeconds}s` : `failed (exit ${r.exitCode})`}\n${r.output}`);
      const text = await need()
        .readFile(path)
        .catch(() => {
          throw new Error(`[${s.id}] tests.map finished but wrote nothing to $GUSTWORK_TEST_MAP_PATH (${TEST_MAP_FILE})`);
        });
      let map;
      try {
        map = parseTestMap(text);
      } catch (err) {
        throw new Error(`[${s.id}] ${TEST_MAP_FILE} is not a valid coverage map:\n${tail(err instanceof Error ? err.message : String(err), 1500)}`);
      }
      const commit = (await exec(s.id, "git rev-parse HEAD")).stdout.trim();
      await deps.testMaps.save({ repo: inputs.repo, commit, map, source: "job" });
      const tests = Object.keys(map.tests).length;
      await emit({ type: "tests.mapped", step: s.id, commit, tests, files: map.files.length });
    },

    push: async (s) => {
      const message = render(s.message, vars);
      // Staged first, so the model sees what the commit will hold.
      await stage(s.id);
      const at = bp.steps.indexOf(s);
      const opensNext = bp.steps.slice(at + 1).find((x) => x.kind === "push" || x.kind === "open_pr")?.kind === "open_pr";
      if (opensNext && (await nothingToPush(s.id, `origin/${inputs.base}`))) {
        // Seen before the push, so the code host gets no branch that only points at the base, and isn't asked for a PR it refuses.
        const agent = bp.steps.slice(0, at).findLast((x) => x.kind === "agent");
        const said = agent && vars[agent.id]?.trim();
        throw new Error(
          `[${s.id}] The agent changed nothing, so there is no ${words.change} to open.` +
            (fromPlan ? " If something still has to change, say so in the plan and hand it off again." : "") +
            (said ? ` What it said:\n${clip(redact(said), 4000)}` : ""),
        );
      }
      const text = await prText(s.id, {
        fallback: { title: message.split("\n")[0] ?? "", commit: message, body: "" },
        wanted: { title: false, commit: true, body: false },
        task: inputs.instructions || inputs.plan || "",
        diff: `git diff --cached ${sh(`origin/${inputs.base}`)}`,
      });
      // The commit moves HEAD: what the model wrote for this change stays with it, so `open_pr` asks no second time
      // and the PR's title is the one written alongside the commit message.
      const draftedAt = drafted && (await exec(s.id, "git rev-parse HEAD", true)).stdout.trim();
      await commitAndPush(s.id, text.commit);
      if (opensNext) withoutChange = inputs.branch;
      if (drafted && drafted.head === draftedAt) drafted.head = (await exec(s.id, "git rev-parse HEAD", true)).stdout.trim();
    },

    open_pr: async (s) => {
      if (!inputs.branch) throw new Error(`[${s.id}] no work branch set`);
      const baseRef = `origin/${inputs.base}`;
      // One line whatever the blueprint puts in it: `{{instructions}}` can be several, with a question and its answer.
      const fallback = { title: oneLineTitle(redact(render(s.title, vars))) || title, commit: "", body: render(s.body, vars) };
      const text = await prText(s.id, { fallback, wanted: { title: true, commit: false, body: true }, task: inputs.instructions || inputs.plan || fallback.body, diff: `git diff ${sh(`${baseRef}...HEAD`)}` });
      // A continued run (an answered question, a retried step) pushes to the same branch, whose PR is already open.
      await openOrReuse(s.id, { head: inputs.branch, base: inputs.base, baseRef, title: text.title, body: linkIssue(withBaseNote(text.body)), draft: s.draft });
    },

    ci_loop: async (s) => {
      if (!inputs.branch) throw new Error(`[${s.id}] no work branch set`);
      await ciLoop(s.id, { ...s, limit: fixLimit(s) }, inputs.branch, `origin/${inputs.base}`, undefined, pr ? { pr: pr.number, base: inputs.base } : undefined);
      if (pr && ownPr) await markReadyWhenGreen(s.id, pr.number);
    },

    stack: async (s) => {
      if (!inputs.branch) throw new Error(`[${s.id}] no work branch set`);
      const whole = parsePrStack(inputs.plan ?? "");
      // One change across repositories: this run implements the steps for its own, other runs the rest.
      const stack = inputs.steps ? whole.filter((p) => inputs.steps!.includes(p.number)) : whole;
      if (inputs.steps && !stack.length) throw new Error(`[${s.id}] the plan has none of this run's steps (${inputs.steps.join(", ")})`);
      const items: StackedPr[] = stack.length ? stack : [{ number: 1, title, body: inputs.plan ?? "" }];
      // A hand-off checks this first (apps/web/lib/work.ts); a stack started from an issue, or one that grew a step, is stopped here before any work is paid for.
      const fromForkProblem = inputs.headRepo ? forkStackProblem({ repo: inputs.repo, pushFork: inputs.headRepo }, items.length, words) : null;
      if (fromForkProblem) throw new NeedsHuman(fromForkProblem);
      // Whether step `i` finishes the work: the last one here, unless a later repository of the change still has steps.
      const finishes = (i: number) => i === items.length - 1 && inputs.closesIssue !== false;
      const acrossRepos = inputs.changeRepos && inputs.changeRepos.length > 1 ? `\n\n${changeNote(inputs.changeRepos, inputs.related ?? [], words)}` : "";
      // A continued stack (after a question, a retry or a plan change) starts from the states the last run left;
      // a resumed one from those its interrupted attempt saved.
      const prior = new Map([...(inputs.stack ?? []), ...(resume?.stack ?? [])].map((p) => [p.number, p]));
      /**
       * PRs an interrupted attempt of this run had itself pushed and opened: a resume picks them up at CI.
       * Not a PR carried in from `inputs.stack` (a retry, an answered question): `pushed` is set only by the
       * attempt that pushed, and `states` below drops it from every item whose work is done again.
       */
      const openedBefore = new Set((resume?.stack ?? []).filter((p) => p.pr && p.pushed && !CARRIED_STACK_STATES.includes(p.state)).map((p) => p.number));
      // Every PR's state, sent whole on each change so the UI can show the stack before any PR exists.
      const states: StackItem[] = items.map((item, i) => {
        const branch = `${inputs.branch}/pr-${item.number}`;
        const before = prior.get(item.number);
        const fresh: StackItem = { position: i + 1, total: items.length, number: item.number, title: item.title, branch, state: "waiting" };
        if (!before || before.branch !== branch) return fresh;
        if (CARRIED_STACK_STATES.includes(before.state)) return { ...before, ...fresh, state: before.state };
        // Started before: keep its PR so the retry reuses it, but do the work again.
        return before.pr ? { ...fresh, pr: before.pr } : fresh;
      });
      const update = async (i: number, patch: Partial<StackItem>) => {
        const next = { ...states[i]!, ...patch };
        for (const k of Object.keys(next) as (keyof StackItem)[]) if (next[k] === undefined) delete next[k];
        states[i] = next;
        await emit({ type: "stack.item", ...next });
        // Once a PR is open or done, a run resumed after a restart keeps it (planRecovery).
        if (next.pr || CARRIED_STACK_STATES.includes(next.state)) await saveCheckpoint(states);
      };
      for (const i of states.keys()) await update(i, {});
      const carried = states.filter((x) => CARRIED_STACK_STATES.includes(x.state)).length;
      if (carried) await emit({ type: "log", step: s.id, message: `Continuing the stack: keeping ${carried} of ${items.length} ${items.length === 1 ? "step" : "steps"} as they are` });

      /** Fetches a step's branch from the remote into a local branch of the same name. False if it isn't there. */
      const fetchBranch = async (branch: string) => {
        const exists = await exec(s.id, `git ls-remote --exit-code --heads ${headRemote} ${sh(branch)}`, true);
        if (exists.exitCode !== 0) return false;
        await exec(s.id, `git fetch -q --depth 50 ${headRemote} ${sh(`+refs/heads/${branch}:refs/heads/${branch}`)}`);
        return true;
      };

      /**
       * Moves a step an earlier run left unfinished onto `baseRef`, when the steps below it were merged or
       * restacked since. No restack did: that moves pull requests, and this step has none yet. Its own
       * commits are those after the one it was made on (`STACKED_ON`); without this its pull request would
       * show the old commits of the steps below too.
       */
      const moveUnfinished = async (position: number, branch: string, base: string, baseRef: string) => {
        const on = (await exec(s.id, `git log -n 1 --grep=${sh(`^${STACKED_ON}: `)} --format=${sh(`%(trailers:key=${STACKED_ON},valueonly)`)} ${sh(baseRef)}..HEAD`, true)).stdout.trim();
        if (!COMMIT_ID.test(on)) return;
        // Where it meets the new base. Not below `on`: it sits on what the base has now, or was moved already.
        const meet = (await exec(s.id, `git merge-base ${sh(baseRef)} HEAD`, true)).stdout.trim();
        if (!meet || meet === on || (await exec(s.id, `git merge-base --is-ancestor ${meet} ${on}`, true)).exitCode !== 0) return;
        const was = (await exec(s.id, "git rev-parse HEAD")).stdout.trim();
        const rebased = await exec(s.id, `git rebase -q --onto ${sh(baseRef)} ${on}`, true);
        if (rebased.exitCode !== 0) {
          const conflicts = (await exec(s.id, "git diff --name-only --diff-filter=U", true)).stdout.trim();
          await exec(s.id, "git rebase --abort", true);
          throw new NeedsHuman(
            `The unfinished work on step ${position} no longer applies on ${base}, which changed since.\n${conflicts ? `Conflicting files:\n${conflicts}` : tail(rebased.stderr || rebased.stdout, 800)}\n` +
              `Merge ${base} into the branch ${branch}, or delete that branch to start the step over. Then retry the step.`,
          );
        }
        // A workspace that restacks by merging rewrites no branch: the same files, as a merge of the new base into the old tip.
        if (merging) await exec(s.id, `git reset -q --hard "$(git commit-tree ${sh("HEAD^{tree}")} -p ${was} -p ${sh(baseRef)} -m ${sh(`Merge ${base} into ${branch}`)})"`);
        await settleOutgoing(s.id, [baseRef, was]);
        await scanOutgoing(s.id);
        await pushMoved(s.id, { position, branch, was });
        await emit({ type: "log", step: s.id, message: `Moved the unfinished work on ${words.abbr} ${position} onto ${base}, which changed since` });
      };

      // Each step's branch sits under the run's branch name (`<branch>/pr-1`). Git keeps branches as files, so a
      // local branch named after the run itself (a clone step with `createBranch: true`) would stop git from
      // creating any of them. The stack never uses that branch: drop it, leaving HEAD where it was.
      const own = await exec(s.id, `git show-ref --verify --quiet ${sh(`refs/heads/${inputs.branch}`)}`, true);
      if (own.exitCode === 0) await exec(s.id, `git checkout -q --detach && git branch -q -D ${sh(inputs.branch)}`);

      let base = inputs.base;
      let implemented = 0;
      for (const [i, item] of items.entries()) {
        const { branch } = states[i]!;
        // The first PR builds on the remote base; later ones on the previous PR's local branch.
        const baseRef = base === inputs.base ? `origin/${base}` : base;
        const kept = states[i]!;
        if (CARRIED_STACK_STATES.includes(kept.state)) {
          // A merged step's changes are in the branch it merged into; a skipped one has none of its own.
          if (kept.state !== "merged" && kept.state !== "skipped" && (await fetchBranch(branch))) base = branch;
          continue;
        }
        try {
          const paused = implemented > 0 ? await deps.budgetGate?.() : null;
          if (paused) throw new NeedsHuman(`Paused: budget reached before ${words.abbr} ${i + 1} of ${items.length}. ${paused}`);
          implemented++;
          enterPhase(`${s.id} · ${words.abbr} ${i + 1}`);
          mark = { step: s.id, item: item.number };
          await emit({ type: "log", step: s.id, message: stackLogLine(i + 1, items.length, item.title, words) });
          const onHost = await fetchBranch(branch);
          continued = undefined;
          if (onHost) {
            await exec(s.id, `git checkout -q ${sh(branch)}`);
            // A continued step: the base, or the step below it, may have moved on by more than the fetch's depth.
            await ensureMergeBase(s.id, baseRef, [...new Set([inputs.base, base, branch])]);
            if (!kept.pr) await moveUnfinished(i + 1, branch, base, baseRef);
            await seeEarlierWork(s.id, baseRef);
          } else {
            await exec(s.id, `git checkout -q -b ${sh(branch)} ${sh(baseRef)}`);
          }
          anchor = await headCommit(s.id);
          const savedHere = pendingWip?.step === s.id && pendingWip.item === item.number;
          // A resumed run whose interrupted attempt had already pushed this PR's work and opened its PR (it
          // stopped in CI, a fix round or review): the work is done, so it carries on from CI with that PR.
          const pushed =
            onHost && kept.pr && openedBefore.has(item.number) && !savedHere && (await exec(s.id, `git rev-list --count ${sh(baseRef)}..HEAD`, true)).stdout.trim() !== "0";
          // A resumed run: the work on this PR from before the restart goes back on its branch.
          if (savedHere) await restoreWip(s.id, pendingWip!, branch);
          // A later step sits on the step below it, which the remote has: only this step's own commits go out,
          // whichever push sends them (the step's own, or work in progress before a question).
          if (base !== inputs.base) stackedOn.set(branch, base);
          Object.assign(vars, { pr_number: String(item.number), pr_title: item.title, pr_body: item.body, pr_total: String(items.length) });
          const numbered = `[${i + 1}/${items.length}] ${item.title}`;
          let text = { title: numbered, commit: "", body: item.body };
          if (pushed) {
            await emit({ type: "log", step: s.id, message: `${RESUMED_PUSHED}: continuing with ${words.abbr} ${words.sigil}${kept.pr!.number}` });
          } else {
            await update(i, { state: "implementing", detail: undefined, pushed: undefined });
            await runAgent(s.id, s.prompt, workLimit(s), branch, s.tools, { item: item.number });
            if (s.checks) await localChecks(s.id, { baseRef, fixPrompt: "@agents/fix-checks.md", limit: workLimit(s), branch });
            if (s.lint) await exec(s.id, s.lint, true);
            // Staged first, so the model sees what the commit will hold.
            await stage(s.id);
            // Nothing to open a PR for: the step needed no changes. Seen before the push, so the host gets
            // no branch that only points at the base (gustwork#199). The next PR stacks on the same base.
            if (await nothingToPush(s.id, baseRef)) {
              // An earlier attempt may have pushed it: without a PR nothing else would ever remove it.
              if (onHost && !kept.pr) {
                live();
                const gone = await deps.forge.deleteBranch({ repo: headRepo, branch }).catch(() => false);
                if (gone) await emit({ type: "log", step: s.id, message: `Deleted the branch ${branch}: the step needed no changes` });
              }
              await update(i, { state: "skipped", detail: "No changes needed" });
              // The earlier PRs are open and only mention the issue; their descriptions can't be rewritten from here.
              const closing = finishes(i) ? linkIssue("") : "";
              if (/^(Fixes|Closes)\b/.test(closing)) {
                await emit({ type: "log", step: s.id, message: `The last step needed no changes, so no ${words.change} says "${closing}": close the issue by hand once the stack is merged` });
              }
              continue;
            }
            text = await prText(s.id, {
              fallback: { title: numbered, commit: `gustwork: PR ${item.number} ${item.title}`, body: item.body },
              wanted: { title: true, commit: true, body: true },
              task: `${item.title}\n\n${item.body}`,
              diff: `git diff --cached ${sh(baseRef)}`,
            });
            await commitAndPush(s.id, text.commit, branch);
            withoutChange = branch;
          }
          const lines = parseShortstat((await exec(s.id, `git diff --shortstat ${sh(baseRef)}...HEAD`, true)).stdout);
          // The stack note stays above whatever the description is: the plan's text, or the repository's template filled in.
          // Only a pull request that merges into the base itself names it: the ones above it merge into the step below.
          const note = `Part ${i + 1} of ${items.length} of a plan implemented by Gustwork.${i > 0 ? ` Stacked on the previous ${words.abbr} in this stack.` : ""}${baseNote && base === inputs.base ? ` ${baseNote}` : ""}${acrossRepos}`;
          const opened = await openOrReuse(
            s.id,
            // Only the last PR finishes the work, so only it closes the issue the session started from:
            // the last one of the change's last repository, when the plan spans several.
            { head: branch, base, baseRef, title: text.title, body: linkIssue(`${note}\n\n${text.body}`, finishes(i)), draft: true, known: kept.pr },
            { position: i + 1, total: items.length },
          );
          await update(i, { state: "ci_running", pr: opened, pushed: true, lines, checks: undefined, review: undefined, ci: undefined });
          // What CI left to say under the PR's state once it is in review: why it wasn't checked or fixed.
          let ciNote: string | undefined;
          const below = base;
          const judge = () => ciLoop(
            s.id,
            { maxRounds: s.maxRounds, fixPrompt: "@agents/fix-ci.md", limit: workLimit(s), timeoutMinutes: s.ciTimeoutMinutes, pollSeconds: s.pollSeconds, checks: s.checks, tools: s.tools, capped: "continue" },
            branch,
            baseRef,
            (r) => {
              switch (r.state) {
                case "running":
                  return update(i, { state: "ci_running", detail: undefined, checks: undefined });
                case "failed":
                  return update(i, { state: "ci_failed", detail: `Fixing, round ${r.round} of ${r.maxRounds - 1}`, checks: r.checks });
                case "passed":
                  if (r.ignored?.length) ciNote = `Left out of CI: ${describeIgnored(r.ignored, 4)}`;
                  return update(i, { checks: r.checks });
                case "unchecked":
                  ciNote = `Not checked by CI: ${uncheckedBecause(r.outcome, words)}`;
                  return update(i, { ci: "unchecked", checks: undefined });
                case "not_fixed":
                  ciNote = `CI failed, not fixed: ${r.why}`;
                  return update(i, { ci: "not_fixed", checks: r.checks });
              }
            },
            { pr: opened.number, base: below },
          );
          await judge();
          if (s.reviewers.length) {
            // A resumed run whose fix round had started goes on with the round instead.
            if (!roundOn(opened.number)) await review(s.id, s.reviewers, below, { ...opened, own: true });
            // Before the next step starts, so it builds on the fixed code.
            await fixBlocking(s.id, {
              change: opened.number,
              branch,
              base: below,
              baseRef,
              reviewers: s.reviewers,
              limit: workLimit(s),
              checks: s.checks,
              tools: s.tools,
              ci: async () => {
                ciNote = undefined;
                await update(i, { state: "ci_running", detail: undefined, checks: undefined, ci: undefined });
                return judge();
              },
              save: () => saveCheckpoint(states),
              starting: (n) => update(i, { state: "implementing", detail: `Fixing ${n} blocking ${n === 1 ? "finding" : "findings"}` }),
            });
          }
          await markReadyWhenGreen(s.id, opened.number, true);
          await update(i, { state: "in_review", detail: ciNote, review: s.reviewers.length ? "Gustwork reviewed" : undefined });
          base = branch;
        } catch (err) {
          const why = redact(err instanceof Error ? err.message : String(err));
          const left = err instanceof NeedsInput ? undefined : await keepWork(err);
          await update(i, { state: err instanceof NeedsHuman ? "needs_you" : "failed", detail: err instanceof NeedsInput ? "The agent has a question" : [clip(why, 600), left].filter(Boolean).join("\n\n") });
          throw err;
        }
      }
    },

    restack: async (s) => {
      const items = [...(inputs.stack ?? [])].sort((a, b) => a.position - b.position);
      if (!items.length) throw new Error(`[${s.id}] no stack to restack`);
      const states = items.map((x) => ({ ...x }));
      const at = (position: number) => states.findIndex((x) => x.position === position);
      const update = async (i: number, patch: Partial<StackItem>) => {
        const next = { ...states[i]!, ...patch };
        for (const k of Object.keys(next) as (keyof StackItem)[]) if (next[k] === undefined) delete next[k];
        states[i] = next;
        await emit({ type: "stack.item", ...next });
      };
      for (const i of states.keys()) await update(i, {});
      // "Close the later PRs" after a PR was closed by hand: close every PR above it and leave out
      // the steps above that never opened one. Done first, so the moves below skip them.
      for (const closed of states.filter((x) => x.state === "skipped" && x.afterClose === "close")) {
        // Other PRs closed by hand above it have nothing left above them to ask or decide about.
        for (const above of states.filter((x) => x.position > closed.position && x.state === "skipped" && x.afterClose && x.afterClose !== "done")) {
          await update(at(above.position), { afterClose: "done" });
        }
        for (const above of states.filter((x) => x.position > closed.position && x.state !== "merged" && x.state !== "skipped")) {
          if (above.pr) {
            await deps.forge.closePullRequest({ repo: inputs.repo, pr: above.pr.number });
            live();
            await emit({ type: "log", step: s.id, message: `Closed ${words.abbr} ${above.position} (${words.sigil}${above.pr.number}): it was built on ${words.abbr} ${closed.position}` });
          }
          await update(at(above.position), {
            state: "skipped",
            detail: above.pr ? `Closed by Gustwork: built on ${words.abbr} ${closed.position}, which was closed` : `Left out: built on ${words.abbr} ${closed.position}, which was closed`,
          });
        }
        await update(at(closed.position), { afterClose: "done", detail: `Closed on ${words.name} without merging. The ${words.abbrs} above it were closed too` });
      }
      const moves = planRestack(states, inputs.base);
      // A choice is carried out only when no closed PR above it still waits for an answer:
      // `planRestack` stops at it then, so nothing above it moved. It stays as chosen, and the
      // restack after that answer carries both out.
      const waiting = states.find((x) => x.state === "skipped" && x.pr && x.afterClose === "ask");
      const choices = states.filter((x) => x.state === "skipped" && (x.afterClose === "drop" || x.afterClose === "keep") && !(waiting && waiting.position > x.position));
      if (!moves.length && !choices.length) {
        await emit({ type: "log", step: s.id, message: `Nothing to restack: no open ${words.abbr} sits on a merged or closed one` });
        return;
      }
      for (const m of moves) await update(at(m.position), { state: "restacking" });
      if (moves.length) await emit({ type: "log", step: s.id, message: `Restacking ${moves.length} ${moves.length === 1 ? words.abbr : words.abbrs}` });
      /** Each moved PR's head before the restack: the commits the PR above it must drop. */
      const oldTips = new Map<number, string>();
      /** Branches this run rebased: their local heads are the new ones. */
      const movedBranches = new Set<string>();
      const fetchForRestack = async (branch: string) =>
        (await exec(s.id, `git fetch -q --depth 200 ${headRemote} ${sh(`+refs/heads/${branch}:refs/heads/${branch}`)}`, true)).exitCode === 0;
      /**
       * The tip of the branch a PR was built on, whose commits it must drop. That is the branch its
       * PR is based on now: the PR below it at first, or the branch an earlier restack moved it onto
       * (after an out-of-order merge, PR 3 sits on PR 1's branch, which holds PR 2's merge).
       *
       * A PR that points at its new base already says nothing about the old one: the host moved it (it
       * does when the branch below is deleted after merging), or a restack stopped after changing the
       * base and before its push. It was then built on the PR below whose head leaves it the fewest
       * commits; `planRestack`'s answer when that is no closer than another.
       */
      const oldParentTip = async (m: (typeof moves)[number] & { from: number }) => {
        const item = states[at(m.position)]!;
        const from = states[at(m.from)]!;
        const tipOf = async (parent: StackItem) => {
          const moved = oldTips.get(parent.position);
          if (moved) return moved;
          if (!parent.pr) throw new Error(`[${s.id}] ${words.abbr} ${parent.position} has no ${words.change} to restack from`);
          const tip = (await deps.forge.pullRequestStatus({ repo: inputs.repo, pr: parent.pr.number })).headSha;
          // A merged PR's branch may be deleted; the host keeps its head under its own ref, so make sure the commit is here.
          await fetchChangeHead(parent.pr.number, tip);
          return tip;
        };
        // A PR closed by hand is never the one to drop by its branch: its commits are dropped only
        // when someone chose that (`from` is then that PR), and kept otherwise.
        if (from.state === "skipped") return tipOf(from);
        const base = (await deps.forge.pullRequestStatus({ repo: inputs.repo, pr: item.pr!.number })).base;
        const below = states.filter((x) => x.position < m.position && x.state !== "skipped");
        if (base !== m.onto || base === from.branch) return tipOf(below.find((x) => x.branch === base) ?? from);
        const others = below.filter((x) => x.pr && x !== from);
        let closest = { tip: await tipOf(from), left: Infinity };
        for (const x of others.length ? [from, ...others] : []) {
          const tip = await tipOf(x);
          const count = await exec(s.id, `git rev-list --count ${sh(tip)}..HEAD`, true);
          const left = count.exitCode === 0 ? Number(count.stdout.trim()) : Infinity;
          if (left < closest.left) closest = { tip, left };
        }
        return closest.tip;
      };
      /**
       * Makes sure a change's head commit is here: its ref (`changeRef`, or the branch `Forge.changeHead`
       * names on Bitbucket Cloud) first. Azure DevOps drops a pull request's ref when it completes, so
       * there the commit itself is fetched when still missing.
       */
      const fetchChangeHead = async (pr: number, tip: string) => {
        await exec(s.id, `git fetch -q --depth 200 origin ${sh(await headRefOf(pr))}`, true);
        if (changeRefIsMerge(deps.forge.kind) && COMMIT_ID.test(tip)) await exec(s.id, `git cat-file -e ${tip}^{commit} 2>/dev/null || git fetch -q --depth 200 origin ${tip}`, true);
      };
      /** A closed PR's head on the forge, fetched here: its branch may be gone, but the host keeps its ref (`changeRef`). */
      const closedTip = async (position: number) => {
        const pr = states[at(position)]!.pr!.number;
        const tip = (await deps.forge.pullRequestStatus({ repo: inputs.repo, pr })).headSha;
        await fetchChangeHead(pr, tip);
        return tip;
      };
      /** Rebases the checked-out branch's commits after `upstream` onto `onto`; a conflict stops at this PR. */
      const rebase = async (m: (typeof moves)[number], onto: string, upstream: string, target: string) => {
        const rebased = await exec(s.id, `git rebase -q --onto ${sh(onto)} ${sh(upstream)}`, true);
        if (rebased.exitCode === 0) return;
        const conflicts = (await exec(s.id, "git diff --name-only --diff-filter=U", true)).stdout.trim();
        await exec(s.id, "git rebase --abort", true);
        // Only unmerged files mean a real conflict; anything else is a failure to report as it is.
        throw new NeedsHuman(
          conflicts
            ? `Restack conflict: step ${m.position} no longer applies cleanly on ${target}.\nConflicting files:\n${conflicts}`
            : `Couldn't restack step ${m.position} onto ${target}: git rebase failed.\n${tail(rebased.stderr || rebased.stdout, 800)}`,
        );
      };
      const carries = async (commit: string) => (await exec(s.id, `git merge-base --is-ancestor ${sh(commit)} HEAD`, true)).exitCode === 0;
      /**
       * Points a PR at its new base, then pushes its moved branch (`was`: its old tip; undefined when it
       * didn't change). In that order, because a workflow that runs for PRs into some branches only goes
       * by the base a PR has when the push arrives, and a new base alone starts none (gustwork#382). The
       * old base comes back when the push fails: on the new one, the PR would show the commits below it.
       */
      const moveChange = async (m: (typeof moves)[number], item: StackItem, was: string | undefined) => {
        const change = { repo: inputs.repo, pr: item.pr!.number };
        const { base } = await deps.forge.pullRequestStatus(change);
        live();
        await deps.forge.updatePullRequestBase({ ...change, base: m.onto });
        if (was === undefined) return;
        try {
          await pushMoved(s.id, { position: m.position, branch: item.branch, was });
        } catch (err) {
          if (base !== m.onto) {
            await deps.forge.updatePullRequestBase({ ...change, base }).catch((e) =>
              emit({ type: "log", step: s.id, message: `Couldn't point ${words.abbr} ${m.position} (${words.sigil}${change.pr}) back at ${base}: ${clip(e instanceof Error ? e.message : String(e), 300)}. Until it is restacked it shows the changes of the ${words.abbrs} below it too` }),
            );
          }
          throw err;
        }
      };
      /**
       * Merges `onto` into the checked-out branch; a conflict stops at this PR.
       *
       * `under` is the old tip of the branch this PR was built on. After a squash or rebase merge
       * the new base holds that branch's changes as commits of its own, so git's merge base (where
       * this branch left the base) would make both sides add the same lines, and a PR that builds
       * on lines the PR below added would conflict with them. The merge then takes the part of
       * `under` this branch holds as its base instead, which is what a rebase restack drops: a
       * stand-in commit with `onto`'s files on top of that point is merged, and the result is
       * recorded as a merge of `onto` itself. When `onto` contains that point (a merge commit, or
       * a branch of the stack), git's own merge base is at least as far along and a plain merge is right.
       */
      const mergeIn = async (m: (typeof moves)[number], onto: string, branch: string, under?: string) => {
        // Branch fetches are shallow: a long branch and its new base may not meet here yet.
        await ensureMergeBase(s.id, onto, [m.onto, branch]);
        const message = `Merge ${m.onto} into ${branch}`;
        const held = under ? (await exec(s.id, `git merge-base ${sh(under)} HEAD`, true)).stdout.trim() : "";
        const standIn = held && (await exec(s.id, `git merge-base --is-ancestor ${sh(held)} ${sh(onto)}`, true)).exitCode !== 0;
        const theirs = standIn ? (await exec(s.id, `git commit-tree ${sh(`${onto}^{tree}`)} -p ${sh(held)} -m ${sh(m.onto)}`)).stdout.trim() : onto;
        const merged = await exec(s.id, standIn ? `git merge -q --no-ff --no-commit ${sh(theirs)}` : `git merge -q --no-edit -m ${sh(message)} ${sh(onto)}`, true);
        if (merged.exitCode === 0) {
          if (!standIn) return;
          // The merged files are in the index: commit them with the real new base as the second parent.
          const tree = (await exec(s.id, "git write-tree")).stdout.trim();
          const commit = (await exec(s.id, `git commit-tree ${sh(tree)} -p HEAD -p ${sh(onto)} -m ${sh(message)}`)).stdout.trim();
          await exec(s.id, `git reset -q --hard ${sh(commit)}`);
          return;
        }
        const conflicts = (await exec(s.id, "git diff --name-only --diff-filter=U", true)).stdout.trim();
        await exec(s.id, "git merge --abort", true);
        throw new NeedsHuman(
          conflicts
            ? `Restack conflict: step ${m.position} no longer merges cleanly with ${m.onto}.\nConflicting files:\n${conflicts}`
            : `Couldn't restack step ${m.position} onto ${m.onto}: git merge failed.\n${tail(merged.stderr || merged.stdout, 800)}`,
        );
      };
      /**
       * A merge restack can't cut commits out of a branch. It takes a closed PR's changes (what `tip`
       * has that `start` has not) back out with one new commit instead: the revert of a commit made
       * here that holds exactly those changes. Already taken out (an earlier attempt): nothing to commit.
       */
      const takeOut = async (m: (typeof moves)[number], start: string, tip: string, position: number) => {
        const change = (await exec(s.id, `git commit-tree ${sh(`${tip}^{tree}`)} -p ${sh(start)} -m ${sh(`${words.abbr} ${position}`)}`)).stdout.trim();
        const reverted = await exec(s.id, `git revert --no-commit ${sh(change)}`, true);
        if (reverted.exitCode !== 0) {
          const conflicts = (await exec(s.id, "git diff --name-only --diff-filter=U", true)).stdout.trim();
          await exec(s.id, "git revert --abort", true);
          throw new NeedsHuman(
            conflicts
              ? `Restack conflict: ${words.abbr} ${position}'s changes can't be taken out of step ${m.position} cleanly.\nConflicting files:\n${conflicts}`
              : `Couldn't restack step ${m.position}: taking out ${words.abbr} ${position}'s changes failed.\n${tail(reverted.stderr || reverted.stdout, 800)}`,
          );
        }
        if ((await exec(s.id, "git diff --cached --quiet", true)).exitCode === 0) {
          await exec(s.id, "git revert --quit", true);
          return;
        }
        await exec(s.id, `git commit -q -m ${sh(`Take the changes of ${words.abbr} ${position} out: it was closed without merging`)}`);
        await emit({ type: "log", step: s.id, message: `Took ${words.abbr} ${position}'s changes out of ${words.abbr} ${m.position} with a new commit` });
      };
      /**
       * Where a closed PR's own changes start: where its head left the branch the PR above it moves
       * onto, or, when that is further along, where it left the PR below it. The second covers a PR
       * below that was squash-merged before this branch ever took the base in.
       */
      const ownStart = async (m: (typeof moves)[number], onto: string, position: number, tip: string) => {
        const meet = async (ref: string) => (await exec(s.id, `git merge-base ${sh(ref)} ${sh(tip)}`, true)).stdout.trim();
        let start = await meet(onto);
        const under = [...states].reverse().find((x) => x.position < position && x.pr);
        if (under) {
          const below = await meet(await closedTip(under.position));
          if (below && (!start || (await exec(s.id, `git merge-base --is-ancestor ${sh(start)} ${sh(below)}`, true)).exitCode === 0)) start = below;
        }
        if (!start) throw new NeedsHuman(`Couldn't restack step ${m.position}: can't tell which commits ${words.abbr} ${position} added, its branch shares no history with ${m.onto}`);
        return start;
      };
      for (const m of moves) {
        const i = at(m.position);
        const item = states[i]!;
        // A PR stuck on an earlier restack (retried with "Retry step") goes back to review once it moves;
        // the next sync brings back its approval or change request from GitHub.
        const stuck = (items[i]!.state === "needs_you" || items[i]!.state === "failed") && /^(Restack conflict|Couldn't restack)/.test(items[i]!.detail ?? "");
        const before: { state: StackState; detail?: string } = stuck ? { state: "in_review", detail: undefined } : { state: items[i]!.state, detail: items[i]!.detail };
        try {
          if (!(await fetchForRestack(item.branch))) throw new NeedsHuman(`Couldn't restack: the branch ${item.branch} is gone from GitHub`);
          oldTips.set(m.position, (await exec(s.id, `git rev-parse ${sh(`refs/heads/${item.branch}`)}`)).stdout.trim());
          // The branch to rebase onto: the base, a branch this run already moved (its new local head),
          // or another open PR's branch, which the single-branch clone doesn't have yet.
          const onto = m.onto === inputs.base ? `origin/${inputs.base}` : m.onto;
          if (m.onto !== inputs.base && !movedBranches.has(m.onto) && !(await fetchForRestack(m.onto))) {
            throw new NeedsHuman(`Couldn't restack: the branch ${m.onto} that step ${m.position} should now stack on is gone from GitHub`);
          }
          await exec(s.id, `git checkout -q ${sh(item.branch)}`);
          if (merging) {
            if ((await exec(s.id, `git merge-base --is-ancestor ${sh(onto)} HEAD`, true)).exitCode !== 0) {
              // A PR below that was closed by hand is not in the new base: its changes are kept, or taken out below.
              const under = m.from !== undefined && states[at(m.from)]!.state !== "skipped" ? await oldParentTip({ ...m, from: m.from }) : undefined;
              await mergeIn(m, onto, item.branch, under);
            }
            for (const d of [...(m.drops ?? [])].reverse()) await takeOut(m, await closedTip(d.after), await closedTip(d.position), d.position);
            // The PR below was closed by hand and its changes are not wanted: the only case a merge can't settle.
            if (m.from !== undefined && states[at(m.from)]!.state === "skipped") {
              const tip = await closedTip(m.from);
              await takeOut(m, await ownStart(m, onto, m.from, tip), tip, m.from);
            }
            movedBranches.add(item.branch);
            await settleOutgoing(s.id, [onto, oldTips.get(m.position)!]);
            await scanOutgoing(s.id);
            const was = oldTips.get(m.position)!;
            const same = (await exec(s.id, "git rev-parse HEAD")).stdout.trim() === was;
            if (same) await emit({ type: "log", step: s.id, message: `${words.abbr} ${m.position} already holds ${m.onto}; only pointing its ${words.change} there` });
            await moveChange(m, item, same ? undefined : was);
            await emit({ type: "log", step: s.id, message: `Restacked ${words.abbr} ${m.position} (${words.sigil}${item.pr!.number}) onto ${m.onto} by merging it in, without a force-push` });
            await update(i, { state: before.state, detail: before.detail });
            continue;
          }
          const fromTip = m.from === undefined ? undefined : await oldParentTip({ ...m, from: m.from });
          // Closed PRs dropped above a kept one: cut each one's own commits out, top first, so the
          // kept PR's commits below stay. A range already gone (an earlier attempt) is skipped.
          for (const d of [...(m.drops ?? [])].reverse()) {
            const [tip, start] = [await closedTip(d.position), await closedTip(d.after)];
            if (!(await carries(tip))) continue;
            await rebase(m, start, tip, `${words.abbr} ${d.after} without ${words.abbr} ${d.position}`);
            await emit({ type: "log", step: s.id, message: `Dropped ${words.abbr} ${d.position}'s commits from ${words.abbr} ${m.position}` });
          }
          // Already on its new target (moved by hand, or by an earlier restack): only the PR's base is left to fix.
          // Anything else is rebased, even when the old parent's tip isn't in the branch (the parent got a commit
          // after this branch was cut, e.g. an applied suggestion): rebase still drops every commit reachable from
          // that tip, which a shortcut on "the tip isn't an ancestor" would leave in. With no parent to drop
          // (it takes over a closed PR's changes at the bottom), there is nothing to rebase either.
          // A PR closed by hand whose commits are to be dropped sits between the two: the branch holds its
          // new target already, and still has those commits to lose.
          const placed = (await exec(s.id, `git merge-base --is-ancestor ${sh(onto)} HEAD`, true)).exitCode === 0;
          const dropping = fromTip !== undefined && states[at(m.from!)]!.state === "skipped" && (await carries(fromTip));
          if (!fromTip || (placed && !dropping)) {
            const why = fromTip ? `already sits on ${m.onto}` : `takes over the changes of the closed ${words.abbr} below it`;
            await emit({ type: "log", step: s.id, message: `${words.abbr} ${m.position} ${why}; only pointing its ${words.change} at ${m.onto}` });
          } else {
            await rebase(m, onto, fromTip, m.onto);
          }
          movedBranches.add(item.branch);
          // The rebase made new commits: settle (and sign) those, but not the ones below `onto` or the
          // ones the branch already had on the remote (when nothing was rebased).
          await settleOutgoing(s.id, [onto, oldTips.get(m.position)!]);
          await scanOutgoing(s.id);
          // Rewriting a branch people already reviewed can outdate their comments and dismiss approvals: say so first.
          if ((await exec(s.id, "git rev-parse HEAD")).stdout.trim() !== oldTips.get(m.position)) {
            const seen = await deps.forge.pullRequestStatus({ repo: inputs.repo, pr: item.pr!.number });
            if (seen.firstReviewedAt || seen.review.state !== "none") {
              await emit({ type: "log", step: s.id, message: rewritesReviewedWarning({ position: m.position, number: item.pr!.number, by: seen.review.by }, words) });
            }
          }
          await moveChange(m, item, oldTips.get(m.position)!);
          await emit({ type: "log", step: s.id, message: `Restacked ${words.abbr} ${m.position} (${words.sigil}${item.pr!.number}) onto ${m.onto}` });
          await update(i, { state: before.state, detail: before.detail });
        } catch (err) {
          const why = redact(err instanceof Error ? err.message : String(err));
          await update(i, { state: err instanceof NeedsHuman ? "needs_you" : "failed", detail: clip(why, 600) });
          // The PRs above it still sit on its old commits: leave them as they were.
          for (const later of moves.filter((x) => x.position > m.position)) {
            const j = at(later.position);
            await update(j, { state: items[j]!.state, detail: items[j]!.detail });
          }
          throw err;
        }
      }
      // Every PR above moved: the choices made after PRs were closed by hand are carried out.
      for (const c of choices) {
        const next = states.find((x) => x.position > c.position && x.pr && x.state !== "skipped" && x.state !== "merged");
        const detail =
          c.afterClose === "drop"
            ? `Closed on ${words.name} without merging. Its changes were dropped from the ${words.abbrs} above`
            : `Closed on ${words.name} without merging. ${next ? `${words.abbr} ${next.position} carries its changes now` : "Its changes were kept"}`;
        await update(at(c.position), { afterClose: "done", detail });
      }
    },

    address: async (s) => {
      const branch = inputs.branch;
      if (!branch) throw new Error(`[${s.id}] no work branch set`);
      if (!pr) throw new Error(`[${s.id}] no ${words.change} to address feedback on`);
      const change = pr.number;
      const status = await deps.forge.pullRequestStatus({ repo: inputs.repo, pr: change });
      live();
      if (status.state !== "open") throw new Error(`[${s.id}] ${words.Change} ${words.sigil}${change} is ${status.state === "merged" ? "merged" : "closed"}: there is nothing left to address`);
      // A stacked PR merges into the PR below it, not into the workspace's base: local checks and CI compare against that.
      const base = status.base || inputs.base;
      const all = await deps.forge.reviewThreads({ repo: inputs.repo, pr: change });
      live();
      const open = pendingThreads(all);
      const threads = open.slice(0, FEEDBACK_LIMITS.threads);
      await emit({
        type: "log",
        step: s.id,
        message: threads.length
          ? `${threads.length} open review ${threads.length === 1 ? "thread" : "threads"} on ${words.sigil}${change}${open.length > threads.length ? ` (${open.length - threads.length} more left for a later round)` : ""}`
          : `No open review threads on ${words.sigil}${change}`,
      });
      // Nothing to answer and nothing asked: a run with no task would only spend tokens.
      if (!threads.length && !inputs.instructions?.trim()) {
        await emit({ type: "feedback.addressed", number: change, commit: null, summary: "There are no open review threads, and nothing else was asked for." });
        return;
      }

      const fetched = await exec(s.id, `git fetch -q --depth 50 ${headRemote} ${sh(`+refs/heads/${branch}:refs/heads/${branch}`)}`, true);
      if (fetched.exitCode !== 0) throw new NeedsHuman(`The branch ${branch} of ${words.sigil}${change} is gone from ${words.name}, so there is nothing to push to.`);
      await exec(s.id, `git checkout -q ${sh(branch)}`);
      if (base !== inputs.base) await exec(s.id, fetchBaseCmd(base, "--depth 50 "));
      const baseRef = `origin/${base}`;
      await ensureMergeBase(s.id, baseRef, [...new Set([inputs.base, base, branch])]);
      const before = (await exec(s.id, "git rev-parse HEAD")).stdout.trim();
      anchor = await headCommit(s.id);
      mark = { step: s.id };
      if (pendingWip?.step === s.id) await restoreWip(s.id, pendingWip, branch);

      Object.assign(vars, { pr_number: String(change), review_threads: threads.length ? renderThreads(threads) : "(no open review threads)" });
      await exec(s.id, `rm -f ${sh(REPLIES_FILE)}`, true);
      await runAgent(s.id, s.prompt, workLimit(s), branch, s.tools, {});
      const written = await need().readFile(`${REPO_DIR}/${REPLIES_FILE}`).catch(() => "");
      const answers = parseReplies(written, threads.length);
      const summary = parseSummary(written);
      if (s.checks) await localChecks(s.id, { baseRef, fixPrompt: "@agents/fix-checks.md", limit: workLimit(s), branch });
      // Whether the run has anything of its own to push: a commit the agent or the checks made, or changes still to commit.
      // Decided before the push, which can bring in a commit a person pushed meanwhile: that one is not the run's answer.
      await stage(s.id);
      const own = (await exec(s.id, "git rev-parse HEAD")).stdout.trim() !== before || (await exec(s.id, "git diff --cached --quiet", true)).exitCode !== 0;
      // New commits on top of whatever is on the branch now: this flow never rewrites a branch people reviewed.
      if (own) await commitAndPush(s.id, `gustwork: address review feedback on ${words.sigil}${change}`, branch);
      const pushed = own ? (await exec(s.id, "git rev-parse HEAD")).stdout.trim() : null;
      await emit({ type: "log", step: s.id, message: pushed ? `Pushed ${pushed.slice(0, 7)} on top of ${branch}` : "The agent changed no code" });
      await emit({ type: "feedback.addressed", number: change, commit: pushed, ...(summary ? { summary } : {}) });

      let answered = 0;
      for (const [i, thread] of threads.entries()) {
        live();
        try {
          await deps.forge.replyToReviewThread({ repo: inputs.repo, pr: change, thread: thread.id, body: plainReply(redact(answers.get(i + 1) ?? defaultReply(pushed))) });
          answered++;
        } catch (err) {
          live();
          // One thread the host refuses (deleted meanwhile, locked) must not undo the push or hide the other answers.
          await emit({ type: "log", step: s.id, message: `Couldn't answer thread ${i + 1}: ${clip(redact(err instanceof Error ? err.message : String(err)), 300)}` });
        }
      }
      if (threads.length) await emit({ type: "log", step: s.id, message: `Answered ${answered} of ${threads.length} review ${threads.length === 1 ? "thread" : "threads"}` });
      if (!pushed) return;
      await ciLoop(
        s.id,
        { maxRounds: s.maxRounds, fixPrompt: "@agents/fix-ci.md", limit: workLimit(s), timeoutMinutes: s.ciTimeoutMinutes, pollSeconds: s.pollSeconds, checks: s.checks, tools: s.tools },
        branch,
        baseRef,
        undefined,
        { pr: change, base },
      );
    },

    review: async (s) => {
      // A resumed run whose fix round had started goes on with the round: the findings it works on are saved.
      const started = pr && ownPr && roundOn(pr.number);
      if (!started) vars[s.id] = await review(s.id, s.reviewers, inputs.base, pr && { number: pr.number, own: ownPr }, inputs.since);
      // Only a change this run pushed: a review of somebody else's pull request never starts a fix or changes its draft state.
      if (!pr || !ownPr) return;
      const change = pr.number;
      const branch = inputs.branch;
      if (branch) {
        // The step has no CI or time limits of its own: the fix gets those of the CI step before it.
        const ciStep = bp.steps.slice(0, bp.steps.indexOf(s)).findLast((x) => x.kind === "ci_loop");
        const limit = fixLimit(ciStep ?? { fixTimeoutMinutes: DEFAULT_FIX_MINUTES });
        const baseRef = `origin/${inputs.base}`;
        const body = await fixBlocking(s.id, {
          change,
          branch,
          base: inputs.base,
          baseRef,
          reviewers: s.reviewers,
          limit,
          checks: ciStep?.checks ?? true,
          tools: ciStep?.tools ?? [],
          ...(ciStep ? { ci: () => ciLoop(s.id, { ...ciStep, limit }, branch, baseRef, undefined, { pr: change, base: inputs.base }) } : {}),
          save: saveCheckpoint,
        });
        if (body) vars[s.id] = body;
      }
      await markReadyWhenGreen(s.id, change);
    },
  };

  let current: string | undefined;
  try {
    live();
    if (skip.size) await emit({ type: "log", step: bp.steps[0]!.id, message: `Resuming after the worker restarted. Skipping finished steps: ${[...skip].join(", ")}` });
    for (const step of bp.steps) {
      if (step.kind === "agent") mark = { step: step.id };
      if (skip.has(step.id)) {
        completed.push(step.id);
        continue;
      }
      const halted = deps.halt?.();
      if (halted) throw new Error(halted);
      current = step.id;
      await pauseForTakeover(step.id);
      enterPhase(step.id);
      await emit({ type: "step.started", step: step.id, kind: step.kind });
      // The handler map is keyed by kind, so this cast is safe.
      await Promise.race([(handlers[step.kind] as (s: Step) => Promise<void>)(step), stopped]);
      live();
      await emit({ type: "step.finished", step: step.id, ok: true });
      completed.push(step.id);
      await saveCheckpoint();
    }
    return redactDeep({ status: "succeeded", vars, pr, prs }, redact);
  } catch (err) {
    // A question pushed the agent's work itself.
    let left = err instanceof NeedsInput ? undefined : await keepWork(err).catch(() => undefined);
    if (signal?.aborted) {
      await savingOnStop;
      // Stopped with the agent's work saved (a time limit): the next run on the branch starts from the copy.
      const saved = leavesCopy() && control.keepWorkOnStop?.();
      left = saved ? keptCopyNote(workLeft()) : undefined;
      return redactDeep({ status: "cancelled", error: [stopReason(signal).message, left].filter(Boolean).join("\n\n"), ...(saved ? { unpushed: true } : {}), vars, pr, prs }, redact);
    }
    // A halt explains the failure better than whatever the agent or a model call reported.
    const halted = deps.halt?.();
    const message = [redact(halted ?? (err instanceof Error ? err.message : String(err))), left].filter(Boolean).join("\n\n");
    const keeps = leavesCopy() ? { unpushed: true } : {};
    if (halted) {
      if (current) await emit({ type: "step.finished", step: current, ok: false, detail: message.slice(0, 2000) });
      return redactDeep({ status: "failed", error: message, ...keeps, vars, pr, prs }, redact);
    }
    if (err instanceof NeedsInput) {
      await emit({ type: "question", text: err.question, ...(err.toolCalls ? { toolCalls: err.toolCalls } : {}) });
      return redactDeep({ status: "needs_human", error: message, question: err.question, vars, pr, prs }, redact);
    }
    if (current) await emit({ type: "step.finished", step: current, ok: false, detail: message.slice(0, 2000) });
    if (err instanceof NeedsHuman) {
      await emit({ type: "needs_human", reason: message });
      return redactDeep({ status: "needs_human", error: message, ...keeps, vars, pr, prs }, redact);
    }
    return redactDeep({ status: "failed", error: message, ...keeps, vars, pr, prs }, redact);
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    await savingOnStop;
    await sandbox?.destroy().catch(() => {});
  }
}

/** How long an agent may work, and the step option that says so. */
interface AgentLimit {
  minutes: number;
  option: "timeoutMinutes" | "fixTimeoutMinutes";
}
const workLimit = (s: { timeoutMinutes: number }): AgentLimit => ({ minutes: s.timeoutMinutes, option: "timeoutMinutes" });
const fixLimit = (s: { fixTimeoutMinutes: number }): AgentLimit => ({ minutes: s.fixTimeoutMinutes, option: "fixTimeoutMinutes" });

/** Why an agent ended with an error, with what to do about the one its output says nothing about: a sandbox out of memory. */
function agentFailed(agent: string, exitCode: number, said: string): string {
  if (exitCode !== 137) return `${agent} exited ${exitCode}: ${said}`;
  return (
    `${agent} was killed (exit 137), most likely because the sandbox ran out of memory. ` +
    `Give sandboxes more of it with GUSTWORK_SANDBOX_MEMORY on the worker (8g unless it was changed), or ask for less at once in the repository's AGENTS.md, such as fewer test workers.` +
    (said.trim() ? `\n${said.trim()}` : "")
  );
}

/** Why CI didn't check a pull request, for the line under its state in the stack. */
const uncheckedBecause = (outcome: UncheckedOutcome, words: CodeHostTerms): string => ({
  not_waited: "this workspace doesn't wait for CI",
  no_ci: "no CI configured",
  only_ignored: "every check that reported is on the ignore list",
  not_run: `no ${words.ciRun} ran for it`,
  skipped: "every check that counts was skipped",
})[outcome];

/** Why the run was stopped, as an Error. */
function stopReason(signal: AbortSignal): Error {
  const r: unknown = signal.reason;
  if (r instanceof Error && r.name !== "AbortError") return r;
  return new Error(typeof r === "string" ? r : "Cancelled");
}

/** The task text searched for paths when picking directory rules; inside a stack, only the current PR counts. */
const RULE_CONTEXT = ["plan", "instructions", "question", "history", "ci_failures", "blocking_findings"];
const RULE_CONTEXT_PR = ["pr_title", "pr_body", "instructions", "ci_failures", "blocking_findings"];
/** How long the agent may work on blocking findings in a blueprint without a `ci_loop` step, whose default this is. */
const DEFAULT_FIX_MINUTES = 60;

/** What a follow-up on earlier findings came to. */
interface FollowedUp {
  marked: number;
  unmarked: number;
  fixed: ReadonlySet<string>;
}
const NOT_FOLLOWED_UP: FollowedUp = { marked: 0, unmarked: 0, fixed: new Set() };

const REVIEW_HEADING = "## Gustwork review";
/** The trailer of an unfinished commit in a stack: the commit of the step below that it was made on. */
const STACKED_ON = "Stacked-on";
const COMMIT_ID = /^[0-9a-f]{40,64}$/;
/** How much of a change's diff the model sees when it writes the PR's text. */
const MAX_PR_TEXT_DIFF_CHARS = 24_000;
const MAX_PR_BODY_CHARS = 20_000;

const REVIEW_INCREMENTAL =
  "This pull request was reviewed before. The diff below holds only the commits pushed since then: review those changes, not the whole pull request.";

/** Tells an agent that starts again after a worker restart that its earlier work is back. */
const RESUMED_SECTION =
  "\n\nYou worked on this task before, but the machine you ran on was restarted. Your changes from then are back in the working tree, not committed: check `git status` and `git diff` first, keep what is right, and finish the task from there instead of starting over.";

/**
 * Tells an agent what an earlier run of its task left it: commits on the branch since `base`, or the
 * changes just put back in the working tree (`copy`, with how that run ended and the files that conflict).
 */
function earlierWorkSection(base: string | undefined, copy?: { why?: string; conflicts?: string[] }): string {
  const why = copy?.why;
  if (!base && why === undefined) return "";
  const look = base ? `\`git log\`, \`git diff ${base}...HEAD\`, \`git status\`` : "`git status`, `git diff`";
  const parts = [
    `An earlier run of this task worked on this branch before you, and may have stopped halfway. Look at its work first (${look}), keep what is right, and finish the task from there instead of starting over.`,
  ];
  if (why !== undefined) {
    parts.push(`Its last changes are in the working tree, not committed: the run ended before they could be pushed. When a push was refused because of what is in them, change that first, or yours is refused too. How the run ended:\n${fence("earlier_run", clip(why, 4000))}`);
    if (copy?.conflicts?.length) parts.push(`These files changed in the repository since, and hold conflict markers for you to settle:\n${fence("conflicting_files", copy.conflicts.join("\n"))}`);
  }
  return `\n\n${parts.join("\n\n")}`;
}

/** Tells the agent, in its next turn, what the people who took over said and changed. */
function handbackSection(handbacks: readonly (Handback & { diff: string })[]): string {
  if (!handbacks.length) return "";
  const parts = handbacks.map((h) => {
    const diff = h.diff.length > 20_000 ? `${h.diff.slice(0, 20_000)}\n[diff truncated]` : h.diff;
    return [
      `What they want you to know:\n${fence("handback_note", h.note.trim() || "(no note)")}`,
      diff.trim() ? `What they changed in the working tree:\n${fence("handback_diff", diff)}` : "They did not change any files.",
    ].join("\n\n");
  });
  return `\n\nA person took over this sandbox while you were working on the task above, and has now handed it back. Your earlier work is still in the working tree: check \`git status\` and \`git log\` before you continue, and do not undo their changes.\n\n${parts.join("\n\n")}`;
}

/** Username and password embedded in a URL, e.g. the proxy lease in `http.proxy`. */
function urlCredentials(url: string): string[] {
  try {
    const u = new URL(url);
    return [decodeURIComponent(u.password), u.password ? "" : decodeURIComponent(u.username)].filter(Boolean);
  } catch {
    return [];
  }
}

const NO_MERGE_BASE = "__gustwork_no_merge_base__";
/** How many more commits to fetch, try by try, while a continued branch and its base share none; after the last, everything. */
const DEEPEN_BY = [200, 1000, 5000];
/** Where checks find the changed-file list, one path per line. Under the scratch dir, so never committed. */
export const CHANGED_FILES_FILE = `${SCRATCH_DIR}/changed-files`;
/** Above this, `GUSTWORK_CHANGED_FILES` is left unset (Linux caps one env string at 128 KiB). */
export const MAX_CHANGED_FILES_ENV_BYTES = 64 * 1024;
/** How long a test runner may take to list the affected tests before selection gives way to the full run. */
const SELECTOR_TIMEOUT_SECONDS = 300;
/** How far back from the merge base a coverage map still counts. */
const MAP_LOOKBACK_COMMITS = 200;
const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** After the time limit a check gets SIGTERM, then SIGKILL this many seconds later. */
const CHECK_KILL_GRACE_SECONDS = 5;

/**
 * Wraps a check in coreutils `timeout`, which signals the check's whole process group, so
 * nothing it started keeps running into the agent's turn or the commit. Images without
 * `timeout` run the check unwrapped, limited only by the worker-side backstop.
 */
export function withTimeout(c: { run: string; timeoutSeconds: number }): string {
  return (
    `if command -v timeout >/dev/null 2>&1; then exec timeout -k ${CHECK_KILL_GRACE_SECONDS} ${c.timeoutSeconds} sh -c ${sh(c.run)}; ` +
    `else exec sh -c ${sh(c.run)}; fi`
  );
}

/** "850ms", "4.2s", "1m 5s". */
export function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

/** Lines added and removed from `git diff --shortstat`: " 3 files changed, 212 insertions(+), 40 deletions(-)". */
export function parseShortstat(out: string): { added: number; removed: number } {
  return { added: Number(/(\d+) insertion/.exec(out)?.[1] ?? 0), removed: Number(/(\d+) deletion/.exec(out)?.[1] ?? 0) };
}

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

function tail(s: string, n = 1500): string {
  return s.length > n ? `…${s.slice(-n)}` : s;
}
