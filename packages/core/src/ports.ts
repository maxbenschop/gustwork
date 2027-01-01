import type { ToolCall, ToolSelection } from "./tools";
import type { OwnerShare } from "./review-inbox";
import type { TestMap } from "./test-select";
import type { DocSourceKind } from "./docs";

/**
 * Ports: the interfaces the engine depends on. Concrete adapters live in
 * other packages (@gustwork/sandbox, @gustwork/harness, @gustwork/forge-github,
 * @gustwork/forge-gitlab, @gustwork/gateway) so the engine stays pure and testable.
 */

import type { CommitChecks } from "./readiness";
import type { CodeHostKind } from "./code-host";
import type { AuditJson } from "./audit";
import type { CiCheck, IgnoredCheck } from "./ci";

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** The command printed more than was kept (`maxOutput`): `stdout` is only the end of it. */
  truncated?: boolean;
}

/** An isolated machine an agent can work in (a Docker container, a k8s pod, a Firecracker VM...). */
export interface Sandbox {
  readonly id: string;
  exec(
    cmd: string,
    opts?: {
      cwd?: string;
      env?: Record<string, string>;
      stdin?: string;
      timeoutMs?: number;
      onStdout?: (chunk: string) => void;
      /** Aborting stops the command and everything it started inside the sandbox. */
      signal?: AbortSignal;
      /**
       * How many bytes of stdout, and of stderr, to keep: the last ones, where errors are. Default
       * `MAX_OUTPUT_BYTES`. A caller that needs all of it passes `WHOLE_OUTPUT_BYTES` and checks `truncated`.
       */
      maxOutput?: number;
    },
  ): Promise<ExecResult>;
  /**
   * Starts a long-lived, interactive process: a person's shell (with `pty`) or a raw
   * byte pipe (without). Optional: providers that cannot do this simply have no terminal.
   */
  spawn?(cmd: string[], opts?: SpawnOptions): Promise<SandboxProcess>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  destroy(): Promise<void>;
  /** True when the sandbox came ready-made from a warm pool rather than being started for this run. */
  readonly warm?: boolean;
  /**
   * Marks a sandbox that started before its run (from a warm pool) as that
   * run's, so whatever cleans up after a dead worker can find it.
   */
  adopt?(runId: string): Promise<void>;
}

export interface SpawnOptions {
  cwd?: string;
  env?: Record<string, string>;
  /** Allocate a terminal of this size. Output then arrives on `onData` only. */
  pty?: { cols: number; rows: number; term?: string };
}

/** A running process in a sandbox, as raw bytes. */
export interface SandboxProcess {
  write(data: Uint8Array | string): void;
  /** Closes the process's stdin. */
  end(): void;
  /** No effect without a pty. */
  resize(cols: number, rows: number): void;
  onData(fn: (chunk: Uint8Array) => void): void;
  /** stderr, when there is no pty. */
  onStderr(fn: (chunk: Uint8Array) => void): void;
  onExit(fn: (exitCode: number) => void): void;
  /**
   * Stops reading the output until `resume`, for a reader slower than the process prints: it then
   * waits, as on a full pipe. Without these, what the reader can't take yet stays in the worker's memory.
   */
  pause?(): void;
  resume?(): void;
  /** Stops the process and everything it started, also while it is paused. */
  kill(): void;
}

/** What separates agent code from the machine it runs on, weakest first. */
export type SandboxIsolation = "container" | "sandboxed-container" | "vm";

/** What a sandbox provider can do, shown to admins in Admin → Environments. */
export interface SandboxCapabilities {
  /** "docker", "kubernetes", "firecracker"... */
  provider: string;
  isolation: SandboxIsolation;
  /** One sentence for admins: what the boundary is made of (e.g. "gVisor (RuntimeClass runsc)"). */
  isolationDetail: string;
  /** Repo snapshots: new sandboxes can start from a saved one. */
  snapshots: boolean;
  /** `spawn` with a pty works, so people can open a terminal in a sandbox. */
  terminal: boolean;
  /** What bounds how many sandboxes run at once (e.g. "This host's CPU and memory"). */
  capacity: string;
  /** A hard limit on sandboxes at once, when the provider has one. */
  maxSandboxes?: number;
}

export interface SandboxProvider {
  create(opts: { image?: string; labels?: Record<string, string> }): Promise<Sandbox>;
  capabilities?(): SandboxCapabilities;
  /**
   * Saves a sandbox's filesystem as an image new sandboxes can start from
   * (a repo snapshot). Returns the image reference to pass as `image`.
   */
  snapshot?(sandbox: Sandbox, name: string): Promise<string>;
  /** Deletes a snapshot image. Resolves false when it is still in use; try again later. */
  removeSnapshot?(image: string): Promise<boolean>;
  /**
   * True when `image` is one of this provider's snapshot references rather than an image a person
   * may name. Environments and blueprints must not name one: a snapshot holds one organization's code.
   */
  isSnapshot?(image: string): boolean;
  /**
   * Every snapshot this provider still holds. `name` is the (sanitised) name it was taken under,
   * which starts with `o-<organization id>-w<worker>-` for a repo snapshot, so leftovers can be told apart.
   * With `only`, the caller wants just the snapshots whose name passes it: a provider for which
   * describing a snapshot costs a request leaves the others out. One that lists cheaply may
   * return everything; the caller checks the names again.
   *
   * What is listed may be passed to `removeSnapshot`, so never an image a person made, also not one
   * they made from a snapshot. A provider that can't remove any lists none.
   */
  listSnapshots?(only?: (name: string) => boolean): Promise<{ image: string; name: string }[]>;
}

/** A sandbox as whatever cleans up after dead workers sees it. `idleSince`: a pooled sandbox no run has claimed. */
export interface SandboxInfo {
  id: string;
  runId?: string;
  idleSince?: number;
  /** Its `worker` label: which worker's pool it waits in. */
  worker?: string;
}

/** A provider, started, with what a worker needs around it. */
export interface SandboxBackend {
  provider: SandboxProvider;
  /** The address sandboxes reach this worker's egress proxy at. */
  proxyHost: string;
  /** Every sandbox of this provider, including those a dead worker left behind. */
  list(): Promise<SandboxInfo[]>;
  remove(id: string): Promise<void>;
  close(): Promise<void>;
}

/**
 * How a harness reaches a model. In the worker this is the model gateway and a
 * per-run virtual key, never the provider's own URL and key.
 */
export interface ModelAccess {
  /** e.g. "claude-sonnet-5-5", "gpt-5.5", "qwen3-coder" */
  model: string;
  /** "anthropic" speaks the Anthropic API; "openai" speaks the OpenAI-compatible API (OpenAI, vLLM, Ollama, LiteLLM...). */
  protocol: "anthropic" | "openai";
  baseUrl: string;
  apiKey: string;
  /**
   * Set when the gateway sends this model's calls to a cloud platform (Bedrock, Vertex AI,
   * Azure OpenAI) rather than the vendor's own API. Those accept fewer beta features, so
   * harnesses turn their experimental ones off.
   */
  platform?: "bedrock" | "vertex" | "azure_openai";
  /**
   * Set when the sandbox may reach any address itself. Without it, the model's provider may not open
   * addresses for the agent either, so harnesses turn a search that does so off (gustwork#407).
   */
  openNetwork?: boolean;
}

/** One thing the agent did, streamed while it works: a piece of narration or a tool call. */
export type AgentActivity = { kind: "text"; text: string } | { kind: "tool"; tool: string; target?: string; links?: ToolLink[] };

/** A file a tool call found or read, for the activity trail. */
export type ToolLink = { label: string; url: string };

/** An MCP server as the agent reaches it (Streamable HTTP), already narrowed to the step's tools. */
export interface McpServerAccess {
  name: string;
  url: string;
}

/**
 * Runs an off-the-shelf coding agent (Claude Code, Codex CLI, OpenCode, goose...) headlessly inside a sandbox.
 * `stdout` of the result is the agent's final answer; `onActivity` receives progress while it runs.
 */
export interface Harness {
  readonly name: string;
  run(
    sandbox: Sandbox,
    input: {
      prompt: string;
      model: ModelAccess;
      cwd: string;
      timeoutMs?: number;
      onActivity?: (a: AgentActivity) => void;
      /** The only MCP servers the agent may load. The harness must not load any others. */
      mcpServers?: McpServerAccess[];
      /** Extra environment for the agent process (e.g. how to reach the tool gateway). */
      env?: Record<string, string>;
      /** Aborted when the run is cancelled or a person takes the sandbox over: the agent must stop. */
      signal?: AbortSignal;
    },
  ): Promise<ExecResult>;
}

/** What the tool gateway saw for one call. */
export type ToolCallRecord = {
  server: string;
  tool: string;
  decision: "allowed" | "blocked" | "approval_required";
  /** Why it was blocked. */
  reason?: string;
  /** The `toolCallKey` of the approval this call used up, for calls a person approved. */
  approval?: string;
};

/** What a tool Gustwork serves itself (such as code search) did, in a sentence, with links to what it found. */
export type ToolResultRecord = {
  server: string;
  tool: string;
  /** "Searched code: `PayoutIntent` in 4 repos" */
  summary: string;
  links: ToolLink[];
};

/** One agent step's access to its tools. Close it when the step ends: the access ends with it. */
export interface ToolSession {
  servers: McpServerAccess[];
  env?: Record<string, string>;
  /** Calls that were held for approval during the step. */
  pending(): ToolCall[];
  close(): Promise<void> | void;
}

/**
 * The MCP tool gateway (in the worker). It sits between the agent and the
 * registered MCP servers, hides every tool the step did not select and
 * refuses blocked calls, so a policy holds even if the agent ignores its config.
 */
export interface ToolGateway {
  open(input: {
    step: string;
    tools: ToolSelection[];
    /** Calls a person approved (by `toolCallKey`); each may run once. */
    approved: string[];
    onCall: (c: ToolCallRecord) => void;
    /** Results of tools Gustwork serves itself; registered servers report none. */
    onResult?: (r: ToolResultRecord) => void;
  }): Promise<ToolSession>;
}

/** What a person left for the agent when they gave the sandbox back. */
export interface Handback {
  /** Display name of the person. */
  by: string;
  note: string;
}

/**
 * Lets a person take the sandbox over from the agent in the middle of a run.
 * The worker implements it from `takeovers` rows; the engine pauses at the next
 * safe point, waits for the hand-back and tells the agent what changed.
 */
export interface TakeoverControl {
  /** Set from the moment someone asks to take over until they hand back. */
  takeover(): { by: string; handback: Promise<Handback> } | undefined;
  /** Calls `fn` when someone asks to take over, and at once if someone already has. Returns an unsubscribe function. */
  onTakeover(fn: () => void): () => void;
}

export type CiState = "pending" | "success" | "failure";

/**
 * How a wait for CI ended without handing back to a person: passed; not checked, because it wasn't
 * waited for (the workspace's "Don't wait for CI"), no CI is configured, every check is on the
 * ignore list, no workflow ran for the commit or every check was skipped; or failed with the run's
 * CI fix pushes used up.
 */
export type CiOutcome = "passed" | UncheckedOutcome | "not_fixed";
export type UncheckedOutcome = "not_waited" | "no_ci" | "only_ignored" | "not_run" | "skipped";

export interface CiStatus {
  state: CiState;
  /** Short, agent-readable summary of failing checks (names + log tails). */
  failures: string;
  /** Finished checks that passed, out of all checks, when the forge reports them. */
  checks?: { passed: number; total: number };
  /** Set with "failure" when every check that failed was cancelled: nothing was found wrong with the commit. */
  cancelled?: boolean;
  /**
   * Set with "pending" when nothing that counts has reported on the commit yet, and no required
   * check is being waited for (`awaiting`): no check run, no commit status, no pipeline. The engine moves on after a few minutes of this when the
   * repository has no CI config (ci.ts), instead of waiting out the whole timeout.
   */
  none?: boolean;
  /**
   * Set with `none` when checks have reported on the commit and every one of them is on the
   * ignore list, with no required check left to wait for. The engine gives a check that counts
   * REQUIRED_CHECK_GRACE_MINUTES to turn up (none at all when it already gave up on the required
   * ones), then ends the wait as not checked by CI.
   */
  onlyIgnored?: boolean;
  /**
   * Set with "pending" when CI has nothing to say about the commit: "not_run" (with `none`) when the
   * host started no workflow for it, because their filters leave the change out; "skipped" when every
   * check that counts ended without a verdict, as the jobs of a workflow that leaves out drafts do.
   * The engine waits a few minutes for that to change (NO_CI_GRACE_MINUTES), then ends the wait as
   * not checked by CI: never as passed.
   */
  unchecked?: "not_run" | "skipped";
  /**
   * Set with `none` when the forge knows nothing will report until a person acts, and why: on
   * Azure DevOps, a draft pull request whose only CI is a build validation policy; on GitHub,
   * workflow runs that a maintainer has to approve first. The engine
   * stops for a person with this text after the same few minutes, instead of at the timeout.
   */
  stalled?: string;
  /**
   * Every check on the commit, each with whether the base branch requires it where the host says
   * (gustwork#210). `state`, `failures` and `checks` above are about the checks that count only:
   * the required ones when the host names them, and none on the ignore list (`judgeCi` in ci.ts).
   */
  list?: CiCheck[];
  /** The checks left out of the verdict that failed or are still running. */
  ignored?: IgnoredCheck[];
  /**
   * Set with "pending" when the only thing missing is required checks nothing has reported for
   * yet: their names. Either every check that counts and reported has passed, or no required
   * check has reported at all while some other check has. The engine waits a few minutes for
   * them (REQUIRED_CHECK_GRACE_MINUTES), then asks again with `expectMissing: false`.
   */
  awaiting?: string[];
  /** Set with `awaiting` while a workflow is unfinished that may still bring them: the engine doesn't give up on them before it's done. */
  mayStillCome?: boolean;
}

/**
 * Whether a pull request can merge into its base as it stands. "unknown" is every answer that is
 * not a yes or a no: the host is still working it out, the request is closed, or it can't say.
 * Blocked by a rule, a failing check or a missing approval is still "clean": only the code counts.
 */
export type Mergeable = "clean" | "conflicting" | "unknown";

/** A pull request as the forge sees it now, for keeping a stack's states current after the run. */
export interface PullRequestStatus {
  state: "open" | "closed" | "merged";
  /** The latest decisive review: approvals and change requests, newest per reviewer. */
  review: { state: "approved" | "changes_requested" | "none"; by: string[] };
  additions: number;
  deletions: number;
  /** The branch it merges into. */
  base: string;
  /** Whether its head merges into `base` without conflicts, as the host has last worked out. */
  mergeable: Mergeable;
  /** Its head commit, kept by the forge after a merge even when the branch is deleted: what a restack drops. */
  headSha: string;
  /** Head commit the newest approval was given on: a later push means the review inbox asks for a re-review. */
  approvedSha?: string | null;
  /** When a person (not a bot) first submitted a review. */
  firstReviewedAt?: Date | null;
  /** When it was merged, as the forge records it. */
  mergedAt?: Date | null;
  /**
   * The full SHA of the commit its merge put on the base branch: the merge or squash commit, or the head
   * commit after a fast-forward. Deploy reports are matched by it. Only for a merged one; null when the
   * host doesn't say.
   */
  mergeSha?: string | null;
  /** When it was closed (merged or not), as the forge records it. */
  closedAt?: Date | null;
  /** Whether the host holds it as a draft. Left out where the host can't say; reviewers are requested once it is false. */
  draft?: boolean;
  /**
   * Since when nothing happened on it. Given only by a host that allows few requests an hour
   * (Bitbucket Cloud): the worker then asks about a quiet change less often (`stackSyncDue`). Left
   * out, a change is asked about on every pass.
   */
  quietSince?: Date | null;
}

/**
 * What became of a request for reviewers. One reviewer the host refuses (an unknown name, the
 * change's own author, a team where the host has none) never stops the others.
 */
export interface ReviewersRequested {
  /** The reviewers the host now has on the change, as they were asked for. */
  requested: string[];
  /** One sentence per reviewer the host refused, for the run's log. */
  problems: string[];
}

/**
 * How the worker reaches a repository over git's smart HTTP protocol. It holds
 * a credential, so it must never reach a sandbox: sandboxes get an `Origin`.
 */
export interface GitRemote {
  /** e.g. "https://github.com/owner/name.git" */
  url: string;
  /** Sent with every request upstream, e.g. `authorization`. */
  headers: Record<string, string>;
}

/** The remote a sandbox clones from and pushes to. Holds no git host credential. */
export interface Origin {
  url: string;
  /** Written into the clone's git config (`git clone -c`), e.g. `http.proxy`. */
  gitConfig?: Record<string, string>;
  /**
   * Address prefixes of the code host (`https://github.com/`, `git@github.com:`) that git rewrites
   * to this origin's host with `url.<base>.insteadOf`, so a submodule's address in `.gitmodules`
   * goes through the gateway too (gustwork#208). Not a secret.
   */
  insteadOf?: string[];
}

/** A pull request as it was when it was last pushed to: what a reviewer would have seen. */
export interface PullRequestSnapshot {
  number: number;
  title: string;
  url: string;
  /** The PR's head commit. The diff is base...head, with no later history. */
  headSha: string;
  merged: boolean;
  diff: string;
}

/**
 * The git host: GitHub, GitLab, Azure DevOps or Bitbucket (docs/code-hosts.md). "Pull request" here means
 * the host's own review unit, a merge request on GitLab. Every adapter passes the suite in
 * @gustwork/forge-conformance.
 */
export interface Forge {
  /** Which host this is: what its changes are called and where their refs live (code-host.ts). Left out means GitHub. */
  readonly kind?: CodeHostKind;
  /**
   * True when the host refuses a push that creates or changes a workflow file (`.github/workflows/`)
   * from this credential: a GitHub App, whose tokens carry no `workflows` permission. The engine then
   * hands such a change to a person before pushing (docs/security.md, "GitHub access").
   */
  readonly refusesWorkflowPushes?: boolean;
  /** Asked again for every git request, so an implementation can re-mint an expired token. */
  gitRemote(repo: string): Promise<GitRemote>;
  /**
   * The identity agent commits come from when the workspace names none: the host's own bot account
   * (`<slug>[bot]` and its no-reply address on GitHub with an App). Left out, or undefined, where the
   * host has none; commits then come from `gustwork[bot]` (commit-identity.ts).
   */
  commitAuthor?(repo: string): Promise<{ name: string; email: string } | undefined>;
  /**
   * Opens a change. `labels` are put on it where the host has labels (docs/code-hosts.md), and
   * `reviewers` are requested as `requestReviewers` does. Neither fails the call once the change is
   * open: what the host refused comes back as `problems`, and the reviewers it took as `requested`
   * (empty when the request itself failed), so a run never says it asked someone the host doesn't have.
   */
  /**
   * `headRepo` is the repository `head` is a branch of, when that is a fork of `repo` and not
   * `repo` itself (gustwork#213): the change is opened in `repo`, from the fork. Only where `forks` is true.
   */
  openPullRequest(input: { repo: string; head: string; headRepo?: string; base: string; title: string; body: string; draft?: boolean; labels?: string[]; reviewers?: string[] }): Promise<{ number: number; url: string; problems?: string[]; requested?: string[] }>;
  /** True when the adapter can open and find a change whose head branch lives in a fork (`headRepo`). */
  readonly forks?: boolean;
  /**
   * Asks people to review a change. A reviewer is named as the host names its users (a GitHub
   * login, a GitLab username, an Azure DevOps email or display name, a Bitbucket username), with
   * or without a leading "@", as CODEOWNERS writes them; "org/team" is a team where the host has
   * team reviewers. Asking for someone who is already a reviewer is not a problem.
   */
  requestReviewers(input: { repo: string; pr: number; reviewers: string[] }): Promise<ReviewersRequested>;
  /**
   * `branch` is the branch `ref` (a commit) was pushed to, when the caller knows it: hosts that list builds per branch find them faster.
   * `base` is the branch the change merges into: with it, a host that can say which checks that
   * branch requires marks each check `required`, and only those decide the verdict. `ignore` is
   * check name patterns that never decide it (`parseIgnoredChecks` in ci.ts). A required check
   * that hasn't reported is waited for (`awaiting`) unless `expectMissing` is false: then the
   * verdict is on the checks that did report. If none of those is a required one, every check
   * counts, as on a branch that requires nothing (`judgeCi`); if all of them are on the ignore
   * list, the status is `none` with `onlyIgnored`. A host that knows its own CI started nothing for
   * `ref` says so with `unchecked`, and one that knows a missing check may still come with `mayStillCome`.
   */
  ciStatus(input: { repo: string; ref: string; branch?: string; base?: string; ignore?: readonly string[]; expectMissing?: boolean }): Promise<CiStatus>;
  /**
   * Posts one review: a summary body plus line comments on the new side of the diff.
   * REQUEST_CHANGES may be refused (for example on the bot's own pull request);
   * the forge then posts the same review as a COMMENT.
   */
  postReview(input: { repo: string; pr: number; body: string; event?: ReviewEvent; commitId?: string; comments?: ReviewLineComment[] }): Promise<void>;
  pullRequestStatus(input: { repo: string; pr: number }): Promise<PullRequestStatus>;
  /** The open pull request from `head`, if there is one: a continued stack reuses it instead of opening another. */
  findPullRequest(input: { repo: string; head: string; headRepo?: string }): Promise<{ number: number; url: string; base: string } | undefined>;
  /** Points a pull request at another base branch, after a restack. */
  updatePullRequestBase(input: { repo: string; pr: number; base: string }): Promise<void>;
  /**
   * Marks an open change ready for review (`draft: false`), or makes it a draft again. Doing it to a
   * change that already is what was asked for is not an error. Marking a change ready is what makes
   * the host ask its own reviewers (the code owners on GitHub) and lets it merge; it never merges anything.
   * A host with no drafts (Bitbucket Data Center before 8.18) has nothing to mark ready, and refuses to make a draft.
   */
  setDraft(input: { repo: string; pr: number; draft: boolean }): Promise<void>;
  /** Closes a pull request without merging it. */
  closePullRequest(input: { repo: string; pr: number }): Promise<void>;
  /**
   * Deletes a branch on the host. True when it was there and is gone now; false when the host had no
   * such branch, which is not an error: a clean-up may run twice. The commits go with it unless
   * another ref holds them, so callers decide first that nobody needs the branch (branch-cleanup.ts).
   */
  deleteBranch(input: { repo: string; branch: string }): Promise<boolean>;
  /** The commit a branch points at, to tell whether a repo snapshot is behind. */
  branchHead?(input: { repo: string; branch: string }): Promise<string>;
  /**
   * Branch names to suggest for a base branch, at most `limit` (30 when left out). Every branch
   * whose name starts with `query` is a match; a host may also return names that merely contain it.
   * An empty `query` is any branch. Suggestions, not the full list: a repository can have thousands.
   */
  branches?(input: { repo: string; query?: string; limit?: number }): Promise<string[]>;
  /** The branch the host opens changes against unless told otherwise: `main`, `master`, `trunk`... */
  defaultBranch?(input: { repo: string }): Promise<string>;
  /**
   * The files directly inside `dir` at `ref` whose names match `match`, with their
   * text. A missing directory is an empty list. Used to load a repo's own blueprints.
   */
  readFiles(input: { repo: string; ref: string; dir: string; match: (name: string) => boolean }): Promise<RepoFile[]>;
  /** Bodies of the reviews and review comments already on a pull request, so a re-run can skip what it posted before. */
  reviewHistory(input: { repo: string; pr: number }): Promise<string[]>;
  /** Reads a past pull request and its diff, for reviewer evals. */
  pullRequest(input: { repo: string; number: number }): Promise<PullRequestSnapshot>;
  /**
   * For a host that serves no ref of its own for a change's head over git (Bitbucket Cloud):
   * the ref to fetch it from instead, its source branch. Throws when there is none to fetch
   * (a change from a fork). Hosts with `changeRef` refs leave it out.
   */
  changeHead?(input: { repo: string; pr: number }): Promise<string>;
  /**
   * The review threads people started on a pull request, oldest first: comments on a line of the
   * diff and comments on the change as a whole, each with its replies and whether it is resolved.
   * Threads started by the account Gustwork posts as, or by a bot, are left out. What they say is
   * written by people on the host: untrusted, like every input (feedback.ts).
   *
   * With `own`, the opposite set: only the threads on a line of the diff that the account Gustwork
   * posts as started, its own review findings, so a re-review can follow up on them (review.ts).
   * Never a thread a person or another bot started.
   */
  reviewThreads(input: { repo: string; pr: number; own?: boolean }): Promise<ReviewThread[]>;
  /** Answers a thread from `reviewThreads` (by its `id`) in place. Never resolves it: that is its author's call. */
  replyToReviewThread(input: { repo: string; pr: number; thread: string; body: string }): Promise<void>;
  /**
   * Reacts with 👀 to a `/gustwork fix` comment, so the person who wrote it sees it was picked up.
   * `comment` is `FixComment.id`. Left out where the host has no reactions Gustwork can use:
   * the comment then gets a short reply instead.
   */
  acknowledgeComment?(input: { repo: string; pr: number; comment: string }): Promise<void>;
  /** True when the host can mark a thread resolved and this adapter does it (`resolveThread`). Left out: fixed findings get a reply only. */
  readonly resolvesThreads?: boolean;
  /**
   * Marks a thread resolved on the host. Only ever called for a thread Gustwork itself started
   * (`reviewThreads` with `own`), once a later push fixed its finding: a thread a person opened is
   * theirs to resolve. Resolving a resolved thread is not an error.
   */
  resolveThread?(input: { repo: string; pr: number; thread: string }): Promise<void>;
}

/** One comment of a review thread. */
export interface ReviewThreadComment {
  /** The author as the host names them: a login or a display name. */
  author: string;
  body: string;
  /** Written by the account Gustwork posts as. */
  own: boolean;
}

/** A review thread a person started on a pull request (`Forge.reviewThreads`). */
export interface ReviewThread {
  /** The host's own id for the thread, opaque to callers: what `replyToReviewThread` takes. */
  id: string;
  /** The file it is on, from the repository root. Null for a comment on the change as a whole. */
  path: string | null;
  /**
   * The line on the new side of the diff. Null without `path`, and for a comment on a whole file or a removed line.
   * Hosts differ on whether it follows later pushes: most keep the line the comment was posted on. With `own`,
   * an adapter that knows the code under a thread changed since gives null instead of that old line.
   */
  line: number | null;
  /** Who started it. */
  author: string;
  /** Its first comment. */
  body: string;
  /** Resolved on the host. A comment the host can't resolve (a GitHub conversation comment) never is. */
  resolved: boolean;
  /** The comments after the first, oldest first. */
  replies: ReviewThreadComment[];
}

/** Limits on what `readFiles` fetches, so a repository can't make the worker download much. */
export const READ_FILES_LIMITS = { files: 50, bytes: 64 * 1024 } as const;

export type ReviewEvent = "COMMENT" | "REQUEST_CHANGES";

/** A review comment on `line` (or on `startLine`..`line`) of the new version of `path`. */
export interface ReviewLineComment {
  path: string;
  line: number;
  startLine?: number;
  body: string;
}

export interface RepoFile {
  /** Path from the repository root. */
  path: string;
  content: string;
}

/**
 * The forge refused to show a repository at all (404 or 403 that isn't a rate limit): the
 * GitHub App was uninstalled or the access token lost access to it, or the repository was deleted.
 */
export class RepoUnreachable extends Error {
  constructor(
    readonly repo: string,
    message: string,
  ) {
    super(message);
    this.name = "RepoUnreachable";
  }
}

/** The code host couldn't say whether someone may push, after a few tries: that is not a no, so ask again later (gustwork#464). */
export class PermissionUnknown extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermissionUnknown";
  }
}

/**
 * The forge refused to open a pull request because `head` already has an open one into `base`.
 * Every code host allows one open pull request per pair of branches, and each says so in its
 * own way; adapters turn that answer into this, so a caller can find the open one and reuse it.
 */
export class PullRequestExists extends Error {
  constructor(
    readonly repo: string,
    readonly head: string,
    message: string,
  ) {
    super(message);
    this.name = "PullRequestExists";
  }
}

/**
 * An issue on the code host (GitHub Issues, GitLab issues, Azure Boards work items) that started a
 * session, so results can be posted back to it. Bitbucket has none; a session started from a
 * Bitbucket Cloud issue before Atlassian removed them still names it.
 */
export interface RepoIssueRef {
  tracker: CodeHostKind;
  /**
   * "owner/name" (on GitLab, the project's full path). A work item belongs to an Azure DevOps project,
   * not a repository: this is the repository of the workspace it started work in.
   */
  repo: string;
  number: number;
  url: string;
}

/** A Linear or Jira issue that started a session. */
export interface TicketRef {
  tracker: "linear" | "jira";
  /** The key people know it by: "ENG-123", "PAY-456". */
  key: string;
  /** Linear: the issue's id. Jira: its numeric id. Survives renames and moves, unlike the key. */
  id: string;
  /** The Linear team key or Jira project key the issue was in when work started. */
  project: string;
  url: string;
}

/** An issue in a tracker that started work (docs/issue-trackers.md). */
/** @deprecated The name from when GitHub was the only code host. */
export type GitHubIssueRef = RepoIssueRef;

export type IssueRef = RepoIssueRef | TicketRef;

/** True for an issue that lives on the code host, next to the repository. */
export const isRepoIssue = (issue: IssueRef): issue is RepoIssueRef => issue.tracker !== "linear" && issue.tracker !== "jira";

/** Where an issue sits in its tracker's workflow, as far as Gustwork moves it. */
export type TrackerStatus = "in_progress" | "in_review" | "done";

/** Where work can be started from and reported back to: GitHub Issues, GitLab issues, Linear or Jira. */
export interface IssueTracker {
  comment(issue: IssueRef, body: string): Promise<void>;
  /** Attaches a pull request (or another page) to the issue. Trackers without attachments leave it out. */
  link?(issue: IssueRef, url: string, title: string): Promise<void>;
  /** Moves the issue to the named workflow state, if it can get there from where it is. */
  setStatus?(issue: IssueRef, state: string): Promise<void>;
}

/**
 * Read-only repository history for the readiness report. Separate from
 * `Forge` because only the readiness job needs it.
 */
export interface ForgeInsights {
  /** Every file path on `ref`. */
  listFiles(input: { repo: string; ref: string }): Promise<string[]>;
  /** One file's text on `ref`. */
  readFile(input: { repo: string; ref: string; path: string }): Promise<string>;
  /** The latest `limit` commits on `branch`, newest first, with every check run (re-runs included). */
  checkHistory(input: { repo: string; branch: string; limit: number }): Promise<CommitChecks[]>;
}

/** Plain chat completion, used for reviewers and other non-agentic steps. */
export interface ChatModel {
  /** The model's whole answer. Rejects with `IncompleteAnswer` when there is none, or only a part of one. */
  complete(input: { model: ModelAccess; system: string; user: string }): Promise<string>;
}

/**
 * A model was asked and gave no whole answer: it was cut off at a limit, refused, broke off or wrote
 * nothing. What it did write must not be taken for its answer: half a review reads as a clean one
 * (gustwork#400). The message is a sentence that says why, for people.
 */
export class IncompleteAnswer extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IncompleteAnswer";
  }
}

/** One page of a connected docs source (a file in a docs repo, a Notion page, a Confluence page...). */
export interface DocPage {
  /** Stable id within its source, e.g. a file path or a page id. */
  uri: string;
  title: string;
  /** Where a person opens it; agents cite this. */
  url: string;
  content: string;
}

/** A page a docs source lists, without its content: enough to tell whether it changed since the last sync. */
export interface DocStub {
  /** Stable id within its source, e.g. a file path or a page id. */
  uri: string;
  title: string;
  /** Where a person opens it; agents cite this. */
  url: string;
  /** Changes whenever the page's content or title does: a revision, a modified time, a blob sha. */
  version: string;
}

/**
 * Reads one docs source with the credential it was connected with: a GitHub folder, Notion
 * pages shared with Gustwork, Confluence spaces, Google Drive folders (@gustwork/docs-connectors).
 *
 * Syncs are incremental: the worker lists every page (metadata only, cheap), reads only the
 * ones whose `version` changed, and drops the ones no longer listed (deleted or unshared).
 * Connectors throw `DocsSourceError` so a failed sync can say how to fix it.
 */
export interface DocsConnector {
  /** What this connector can read and as whom, recorded on the source so people can see what was indexed. Read after `list()` finishes. */
  readonly scope: string;
  /** Every page the credential can read now. A page missing here is removed from the index. */
  list(): AsyncIterable<DocStub>;
  /** The page as Markdown, or undefined when it can't be indexed (an unsupported file, gone since listing). */
  read(page: DocStub): Promise<DocBody | undefined>;
}

export interface DocBody {
  /** Markdown or plain text; the index keeps the first MAX_INDEXED_CHARS. */
  content: string;
  /** Replaces the listed title when the content names the page better (a Markdown file's first heading). */
  title?: string;
}

export interface DocHit extends DocPage {
  /** Name of the source it came from. */
  source: string;
  /** Where it came from: GitHub, Notion, Confluence or Google Drive. */
  kind: DocSourceKind;
}

/**
 * Coverage maps for test selection (test-select.ts), per repository and commit. Built by the
 * `map-tests` blueprint or uploaded from the team's CI; the worker stores them in Postgres.
 */
export interface TestMapStore {
  /**
   * The map for the first of `commits` (newest first) that has one, with how many
   * commits it is behind the first.
   */
  find(repo: string, commits: string[]): Promise<{ commit: string; behind: number; map: TestMap } | undefined>;
  save(input: { repo: string; commit: string; map: TestMap; source: "job" | "upload"; runId?: string }): Promise<void>;
}

/** Search over the docs indexed for one workspace. */
export interface DocsSearch {
  search(query: string, limit: number): Promise<DocHit[]>;
}

/** A repository the forge lets Gustwork read, for the code search index. */
export interface CodeRepo {
  /** "owner/name" */
  repo: string;
  defaultBranch: string;
  /** The default branch's newest commit, where the host's list says it: a repository indexed at it needs no look of its own. */
  commit?: string;
  /** Archived on the host: kept in the index until its retention passes (docs/data.md), never re-indexed. */
  archived?: boolean;
}

/** One file of a repository, as read for indexing. */
export interface SourceFile {
  path: string;
  /** Empty when the file was too big to read. */
  bytes: Uint8Array;
  /** Set (to its size) when the file was too big to read. */
  skipped?: number;
}

/**
 * Where the code search indexer reads code (#71): only repositories the forge's
 * credentials can read, never more: GitHub's App installations, or what a GitLab
 * access token can see.
 */
export interface CodeHost {
  /** Web address for links, e.g. https://github.com */
  readonly web: string;
  /** Which host this is, for the shape of its links. Left out means GitHub. */
  readonly kind?: CodeHostKind;
  /** Every repository Gustwork may read. Undefined when the host can't list them (a personal token): index workspace repos only. */
  repos?(): Promise<CodeRepo[]>;
  /** The repository's default branch and the commit it points at. Throws RepoUnreachable when it can't be read. */
  head(repo: string): Promise<{ defaultBranch: string; commit: string }>;
  /** Every file at `commit`. */
  files(repo: string, commit: string): AsyncIterable<SourceFile>;
}

export type RunEvent =
  | { type: "step.started"; step: string; kind: string }
  | { type: "step.finished"; step: string; ok: boolean; detail?: string }
  | { type: "log"; step: string; message: string }
  | { type: "output"; kind: "message" | "plan"; content: string }
  | { type: "agent.activity"; step: string; activity: AgentActivity }
  | { type: "question"; text: string; toolCalls?: ToolCall[] }
  /** A call through the tool gateway: allowed, blocked, or held for approval. */
  | ({ type: "tool.call"; step: string } & ToolCallRecord)
  /** What a tool Gustwork serves itself found (see ToolResultRecord). */
  | ({ type: "tool.result"; step: string } & ToolResultRecord)
  /** The rule files (AGENTS.md, CLAUDE.md, .cursor/rules/*.mdc) attached to an agent step's prompt. */
  | { type: "rules.applied"; step: string; files: string[] }
  /** `reused`: a continued run found the PR an earlier run opened for its branch, and opened nothing new. */
  | { type: "pr.opened"; number: number; url: string; reused?: boolean }
  /**
   * What the review inbox needs about a PR the run opened: its size, files and code owners (read from the base branch).
   * `reused`: the PR was open before this run. `title` is then what this run would have called it, not the PR's
   * title, and the inbox keeps the title and author it already has.
   */
  | {
      type: "pr.facts";
      number: number;
      url: string;
      reused?: boolean;
      title: string;
      base: string;
      head: string;
      headSha: string;
      additions: number;
      deletions: number;
      files: string[];
      owners: OwnerShare[];
      stack: { position: number; total: number };
      /** Who to ask for a review on the host: the configured reviewers, or the code owners of the changed files. */
      reviewers?: string[];
      /** True when they were asked as the PR was opened (it is not a draft). Otherwise the worker asks once it leaves draft. */
      reviewersRequested?: boolean;
      /** Whether this run opened it as a draft. Left out for a reused one: the worker's sync knows what the host holds. */
      draft?: boolean;
    }
  /** The run marked a draft it pushed ready for review: CI passed and its own review had no blocking findings (`readyWhenGreen`). */
  | { type: "pr.ready"; number: number }
  /** The run failed, and what its agent had done so far is on `branch` (its newest commit is `commit`): unfinished, for the next run to build on. */
  | { type: "work.unfinished"; step: string; branch: string; commit: string }
  /** The agent worked through the feedback on a pull request: the commit it pushed (null: no code changed) and its one-line summary. */
  | { type: "feedback.addressed"; number: number; commit: string | null; summary?: string }
  /**
   * The AI review was posted on a PR: how many findings (nits left out), how many blocking, and its summary.
   * `incomplete`: not every reviewer gave an answer that can be read, so the numbers are what is known so far.
   */
  | { type: "review.posted"; number: number; findings: number; blocking: number; body: string; incomplete?: boolean }
  /** The agent starts on the blocking findings of Gustwork's review of a change this run opened: its one attempt (`fixFindings`). */
  | { type: "fix_round.started"; number: number; findings: number }
  /**
   * That attempt is over: how many of the `findings` are confirmed fixed, and how many blocking findings
   * are `left`, ones the fix itself brought in included. `commit`: what was pushed, null when the agent
   * changed nothing. `incomplete`: the review of the fix couldn't be read, so there may be more.
   */
  | { type: "fix_round.finished"; number: number; findings: number; fixed: number; left: number; commit: string | null; incomplete?: boolean }
  /**
   * One local check or autofix command from `.gustwork/config.yml` finished. `attempt` is 1 for the
   * first pass and 2 after the agent's fix attempt. `output` is the tail of a failing command's output.
   * `timedOut` is set when the command hit its `timeoutSeconds` and was killed.
   */
  | { type: "check.finished"; step: string; phase: "autofix" | "check"; name: string; ok: boolean; durationMs: number; attempt: number; timedOut?: boolean; output?: string }
  /**
   * The tests the change affects ran (or the full suite, or none, with `reason`). `files` is
   * what was selected and why, at most MAX_REPORTED_TESTS of them. `total` counts the repository's test files.
   */
  | {
      type: "tests.finished";
      step: string;
      attempt: number;
      ran: "selected" | "full" | "none";
      by?: string;
      count: number;
      total: number;
      files?: { path: string; why: string }[];
      reason?: string;
      note?: string;
      ok?: boolean;
      durationMs?: number;
      timedOut?: boolean;
      output?: string;
    }
  /** The `map-tests` blueprint stored a coverage map for `commit`. */
  | { type: "tests.mapped"; step: string; commit: string; tests: number; files: number }
  /** The full current state of one PR in a stack, sent whenever it changes. */
  | ({ type: "stack.item" } & StackItem)
  /**
   * How one wait for CI ended, for the run page (ci.ts). `fixesUsed` counts the run's CI fix
   * pushes so far; `maxFixes` is the workspace's cap on them, when it has one. `ignored` is the
   * checks that failed or were still running and didn't count: not required, or on an ignore list.
   */
  | { type: "ci.result"; step: string; pr?: number; outcome: CiOutcome; fixesUsed: number; maxFixes?: number; ignored?: IgnoredCheck[] }
  /** The sandbox tried to reach a host that is not on its allowlist (reported once per host and port). */
  | { type: "egress.blocked"; host: string; port: number }
  /** The model gateway moved the run's calls to the next configured model because `from` failed. */
  | { type: "model.fallback"; from: string; to: string; reason: string }
  /** The run went over its model budget; its calls are refused from here on. */
  | { type: "budget.exceeded"; reason: string }
  | { type: "needs_human"; reason: string }
  /** The agent has stopped and `by` has control of the sandbox. */
  | { type: "takeover.started"; step: string; by: string }
  | { type: "takeover.ended"; step: string; by: string; note: string; filesChanged: number }
  /** Someone connected to the sandbox. Written by the worker, not the engine. */
  | { type: "sandbox.session"; by: string; via: "terminal" | "ssh" };

/**
 * Where one PR of a stack is. The engine moves a step through waiting →
 * implementing → ci_running (↔ ci_failed while fixing) → in_review; after the
 * run, syncing with the forge moves it on to changes_requested, approved or merged.
 * A restack (after a PR below merged) moves open PRs through restacking and back.
 */
export type StackState =
  | "waiting"
  | "implementing"
  | "ci_running"
  | "ci_failed"
  | "in_review"
  | "changes_requested"
  | "approved"
  | "merged"
  | "needs_you"
  | "skipped"
  | "restacking"
  | "failed";

// A type, not an interface, so a stack.item event still fits run_events' JSON column.
export type StackItem = {
  /** 1-based place in the stack, bottom first. */
  position: number;
  total: number;
  /** The step's number in the plan ("### PR 3 — ..."). */
  number: number;
  title: string;
  branch: string;
  state: StackState;
  /** A sub-line for the state: "Fixing, round 1 of 1", "No changes needed", or why it needs you. */
  detail?: string;
  pr?: { number: number; url: string };
  checks?: { passed: number; total: number };
  lines?: { added: number; removed: number };
  /** "Gustwork reviewed", "Approved by priya". */
  review?: string;
  /**
   * Set when CI didn't judge the PR the usual way: "unchecked" when CI didn't check it, whatever
   * the reason (`UncheckedOutcome`; `detail` names it), "not_fixed" when CI failed and the run's CI
   * fix pushes were used up, so the PR went on to review as it was.
   */
  ci?: "unchecked" | "not_fixed";
  /** For a PR closed on the forge without merging, with PRs above it: what happens to those. */
  afterClose?: AfterClose;
  /**
   * Set once this run pushed the PR's work and opened (or reused) its PR. Only a checkpoint keeps it:
   * a run resumed after a restart skips the agent for such a PR. It never carries into another run
   * (a retry or a continuation after a question), whose PR is there but whose work must be done again.
   */
  pushed?: boolean;
};

/**
 * What happens to the PRs above one closed by hand. `ask` waits for someone to choose; `drop`,
 * `keep` and `close` are a choice the next restack carries out; `done` means it was carried out.
 * - drop: rebase the PRs above onto the PR below it, without its commits.
 * - keep: point the PR above at the PR below it, so that PR takes over its changes.
 * - close: close the PRs above too, and leave out the steps that never opened one.
 */
export type AfterClose = "ask" | "drop" | "keep" | "close" | "done";
export const AFTER_CLOSE = ["ask", "drop", "keep", "close", "done"] as const satisfies readonly AfterClose[];

export interface Clock {
  sleep(ms: number): Promise<void>;
  now(): number;
}

/** One inbox item, ready to send: links are absolute, text is plain (adapters escape it for their format). */
export interface OutgoingNotification {
  event: string;
  tier: "needs_you" | "updates" | "fyi";
  /** "Needs you", "Mentioned"... always text, never only a colour. */
  reason: string;
  /** What it is about: a session or run name. */
  title: string;
  /** The latest event, or "5 new comments". */
  headline: string;
  /** Detail such as the agent's question. Untrusted: may contain model output. */
  body: string;
  workspace: string | null;
  url: string;
  /** Agent questions get an "Answer" button that opens the session. */
  answerUrl: string | null;
  muteUrl: string | null;
  because: string;
}

export interface NotificationRecipient {
  name: string;
  email: string;
}

/** A way to reach a person outside Gustwork: email (SMTP), Slack DMs, later others. */
export interface NotificationChannel {
  readonly name: "email" | "slack";
  /** Sends one message for one or more items. Throws if delivery failed, so the item is retried. */
  send(to: NotificationRecipient, items: OutgoingNotification[]): Promise<void>;
}

/**
 * One organization's billed usage for one day (UTC), as the hosted service sends it to a billing
 * provider (docs/hosted.md section 4). Sandbox time is the sum of that day's run attempts; storage
 * and seats are the day's sample, null when none was taken. Models are bring-your-own-key and are
 * not billed.
 */
export interface DailyUsage {
  organizationId: string;
  /** YYYY-MM-DD, UTC. */
  day: string;
  sandboxSeconds: number;
  storageBytes: number | null;
  seats: number | null;
}

/**
 * Where daily usage goes for invoicing. Which provider, and the prices, are the owner's decision;
 * the worker sends each organization's day once, and `idempotencyKey` lets a provider drop a
 * repeat after a crash between sending and recording it.
 */
export interface BillingProvider {
  readonly name: string;
  reportDailyUsage(usage: DailyUsage, opts: { idempotencyKey: string }): Promise<void>;
}

/** Where a person's groups come from when the identity provider doesn't send them at sign-in (Google Workspace). */
export interface GroupDirectory {
  /** Group identifiers (for Google Workspace: group emails) the person belongs to. Throws when it can't tell. */
  groupsFor(email: string): Promise<string[]>;
}

/**
 * Where an audit stream sends events (HALL-68, docs/audit-log.md "Streaming"): a webhook, a bucket,
 * syslog, Splunk or Datadog. `send` resolves once the destination accepted every event, and throws
 * otherwise; the worker then retries the same batch. Adapters live in @gustwork/audit-stream.
 */
export interface AuditSink {
  /** For buckets: the object to write (`bucketObjectKey`). Others ignore it. */
  send(events: readonly AuditJson[], opts?: { objectKey?: string }): Promise<void>;
}
