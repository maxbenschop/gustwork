import {
  cutText,
  judgeCi,
  PullRequestExists,
  RepoUnreachable,
  reviewerNames,
  type ReviewersRequested,
  codeHostLinks,
  READ_FILES_LIMITS,
  repoGitPath,
  type CiStatus,
  type CommitChecks,
  type Forge,
  type ForgeInsights,
  type GitRemote,
  type IssueRef,
  type IssueTracker,
  type PullRequestSnapshot,
  type PullRequestStatus,
  type RepoFile,
  type ReviewEvent,
  type ReviewLineComment,
  type ReviewThread,
} from "@gustwork/core";
import { AzureDevOpsClient, AzureDevOpsError, failure, projectApi, repoApi, versioned, type AzureDevOpsOptions } from "./client";
import { fileDiff, type FileDiff } from "./diff";

export * from "./client";
export * from "./code";
export * from "./connection";
export * from "./diff";
export * from "./webhook";
export * from "./zip";

const enc = encodeURIComponent;
const SHA = /^[0-9a-f]{40,64}$/i;
const branchName = (ref: string | undefined | null) => (ref ?? "").replace(/^refs\/heads\//, "");

interface IdentityRef {
  id?: string;
  uniqueName?: string;
  displayName?: string;
  isContainer?: boolean;
}

interface PullRequest {
  pullRequestId: number;
  title: string;
  status: "active" | "abandoned" | "completed" | string;
  isDraft?: boolean;
  sourceRefName: string;
  targetRefName: string;
  createdBy?: IdentityRef;
  creationDate?: string;
  closedDate?: string | null;
  lastMergeSourceCommit?: { commitId: string } | null;
  lastMergeTargetCommit?: { commitId: string } | null;
  lastMergeCommit?: { commitId: string } | null;
  /** How the trial merge into the target went: "succeeded", "conflicts", or "queued", "notSet", "failure", "rejectedByPolicy". */
  mergeStatus?: string;
  reviewers?: (IdentityRef & { vote?: number })[];
}

interface Iteration {
  id: number;
  createdDate?: string;
  sourceRefCommit?: { commitId: string };
  commonRefCommit?: { commitId: string };
  targetRefCommit?: { commitId: string };
}

interface Change {
  changeTrackingId?: number;
  changeType: string;
  item?: { path?: string; isFolder?: boolean; gitObjectType?: string };
  originalPath?: string;
  sourceServerItem?: string;
}

interface Comment {
  id: number;
  content?: string;
  commentType?: string;
  isDeleted?: boolean;
  author?: IdentityRef;
  publishedDate?: string;
}

interface Thread {
  id: number;
  /** "active", "fixed", "wontFix", "closed", "byDesign" or "pending" (their numbers on some servers). A plain comment has none. */
  status?: string | number | null;
  publishedDate?: string;
  isDeleted?: boolean;
  comments?: Comment[];
  /** Where in the diff the thread is; none on a comment about the pull request as a whole. */
  threadContext?: { filePath?: string | null; rightFileStart?: { line?: number } | null; rightFileEnd?: { line?: number } | null } | null;
  properties?: Record<string, { $value?: unknown } | undefined>;
  /** The people its properties name, by the key they use for them. */
  identities?: Record<string, IdentityRef | undefined> | null;
}

interface CommitStatus {
  id?: number;
  state: string;
  description?: string | null;
  targetUrl?: string | null;
  context?: { name?: string; genre?: string | null };
  creationDate?: string | null;
  updatedDate?: string | null;
  iterationId?: number;
}

interface Build {
  id: number;
  status: string;
  result?: string | null;
  sourceVersion?: string;
  sourceBranch?: string;
  definition?: { id: number; name: string };
  /** The variables it was queued with, as JSON. */
  parameters?: string | null;
  startTime?: string | null;
  finishTime?: string | null;
  queueTime?: string | null;
}

/** A branch policy as the policy API lists it. `scope` says which repositories and branches it covers. */
interface PolicyConfiguration {
  isEnabled?: boolean;
  isDeleted?: boolean;
  /** False: the policy is optional, and a pull request completes without it. */
  isBlocking?: boolean;
  type?: { id?: string };
  settings?: {
    /** Build validation: the pipeline it runs, and the name people gave the policy. */
    buildDefinitionId?: number;
    displayName?: string | null;
    /** A status policy: the status a service must post, as `genre/name`. */
    statusName?: string | null;
    statusGenre?: string | null;
    /** Queued by hand only, never automatically. */
    manualQueueOnly?: boolean;
    /** Path filters: the build runs only for changes to these. Empty or missing: every change. */
    filenamePatterns?: string[] | null;
    scope?: { repositoryId?: string | null; refName?: string | null; matchKind?: "Exact" | "Prefix" | "DefaultBranch" | string }[];
  };
}

/** The policy type of build validation. */
const BUILD_POLICY = "0609b952-1397-4640-95ec-e00a01b2c241";
/** The policy type of "Status checks": a status a service outside Azure Pipelines posts to the pull request. */
const STATUS_POLICY = "cbdc66da-9728-4af8-aada-9a5a32e4a226";

/** Whether a policy is on for pull requests into `target` (a full ref name) of the repository `id`. */
function policyApplies(p: PolicyConfiguration, target: string, id: string, defaultBranch: string | undefined): boolean {
  return (
    p.isEnabled !== false &&
    !p.isDeleted &&
    (p.settings?.scope ?? []).some((s) => {
      if (s.repositoryId && s.repositoryId.toLowerCase() !== id.toLowerCase()) return false;
      if (s.matchKind === "DefaultBranch") return target === defaultBranch;
      if (!s.refName) return true;
      return s.matchKind === "Prefix" ? target === s.refName || target.startsWith(`${s.refName.replace(/\/+$/, "")}/`) : target === s.refName;
    })
  );
}

/** Builds are read 200 at a time, for at most 10 pages; active pull requests 100 at a time, for at most 10. */
const BUILDS_PAGE = 200;
const BUILD_PAGES = 10;
const PRS_PAGE = 100;
const PR_PAGES = 10;

/** A vote of 10 approves, 5 approves with suggestions, -5 waits for the author, -10 rejects. */
const APPROVED = (vote: number | undefined) => (vote ?? 0) >= 5;
const BLOCKING = (vote: number | undefined) => (vote ?? 0) < 0;

/** Thread statuses in Azure DevOps' API. */
const THREAD = { active: 1, closed: 4 } as const;

/** Thread statuses that still wait for an answer: active and pending, by name or number. Every other status resolved the thread. */
const THREAD_OPEN = new Set(["", "unknown", "active", "pending", "0", "1", "6"]);

/** What a person wrote in a thread, oldest first: not deleted comments, nor the system's own lines (votes, pushes, status changes). */
const written = (t: Thread) => (t.comments ?? []).filter((c) => !c.isDeleted && (c.commentType ?? "text") === "text").sort((a, b) => a.id - b.id);

/**
 * The id of who cast the vote a thread tells of. The vote names them by a key into the thread's
 * `identities` ("1"); Microsoft's API reference shows an older form, with their id in the vote itself.
 */
function voter(t: Thread): string {
  const named = String(t.properties?.CodeReviewVotedByIdentity?.$value ?? t.properties?.CodeReviewVotedByTfId?.$value ?? "");
  return (t.identities?.[named]?.id ?? named).toLowerCase();
}

/** A person as this adapter names them everywhere: the sign-in name, else the display name. */
const personName = (r: IdentityRef | undefined) => r?.uniqueName || r?.displayName || r?.id || "";

/** Commit and pull request status states that mean CI hasn't finished. */
const STATUS_RUNNING = new Set(["pending"]);
const BUILD_RUNNING = new Set(["notStarted", "inProgress", "postponed", "cancelling", "none"]);

/** Whether a build validates a pull request: what a build validation policy goes by, never a build of the branch. */
const isValidation = (b: Build) => /^refs\/pull\/\d+\/merge$/.test(b.sourceBranch ?? "");

/**
 * The head commit of the pull request a build validates (`System.PullRequest.SourceCommitId`). Its own
 * `sourceVersion` is the trial merge of that commit with the target branch. Undefined for any other build.
 */
function validatedCommit(b: Build): string | undefined {
  try {
    const variables = JSON.parse(b.parameters || "null") as Record<string, unknown> | null;
    const commit = variables?.["system.pullRequest.sourceCommitId"];
    return typeof commit === "string" ? commit.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

/** One CI result, from a status or a build. */
interface Check {
  name: string;
  state: "running" | "passed" | "failed" | "skipped";
  detail: string;
  build?: { project: string; id: number; definition?: number; validation: boolean };
  startedAt: string | null;
  completedAt: string | null;
  conclusion: string | null;
}

function statusCheck(s: CommitStatus): Check | null {
  const name = [s.context?.genre, s.context?.name].filter(Boolean).join("/") || "status";
  const at = s.updatedDate ?? s.creationDate ?? null;
  const base = { name, detail: [s.description, s.targetUrl].filter(Boolean).join("\n"), startedAt: s.creationDate ?? null };
  switch (s.state) {
    case "pending":
      return { ...base, state: "running", completedAt: null, conclusion: null };
    case "succeeded":
      return { ...base, state: "passed", completedAt: at, conclusion: "success" };
    case "notApplicable":
      return { ...base, state: "skipped", completedAt: at, conclusion: "skipped" };
    case "failed":
    case "error":
      return { ...base, state: "failed", completedAt: at, conclusion: "failure" };
    default:
      // notSet: nothing reported.
      return null;
  }
}

function buildCheck(project: string, b: Build): Check {
  const base = { name: b.definition?.name ?? `build ${b.id}`, detail: "", build: { project, id: b.id, definition: b.definition?.id, validation: isValidation(b) }, startedAt: b.startTime ?? b.queueTime ?? null };
  if (BUILD_RUNNING.has(b.status)) return { ...base, state: "running", completedAt: null, conclusion: null };
  const completedAt = b.finishTime ?? null;
  switch (b.result) {
    case "succeeded":
      return { ...base, state: "passed", completedAt, conclusion: "success" };
    // Tasks that may fail without failing the build (continueOnError), like GitLab's allow_failure.
    case "partiallySucceeded":
      return { ...base, state: "passed", completedAt, conclusion: "neutral" };
    case "canceled":
      return { ...base, state: "failed", completedAt, conclusion: "cancelled" };
    default:
      return { ...base, state: "failed", completedAt, conclusion: "failure" };
  }
}

/** Pull request diffs never change once their commits are known, so they are kept for the minute-by-minute status checks. */
const diffCache = new Map<string, Promise<FileDiff[]>>();
const DIFF_CACHE_SIZE = 200;
/** Files beyond these are left out of a pull request's size and diff. */
const MAX_DIFF_FILES = 300;
const MAX_DIFF_FILE_BYTES = 1024 * 1024;

/**
 * Azure DevOps (Services at dev.azure.com, and Server 2020 or newer) over its REST API (7.1, or
 * the newest an older server answers: 7.0 or 6.0) and smart
 * HTTP, with a service principal, a managed identity or a personal access token
 * (docs/code-hosts.md). Repositories are named "organization/project/repository".
 * The credential stays in the worker: sandboxes reach git through the worker's git gateway.
 */
export class AzureDevOpsForge implements Forge, IssueTracker, ForgeInsights {
  readonly kind = "azure-devops";
  private az: AzureDevOpsClient;

  constructor(opts: AzureDevOpsOptions | AzureDevOpsClient) {
    this.az = opts instanceof AzureDevOpsClient ? opts : new AzureDevOpsClient(opts);
  }

  private links() {
    return codeHostLinks("azure-devops", this.az.web);
  }

  async gitRemote(repo: string): Promise<GitRemote> {
    return { url: `${this.az.web}/${repoGitPath("azure-devops", repo).split("/").map(enc).join("/")}`, headers: { authorization: await this.az.authorization() } };
  }

  private pr(repo: string, pr: number): Promise<PullRequest> {
    return this.az.json(repo, "GET", `${repoApi(repo)}/pullrequests/${pr}`) as Promise<PullRequest>;
  }

  async openPullRequest(input: { repo: string; head: string; base: string; title: string; body: string; draft?: boolean; labels?: string[]; reviewers?: string[] }) {
    // Azure DevOps refuses a title over 400 characters and a description over 4,000.
    const description = input.body.length > 4000 ? `${cutText(input.body, 3960)}\n\n…(cut to Azure DevOps' 4,000 characters)` : input.body;
    const created = (await this.az
      .json(input.repo, "POST", `${repoApi(input.repo)}/pullrequests`, {
        sourceRefName: `refs/heads/${input.head}`,
        targetRefName: `refs/heads/${input.base}`,
        title: cutText(input.title, 400) || "Gustwork change",
        description,
        isDraft: input.draft ?? true,
        // Azure DevOps calls them tags, and creates one the project doesn't have yet.
        ...(input.labels?.length ? { labels: input.labels.map((name) => ({ name })) } : {}),
      })
      .catch((err: unknown) => {
        // 409 "TF401179: An active pull request for the source and target branch already exists."
        if (err instanceof AzureDevOpsError && /TF401179/.test(err.message)) throw new PullRequestExists(input.repo, input.head, err.message);
        throw err;
      })) as PullRequest;
    // The pull request is open: a reviewer Azure DevOps refuses must not make the run open it again.
    const asked = input.reviewers?.length
      ? await this.requestReviewers({ repo: input.repo, pr: created.pullRequestId, reviewers: input.reviewers }).catch((err: unknown) => ({ requested: [] as string[], problems: [`Azure DevOps didn't take the review requests: ${(err instanceof Error ? err.message : String(err)).slice(0, 300)}`] }))
      : undefined;
    return { number: created.pullRequestId, url: this.links().change(input.repo, created.pullRequestId), ...(asked?.problems.length ? { problems: asked.problems } : {}), ...(asked ? { requested: asked.requested } : {}) };
  }

  /**
   * A reviewer is whoever Azure DevOps finds for the name: an email address (the sign-in name), a
   * display name, or a group or team ("[Payments]\\Backend"). A name that fits several identities and
   * none exactly is not guessed at. Someone who already reviews keeps their vote.
   */
  async requestReviewers({ repo, pr, reviewers }: { repo: string; pr: number; reviewers: string[] }): Promise<ReviewersRequested> {
    const requested: string[] = [];
    const problems: string[] = [];
    const has = new Set(((await this.pr(repo, pr)).reviewers ?? []).map((r) => r.id?.toLowerCase()));
    for (const name of reviewerNames(reviewers)) {
      const q = new URLSearchParams({ searchFilter: "General", filterValue: name, queryMembership: "None" });
      const found = ((await this.az.json(repo, "GET", `${this.az.identityBase()}/_apis/identities?${q}`)) as { value?: { id: string; providerDisplayName?: string; properties?: { Account?: { $value?: string }; Mail?: { $value?: string } } }[] }).value ?? [];
      const exact = found.filter((i) => [i.providerDisplayName, i.properties?.Account?.$value, i.properties?.Mail?.$value].some((v) => v?.toLowerCase() === name.toLowerCase()));
      const match = exact.length === 1 ? exact[0] : found.length === 1 ? found[0] : undefined;
      if (!match) {
        problems.push(found.length ? `Azure DevOps has several identities for ${name}; name the reviewer by email address` : `Azure DevOps has nobody called ${name} to request a review from`);
        continue;
      }
      if (!has.has(match.id.toLowerCase())) {
        try {
          await this.az.json(repo, "PUT", `${repoApi(repo)}/pullrequests/${pr}/reviewers/${encodeURIComponent(match.id)}`, { vote: 0 });
        } catch (err) {
          if (!(err instanceof AzureDevOpsError) || err.status !== 400) throw err;
          problems.push(`Azure DevOps didn't request a review from ${name}: ${err.message.slice(0, 200)}`);
          continue;
        }
        has.add(match.id.toLowerCase());
      }
      requested.push(name);
    }
    return { requested, problems };
  }

  async findPullRequest({ repo, head }: { repo: string; head: string }) {
    const q = new URLSearchParams({ "searchCriteria.sourceRefName": `refs/heads/${head}`, "searchCriteria.status": "active", $top: "1" });
    const [pr] = await this.az.list<PullRequest>(repo, `${repoApi(repo)}/pullrequests?${q}`, 1);
    return pr ? { number: pr.pullRequestId, url: this.links().change(repo, pr.pullRequestId), base: branchName(pr.targetRefName) } : undefined;
  }

  async updatePullRequestBase({ repo, pr, base }: { repo: string; pr: number; base: string }) {
    await this.az.json(repo, "PATCH", `${repoApi(repo)}/pullrequests/${pr}`, { targetRefName: `refs/heads/${base}` });
  }

  /** "Publish" in Azure DevOps' own words. Leaving draft is also what starts a branch's build validation policy. */
  async setDraft({ repo, pr, draft }: { repo: string; pr: number; draft: boolean }) {
    await this.az.json(repo, "PATCH", `${repoApi(repo)}/pullrequests/${pr}`, { isDraft: draft });
  }

  async closePullRequest({ repo, pr }: { repo: string; pr: number }) {
    await this.az.json(repo, "PATCH", `${repoApi(repo)}/pullrequests/${pr}`, { status: "abandoned" });
  }

  async deleteBranch({ repo, branch }: { repo: string; branch: string }) {
    const name = `refs/heads/${branch}`;
    const refs = await this.az.list<{ name: string; objectId: string }>(repo, `${repoApi(repo)}/refs?filter=${enc(`heads/${branch}`)}`, 1);
    const ref = refs.find((r) => r.name === name);
    if (!ref) return false;
    // A ref is deleted by moving it from the commit it is on to the zero id.
    const answer = (await this.az.json(repo, "POST", `${repoApi(repo)}/refs`, [{ name, oldObjectId: ref.objectId, newObjectId: "0".repeat(40) }])) as { value?: { success?: boolean; updateStatus?: string }[] } | null;
    const refused = answer?.value?.find((r) => r.success === false);
    if (refused) throw new AzureDevOpsError(409, `Azure DevOps didn't delete the branch ${branch} of ${repo}: ${refused.updateStatus ?? "refused"}`);
    return true;
  }

  async branchHead({ repo, branch }: { repo: string; branch: string }) {
    const refs = await this.az.list<{ name: string; objectId: string }>(repo, `${repoApi(repo)}/refs?filter=${enc(`heads/${branch}`)}`, 1);
    const ref = refs.find((r) => r.name === `refs/heads/${branch}`);
    if (!ref) throw new AzureDevOpsError(404, `${repo} has no branch ${branch}`);
    return ref.objectId;
  }

  async branches({ repo, query = "", limit = 30 }: { repo: string; query?: string; limit?: number }): Promise<string[]> {
    // `filter` is a prefix of the ref's name after `refs/`.
    const refs = await this.az.list<{ name: string }>(repo, `${repoApi(repo)}/refs?filter=${enc(`heads/${query}`)}&$top=${Math.min(limit, 100)}`, 1);
    return refs.map((r) => r.name.replace(/^refs\/heads\//, "")).slice(0, limit);
  }

  async defaultBranch({ repo }: { repo: string }): Promise<string> {
    const r = (await this.az.json(repo, "GET", repoApi(repo))) as { defaultBranch?: string };
    if (!r.defaultBranch) throw new Error(`${repo} has no default branch`);
    return r.defaultBranch.replace(/^refs\/heads\//, "");
  }

  /**
   * Every status on the commit (latest per context), the Azure Pipelines builds of the commit
   * (including build validation runs for a pull request whose head it is), and the statuses
   * posted to such a pull request. Pending while any is unfinished or none has reported.
   *
   * `branch` is the branch the commit was pushed to: with it, builds and pull requests are asked
   * for by branch, however many others the project has (#201).
   */
  async ciStatus({ repo, ref, branch, base, ignore, expectMissing }: { repo: string; ref: string; branch?: string; base?: string; ignore?: readonly string[]; expectMissing?: boolean }): Promise<CiStatus> {
    const prs = await this.pullRequestsAt(repo, ref, branch);
    const [found, required] = await Promise.all([this.checksFor(repo, ref, branch, prs), base === undefined ? undefined : this.requiredPolicies(repo, base)]);
    type Judged = { name: string; state: "pending" | "passed" | "failed"; required?: boolean; skipped?: boolean; cancelled?: boolean; expected?: boolean; check?: Check };
    const checks: Judged[] = found.map((c) => ({
      name: c.name,
      state: c.state === "running" ? ("pending" as const) : c.state === "failed" ? ("failed" as const) : ("passed" as const),
      ...(required ? { required: c.build ? c.build.definition !== undefined && required.builds.has(c.build.definition) : required.statuses.has(c.name.toLowerCase()) } : {}),
      ...(c.state === "skipped" ? { skipped: true } : {}),
      ...(c.conclusion === "cancelled" ? { cancelled: true } : {}),
      check: c,
    }));
    if (required && expectMissing !== false) {
      // A required policy nothing has reported for yet is waited for, where Azure DevOps starts it by itself:
      // not build validation that is queued by hand or for some paths only, and none at all for a draft.
      // On a published pull request a build of the branch by the same pipeline doesn't stand in for it.
      const draft = prs.some((p) => p.isDraft);
      const reported = (definition: number) => found.some((c) => c.build?.definition === definition && (c.build.validation || !prs.length));
      for (const [definition, b] of required.builds) if (b.starts && !draft && !reported(definition)) checks.push({ name: b.name, state: "pending", required: true, expected: true });
      for (const [key, name] of required.statuses) if (!found.some((c) => !c.build && c.name.toLowerCase() === key)) checks.push({ name, state: "pending", required: true, expected: true });
    }
    const status = await judgeCi(checks, { ignore }, async ({ name, check: c }, i) => {
      const log = c?.build && i < 5 ? await this.buildLog(repo, c.build.id) : "";
      return `- ${name}: failed\n${(c?.detail ?? "").slice(0, 1500)}\n${log}`.trimEnd();
    });
    if (!status.none) return status;
    const stalled = await this.draftWithoutValidation(repo, ref, prs);
    return { ...status, ...(stalled ? { stalled } : {}) };
  }

  /**
   * What a pull request into `base` must pass to complete: the build validation policies and the
   * status policies that are enabled and required (not "optional") for that branch. Undefined
   * when there are none, or the project's policies can't be read: every check then counts.
   */
  private async requiredPolicies(repo: string, base: string): Promise<{ builds: Map<number, { name: string; starts: boolean }>; statuses: Map<string, string> } | undefined> {
    let policies: PolicyConfiguration[];
    try {
      policies = await this.az.list<PolicyConfiguration>(repo, `${projectApi(repo)}/policy/configurations`, 5);
    } catch (err) {
      // Not allowed to read policies, or the project has none to list. Anything else fails the poll, which is tried again.
      // (A repository that is really gone has failed the calls before this one.)
      if (err instanceof RepoUnreachable || (err instanceof AzureDevOpsError && [401, 403, 404].includes(err.status))) return undefined;
      throw err;
    }
    const { id, defaultBranch } = await this.repository(repo);
    const builds = new Map<number, { name: string; starts: boolean }>();
    const statuses = new Map<string, string>();
    for (const p of policies) {
      if (p.isBlocking === false || !policyApplies(p, `refs/heads/${base}`, id, defaultBranch)) continue;
      const s = p.settings ?? {};
      if (p.type?.id === BUILD_POLICY && s.buildDefinitionId !== undefined) {
        // Queued by hand, or for some paths only: it may never start for this change, so it isn't waited for before it does.
        const starts = !s.manualQueueOnly && !(s.filenamePatterns ?? []).filter(Boolean).length;
        const seen = builds.get(s.buildDefinitionId);
        builds.set(s.buildDefinitionId, { name: s.displayName || seen?.name || `build validation ${s.buildDefinitionId}`, starts: starts || !!seen?.starts });
      } else if (p.type?.id === STATUS_POLICY && s.statusName) {
        const name = [s.statusGenre, s.statusName].filter(Boolean).join("/");
        statuses.set(name.toLowerCase(), name);
      }
    }
    return builds.size + statuses.size ? { builds, statuses } : undefined;
  }

  private async checksFor(repo: string, sha: string, branch: string | undefined, prs: PullRequest[]): Promise<Check[]> {
    const statuses = await this.az.list<CommitStatus>(repo, `${repoApi(repo)}/commits/${enc(sha)}/statuses?latestOnly=true&top=1000`, 3);
    const out = statuses.map(statusCheck).filter((c): c is Check => c !== null);
    // Branch builds of the commit, and the build validation runs of the pull requests it heads.
    const refs = [branch === undefined ? undefined : `refs/heads/${branch}`, ...prs.map((p) => `refs/pull/${p.pullRequestId}/merge`)];
    const found = new Map<number, Build>();
    for (const ref of refs) for (const b of await this.builds(repo, { sha, ref })) found.set(b.id, b);
    // The latest build of each pipeline: build ids only go up. One that validates the pull request goes before one of the branch.
    const latest = new Map<number, Build>();
    for (const b of [...found.values()].sort((x, y) => y.id - x.id)) {
      const pipeline = b.definition?.id ?? b.id;
      const newer = latest.get(pipeline);
      if (!newer || (isValidation(b) && !isValidation(newer))) latest.set(pipeline, b);
    }
    out.push(...[...latest.values()].map((b) => buildCheck(repo, b)));
    out.push(...(await this.pullRequestStatuses(repo, prs)));
    return out;
  }

  /**
   * Azure Pipelines builds (newest first) of a branch, or of a commit: built from it, or the build
   * validation of a pull request whose head it is. A commit's builds are looked for on `ref` (its
   * branch, or a pull request's `refs/pull/<n>/merge`); without one, among the repository's
   * newest. Every page is followed: a busy branch has more than one (#201).
   */
  private async builds(repo: string, by: { sha: string; ref?: string } | { branch: string }): Promise<Build[]> {
    const id = await this.repositoryId(repo);
    const ref = "branch" in by ? `refs/heads/${by.branch}` : by.ref;
    const q = new URLSearchParams({ repositoryId: id, repositoryType: "TfsGit", queryOrder: "queueTimeDescending", $top: String(BUILDS_PAGE), ...(ref ? { branchName: ref } : {}) });
    let builds: Build[];
    try {
      builds = await this.az.list<Build>(repo, `${projectApi(repo)}/build/builds?${q}`, "branch" in by ? 1 : BUILD_PAGES);
    } catch (err) {
      // Pipelines turned off for the project, or no permission to read builds: statuses still count.
      if (err instanceof AzureDevOpsError && (err.status === 404 || err.status === 403)) return [];
      throw err;
    }
    if ("branch" in by) return builds;
    const sha = by.sha.toLowerCase();
    return builds.filter((b) => b.sourceVersion?.toLowerCase() === sha || validatedCommit(b) === sha);
  }

  private repoIds = new Map<string, Promise<{ id: string; projectId: string; defaultBranch?: string }>>();

  /** The repository's id and its project's, which some APIs need instead of names. */
  repository(repo: string): Promise<{ id: string; projectId: string; defaultBranch?: string }> {
    const key = repo.toLowerCase();
    let p = this.repoIds.get(key);
    if (!p) {
      p = (this.az.json(repo, "GET", repoApi(repo)) as Promise<{ id: string; project: { id: string }; defaultBranch?: string }>).then((r) => ({ id: r.id, projectId: r.project.id, defaultBranch: r.defaultBranch }));
      p.catch(() => this.repoIds.get(key) === p && this.repoIds.delete(key));
      this.repoIds.set(key, p);
    }
    return p;
  }

  private async repositoryId(repo: string) {
    return (await this.repository(repo)).id;
  }

  /**
   * The active pull requests whose head is `sha` (three at most). With the branch it was pushed
   * to they are asked for by source branch; without, the repository's active ones are paged
   * through (`$skip`: this listing has no continuation token).
   */
  private async pullRequestsAt(repo: string, sha: string, branch?: string): Promise<PullRequest[]> {
    const out: PullRequest[] = [];
    for (let page = 0; page < (branch === undefined ? PR_PAGES : 1); page++) {
      const q = new URLSearchParams({ "searchCriteria.status": "active", ...(branch === undefined ? {} : { "searchCriteria.sourceRefName": `refs/heads/${branch}` }), $top: String(PRS_PAGE), $skip: String(page * PRS_PAGE) });
      const prs = await this.az.list<PullRequest>(repo, `${repoApi(repo)}/pullrequests?${q}`, 1);
      out.push(...prs.filter((p) => p.lastMergeSourceCommit?.commitId.toLowerCase() === sha.toLowerCase()));
      if (prs.length < PRS_PAGE || out.length >= 3) break;
    }
    return out.slice(0, 3);
  }

  /** Statuses posted to pull requests, latest per context, for their newest iteration. */
  private async pullRequestStatuses(repo: string, prs: PullRequest[]): Promise<Check[]> {
    const out: Check[] = [];
    for (const pr of prs) {
      const statuses = await this.az.list<CommitStatus>(repo, `${repoApi(repo)}/pullrequests/${pr.pullRequestId}/statuses`, 1);
      if (!statuses.length) continue;
      const iterations = await this.iterations(repo, pr.pullRequestId);
      const newest = iterations.at(-1)?.id;
      const latest = new Map<string, CommitStatus>();
      for (const s of statuses.sort((a, b) => (a.id ?? 0) - (b.id ?? 0))) {
        if (s.iterationId !== undefined && s.iterationId !== newest) continue;
        latest.set(`${s.context?.genre ?? ""}/${s.context?.name ?? ""}`, s);
      }
      out.push(...[...latest.values()].map(statusCheck).filter((c): c is Check => c !== null));
    }
    return out;
  }

  /**
   * Why nothing reports on `sha`, when it is this: its pull request is a draft and the branch it
   * targets has a build validation policy. Azure DevOps doesn't queue build validation for a
   * draft, so waiting would only end at the timeout (#201). Undefined when that isn't the case
   * or the policies can't be read.
   */
  private async draftWithoutValidation(repo: string, sha: string, prs: PullRequest[]): Promise<string | undefined> {
    const draft = prs.find((p) => p.isDraft);
    if (!draft) return undefined;
    let policies: PolicyConfiguration[];
    try {
      policies = await this.az.list<PolicyConfiguration>(repo, `${projectApi(repo)}/policy/configurations?policyType=${BUILD_POLICY}`, 5);
    } catch (err) {
      if (err instanceof AzureDevOpsError) return undefined;
      throw err;
    }
    const { id, defaultBranch } = await this.repository(repo);
    const target = draft.targetRefName;
    // Queued by hand only: publishing the pull request wouldn't start it either.
    const applies = (p: PolicyConfiguration) => !p.settings?.manualQueueOnly && policyApplies(p, target, id, defaultBranch);
    const applying = policies.filter(applies);
    if (!applying.length) return undefined;
    const ready = `To have Gustwork open pull requests ready for review, set \`draft: false\` on the blueprint's \`open_pr\` step.`;
    const filters = applying.map((p) => (p.settings?.filenamePatterns ?? []).filter(Boolean));
    if (filters.every((f) => f.length > 0)) {
      // Every policy runs for some paths only. Whether this change touches them isn't known here, so don't promise a build.
      const paths = [...new Set(filters.flat())].slice(0, 6).join(", ");
      return `Nothing reported on ${sha.slice(0, 7)}, and pull request ${draft.pullRequestId} is a draft: Azure DevOps doesn't run build validation for draft pull requests. ${branchName(target)} has a build validation policy for changes to ${paths} only. If this change touches those paths, publish the pull request (or queue the build from its menu), then start the run again. If it doesn't, no build will run for it: give the pipeline a CI trigger for the run's branches, or turn on "Don't wait for CI" in the workspace's settings. ${ready}`;
    }
    return `Nothing reported on ${sha.slice(0, 7)}, and nothing will while pull request ${draft.pullRequestId} is a draft: ${branchName(target)} has a build validation policy, and Azure DevOps doesn't run build validation for draft pull requests. Publish the pull request (or queue the build from its menu), then start the run again. ${ready}`;
  }

  /** The end of a failed build's first failed step, with every error Azure Pipelines recorded. */
  private async buildLog(repo: string, build: number): Promise<string> {
    try {
      const timeline = (await this.az.json(repo, "GET", `${projectApi(repo)}/build/builds/${build}/timeline`)) as { records?: { type: string; name: string; result?: string | null; log?: { id: number } | null; issues?: { type: string; message: string }[] | null }[] };
      const failed = (timeline.records ?? []).filter((r) => r.result === "failed" && r.type === "Task");
      const errors = failed.flatMap((r) => (r.issues ?? []).filter((i) => i.type === "error").map((i) => `${r.name}: ${i.message}`)).join("\n");
      const first = failed.find((r) => r.log);
      let log = "";
      if (first?.log) {
        const res = await this.az.request("GET", versioned(`${projectApi(repo)}/build/builds/${build}/logs/${first.log.id}`), undefined, { accept: "text/plain" });
        if (res.ok) log = cleanLog(await res.text()).slice(-2500);
      }
      return [errors.slice(0, 1500), log].filter(Boolean).join("\n");
    } catch {
      return "";
    }
  }

  async iterations(repo: string, pr: number): Promise<Iteration[]> {
    return (await this.az.list<Iteration>(repo, `${repoApi(repo)}/pullrequests/${pr}/iterations`, 1)).sort((a, b) => a.id - b.id);
  }

  /** The files an iteration changes, compared with the pull request's base. */
  private async changes(repo: string, pr: number, iteration: number): Promise<Change[]> {
    const out: Change[] = [];
    for (let skip = 0, pages = 0; pages < 10; pages++) {
      const page = (await this.az.json(repo, "GET", `${repoApi(repo)}/pullrequests/${pr}/iterations/${iteration}/changes?$compareTo=0&$top=1000&$skip=${skip}`)) as { changeEntries?: Change[]; nextSkip?: number };
      out.push(...(page.changeEntries ?? []));
      if (!page.nextSkip || page.nextSkip <= skip) break;
      skip = page.nextSkip;
    }
    return out.filter((c) => c.item?.path && !c.item.isFolder && (c.item.gitObjectType ?? "blob") === "blob");
  }

  /**
   * Posts one review. Azure DevOps has no review to group comments in: each finding is a thread
   * on its line, and the summary a thread of its own. Every comment's place is checked before
   * anything is posted, and what was posted is deleted again if a later comment fails.
   */
  async postReview(input: { repo: string; pr: number; body: string; event?: ReviewEvent; commitId?: string; comments?: ReviewLineComment[] }) {
    const { repo, pr, body, event = "COMMENT", commitId, comments = [] } = input;
    const base = `${repoApi(repo)}/pullrequests/${pr}`;
    let threads: unknown[] = [];
    if (comments.length) {
      const iterations = await this.iterations(repo, pr);
      // The reviewer read `commitId`; if the branch moved on since, comment on that iteration.
      const iteration = (commitId && iterations.find((i) => i.sourceRefCommit?.commitId.toLowerCase() === commitId.toLowerCase())) || iterations.at(-1);
      if (!iteration) throw new AzureDevOpsError(409, `Azure DevOps has no iteration of ${repo}!${pr} yet`);
      const changes = await this.changes(repo, pr, iteration.id);
      threads = comments.map((c) => {
        const change = changes.find((x) => x.item!.path === `/${c.path}`);
        if (!change || change.changeType.includes("delete")) throw new AzureDevOpsError(422, `${c.path} is not part of the diff`);
        if (!Number.isInteger(c.line) || c.line < 1) throw new AzureDevOpsError(422, `${c.path}:${c.line} is not a line`);
        const start = c.startLine && c.startLine < c.line && c.startLine >= 1 ? c.startLine : c.line;
        return {
          comments: [{ parentCommentId: 0, content: c.body, commentType: 1 }],
          status: THREAD.active,
          threadContext: { filePath: `/${c.path}`, rightFileStart: { line: start, offset: 1 }, rightFileEnd: { line: c.line, offset: 1 } },
          pullRequestThreadContext: { changeTrackingId: change.changeTrackingId, iterationContext: { firstComparingIteration: 1, secondComparingIteration: iteration.id } },
        };
      });
    }
    // A change request stays open until someone resolves it; otherwise the summary needs no answer.
    if (body) threads.push({ comments: [{ parentCommentId: 0, content: body, commentType: 1 }], status: event === "REQUEST_CHANGES" ? THREAD.active : THREAD.closed });

    const posted: { thread: number; comment: number }[] = [];
    try {
      for (const t of threads) {
        const created = (await this.az.json(repo, "POST", `${base}/threads`, t)) as Thread;
        posted.push({ thread: created.id, comment: created.comments?.[0]?.id ?? 1 });
      }
    } catch (err) {
      for (const p of posted) await this.az.json(repo, "DELETE", `${base}/threads/${p.thread}/comments/${p.comment}`).catch(() => {});
      throw err;
    }
    // "Waiting for author" from Gustwork itself, never on its own pull request (it would block its own work).
    if (event === "REQUEST_CHANGES") {
      const [me, current] = await Promise.all([this.az.identity(), this.pr(repo, pr)]);
      if (current.createdBy?.id?.toLowerCase() !== me.id) await this.az.json(repo, "PUT", `${base}/reviewers/${enc(me.id)}`, { vote: -5 }).catch(() => {});
    }
  }

  private threads(repo: string, pr: number): Promise<Thread[]> {
    return this.az.list<Thread>(repo, `${repoApi(repo)}/pullrequests/${pr}/threads`, 3);
  }

  /**
   * Bodies of the comments Gustwork itself posted. Everyone else's are ignored: anyone on the
   * pull request could otherwise write a `gustwork:finding` marker and hide the findings on those lines.
   */
  async reviewHistory({ repo, pr }: { repo: string; pr: number }): Promise<string[]> {
    const me = await this.az.identity();
    const threads = await this.threads(repo, pr);
    return threads.flatMap((t) => (t.isDeleted ? [] : (t.comments ?? []))).filter((c) => !c.isDeleted && c.commentType !== "system" && c.author?.id?.toLowerCase() === me.id && c.content).map((c) => c.content!);
  }

  /**
   * The threads people started on the pull request, oldest first: comments on a line and
   * comments on the pull request as a whole are both threads in Azure DevOps. Threads Gustwork
   * started (its findings and summaries) and the system's (votes, pushes) are left out.
   */
  async reviewThreads({ repo, pr, own: ownOnly = false }: { repo: string; pr: number; own?: boolean }): Promise<ReviewThread[]> {
    const [me, threads] = await Promise.all([this.az.identity(), this.threads(repo, pr)]);
    const own = (c: Comment) => c.author?.id?.toLowerCase() === me.id;
    const found: { at: number; id: number; thread: ReviewThread }[] = [];
    for (const t of threads) {
      if (t.isDeleted) continue;
      const [first, ...rest] = written(t);
      // A thread whose first comment is gone has nothing to answer; one without an author is the system's.
      if (!first || !first.author?.id || !first.content?.trim()) continue;
      const path = t.threadContext?.filePath?.replace(/^\/+/, "") || null;
      // With `ownOnly`, Gustwork's own findings instead: its threads on a line, never a person's.
      if (ownOnly ? !own(first) || !path : own(first)) continue;
      const line = t.threadContext?.rightFileStart?.line;
      found.push({
        at: Date.parse(first.publishedDate ?? t.publishedDate ?? "") || 0,
        id: t.id,
        thread: {
          id: String(t.id),
          path,
          line: path && typeof line === "number" && line > 0 ? line : null,
          author: personName(first.author),
          body: first.content,
          resolved: !THREAD_OPEN.has(String(t.status ?? "").toLowerCase()),
          replies: rest.filter((c) => c.content).map((c) => ({ author: personName(c.author), body: c.content!, own: own(c) })),
        },
      });
    }
    return found.sort((a, b) => a.at - b.at || a.id - b.id).map((f) => f.thread);
  }

  /** Answers a thread as a reply to its first comment. The thread's status is left as it is: resolving is its author's call. */
  async replyToReviewThread({ repo, pr, thread, body }: { repo: string; pr: number; thread: string; body: string }): Promise<void> {
    if (!/^[1-9]\d{0,15}$/.test(thread)) throw new Error(`not an Azure DevOps review thread: ${thread}`);
    const at = `${repoApi(repo)}/pullrequests/${pr}/threads/${thread}`;
    const t = (await this.az.json(repo, "GET", at)) as Thread;
    const first = written(t)[0];
    if (t.isDeleted || !first) throw new AzureDevOpsError(404, `Azure DevOps has no thread ${thread} to answer on ${repo}!${pr}`);
    await this.az.json(repo, "POST", `${at}/comments`, { parentCommentId: first.id, content: body, commentType: "text" });
  }

  readonly resolvesThreads = true;

  /** Sets the thread's status to "fixed", which Azure DevOps shows as "Resolved". */
  async resolveThread({ repo, pr, thread }: { repo: string; pr: number; thread: string }): Promise<void> {
    if (!/^[1-9]\d{0,15}$/.test(thread)) throw new Error(`not an Azure DevOps review thread: ${thread}`);
    await this.az.json(repo, "PATCH", `${repoApi(repo)}/pullrequests/${pr}/threads/${thread}`, { status: "fixed" });
  }

  /**
   * The pull request, its reviewers' votes, and its size. Who approved and who asked for changes
   * are the votes standing now, Gustwork's own left out; the threads say when each was cast.
   */
  async pullRequestStatus({ repo, pr }: { repo: string; pr: number }): Promise<PullRequestStatus> {
    const [me, p] = await Promise.all([this.az.identity(), this.pr(repo, pr)]);
    const people = (p.reviewers ?? []).filter((r) => !r.isContainer && r.id?.toLowerCase() !== me.id);
    const name = personName;
    const blocking = people.filter((r) => BLOCKING(r.vote)).map(name);
    const approvals = people.filter((r) => APPROVED(r.vote)).map(name);
    const review: PullRequestStatus["review"] = blocking.length ? { state: "changes_requested", by: blocking } : approvals.length ? { state: "approved", by: approvals } : { state: "none", by: [] };
    const headSha = p.lastMergeSourceCommit?.commitId ?? "";

    const [threads, iterations] = await Promise.all([this.threads(repo, pr), this.iterations(repo, pr)]);
    const author = p.createdBy?.id?.toLowerCase();
    const votes = threads
      .filter((t) => t.properties?.CodeReviewThreadType?.$value === "VoteUpdate")
      .map((t) => ({ by: voter(t), vote: Number(t.properties?.CodeReviewVoteResult?.$value ?? 0), at: Date.parse(t.publishedDate ?? "") }))
      .filter((v) => v.by && v.by !== me.id && !Number.isNaN(v.at));
    // A person's first vote or comment. The author's own comments, and Gustwork's, are not reviews.
    const commented = threads
      .flatMap((t) => (t.isDeleted ? [] : (t.comments ?? [])))
      .filter((c) => !c.isDeleted && c.commentType !== "system" && c.author?.id && ![me.id, author].includes(c.author.id.toLowerCase()))
      .map((c) => Date.parse(c.publishedDate ?? ""))
      .filter((t) => !Number.isNaN(t));
    const times = [...votes.filter((v) => v.vote !== 0).map((v) => v.at), ...commented];
    const firstReviewedAt = times.length ? new Date(Math.min(...times)) : null;

    // The newest approval still standing, and the newest version pushed before it was given.
    let approvedSha: string | null = null;
    if (review.state === "approved") {
      const approvers = new Set(people.filter((r) => APPROVED(r.vote)).map((r) => r.id!.toLowerCase()));
      const given = votes.filter((v) => approvers.has(v.by) && APPROVED(v.vote)).map((v) => v.at);
      const newest = given.length ? Math.max(...given) : NaN;
      const before = Number.isNaN(newest) ? undefined : iterations.filter((i) => Date.parse(i.createdDate ?? "") <= newest).at(-1);
      approvedSha = before?.sourceRefCommit?.commitId ?? headSha;
    }

    const counted = await this.diff(repo, pr, iterations.at(-1)).catch(() => [] as FileDiff[]);
    const closed = p.closedDate && p.status !== "active" ? new Date(p.closedDate) : null;
    return {
      state: p.status === "completed" ? "merged" : p.status === "abandoned" ? "closed" : "open",
      review,
      additions: counted.reduce((n, f) => n + f.additions, 0),
      deletions: counted.reduce((n, f) => n + f.deletions, 0),
      base: branchName(p.targetRefName),
      mergeable: p.status !== "active" ? "unknown" : p.mergeStatus === "conflicts" ? "conflicting" : p.mergeStatus === "succeeded" ? "clean" : "unknown",
      headSha,
      approvedSha,
      firstReviewedAt,
      mergedAt: p.status === "completed" ? closed : null,
      // While it is active this is Azure DevOps' trial merge, which never lands.
      mergeSha: p.status === "completed" ? (p.lastMergeCommit?.commitId.toLowerCase() ?? null) : null,
      closedAt: closed,
      draft: p.isDraft ?? false,
    };
  }

  /**
   * The pull request's diff at an iteration: each changed file read at the iteration's base and
   * head, and diffed. Kept per base and head commit, which never change.
   */
  private diff(repo: string, pr: number, iteration: Iteration | undefined): Promise<FileDiff[]> {
    const from = iteration?.commonRefCommit?.commitId;
    const to = iteration?.sourceRefCommit?.commitId;
    if (!iteration || !from || !to) return Promise.resolve([]);
    const key = `${repo.toLowerCase()}|${from}|${to}`;
    let p = diffCache.get(key);
    if (!p) {
      p = (async () => {
        const changes = (await this.changes(repo, pr, iteration.id)).slice(0, MAX_DIFF_FILES);
        const out: FileDiff[] = [];
        for (const c of changes) {
          const path = c.item!.path!.replace(/^\//, "");
          const oldPath = (c.originalPath ?? c.sourceServerItem ?? c.item!.path!).replace(/^\//, "");
          const added = c.changeType.includes("add");
          const deleted = c.changeType.includes("delete");
          const [before, after] = await Promise.all([added ? undefined : this.blob(repo, from, oldPath), deleted ? undefined : this.blob(repo, to, path)]);
          if (before === null || after === null) continue;
          out.push(fileDiff(path, before, after, oldPath));
        }
        return out;
      })();
      p.catch(() => diffCache.get(key) === p && diffCache.delete(key));
      diffCache.set(key, p);
      if (diffCache.size > DIFF_CACHE_SIZE) diffCache.delete(diffCache.keys().next().value!);
    }
    return p;
  }

  /** A file at a commit, or null when it is too big to diff. */
  private async blob(repo: string, commit: string, path: string): Promise<string | null> {
    try {
      return await this.file(repo, commit, path, MAX_DIFF_FILE_BYTES);
    } catch (err) {
      if (err instanceof Error && / bytes; the limit is /.test(err.message)) return null;
      throw err;
    }
  }

  /** The pull request's metadata, and its diff as git prints it, at its newest iteration. */
  async pullRequest({ repo, number }: { repo: string; number: number }): Promise<PullRequestSnapshot> {
    const [p, iterations] = await Promise.all([this.pr(repo, number), this.iterations(repo, number)]);
    const files = await this.diff(repo, number, iterations.at(-1));
    return {
      number: p.pullRequestId,
      title: p.title,
      url: this.links().change(repo, p.pullRequestId),
      headSha: p.lastMergeSourceCommit?.commitId ?? "",
      merged: p.status === "completed",
      diff: files.map((f) => f.text).join(""),
    };
  }

  /** Comments on the Azure Boards work item that started a session. */
  async comment(issue: IssueRef, body: string) {
    if (issue.tracker !== "azure-devops") throw new Error(`not an Azure Boards work item: ${issue.tracker}`);
    const path = `${projectApi(issue.repo)}/wit/workItems/${issue.number}/comments`;
    // Markdown where Azure Boards takes it (Services); plain text otherwise.
    const res = await this.az.request("POST", versioned(`${path}?format=markdown`, "7.1-preview.4"), { text: body });
    if (res.ok) return;
    if (res.status !== 400) throw await failure(issue.repo, res, `Azure DevOps POST ${path}`);
    await this.az.json(issue.repo, "POST", versioned(path, "7.1-preview.3"), { text: body });
  }

  async readFiles({ repo, ref, dir, match }: { repo: string; ref: string; dir: string; match: (name: string) => boolean }): Promise<RepoFile[]> {
    const scope = `/${dir.replace(/^\/+|\/+$/g, "")}`;
    let items: { path: string; isFolder?: boolean; gitObjectType?: string }[];
    try {
      items = await this.az.list(repo, `${repoApi(repo)}/items?${new URLSearchParams({ scopePath: scope, recursionLevel: "OneLevel", ...version(ref) })}`, 1);
    } catch (err) {
      // A missing directory or branch inside a repository we can see: nothing to read.
      if (err instanceof AzureDevOpsError && err.status === 404) return [];
      throw err;
    }
    const entries = items
      .filter((i) => !i.isFolder && (i.gitObjectType ?? "blob") === "blob" && i.path.slice(0, i.path.lastIndexOf("/")) === scope.replace(/\/$/, ""))
      .map((i) => ({ path: i.path.replace(/^\//, ""), name: i.path.slice(i.path.lastIndexOf("/") + 1) }))
      .filter((e) => match(e.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (entries.length > READ_FILES_LIMITS.files) throw new Error(`${dir} has ${entries.length} matching files; the limit is ${READ_FILES_LIMITS.files}`);
    return Promise.all(entries.map(async (e) => ({ path: e.path, content: await this.file(repo, ref, e.path, READ_FILES_LIMITS.bytes) })));
  }

  /** Every file path on `ref`, in one listing. */
  async listFiles({ repo, ref }: { repo: string; ref: string }): Promise<string[]> {
    const items = await this.az.list<{ path: string; isFolder?: boolean; gitObjectType?: string }>(repo, `${repoApi(repo)}/items?${new URLSearchParams({ scopePath: "/", recursionLevel: "Full", ...version(ref) })}`, 1);
    return items.filter((i) => !i.isFolder && (i.gitObjectType ?? "blob") === "blob").map((i) => i.path.replace(/^\//, ""));
  }

  readFile({ repo, ref, path }: { repo: string; ref: string; path: string }): Promise<string> {
    return this.file(repo, ref, path);
  }

  private async file(repo: string, ref: string, path: string, maxBytes?: number): Promise<string> {
    const url = versioned(`${repoApi(repo)}/items?${new URLSearchParams({ path: `/${path}`, $format: "octetStream", download: "false", ...version(ref) })}`);
    const res = await this.az.request("GET", url, undefined, { accept: "application/octet-stream" });
    if (!res.ok || res.status === 203) throw await failure(repo, res, `Azure DevOps GET ${path}`);
    const size = Number(res.headers.get("content-length") ?? 0);
    if (maxBytes !== undefined && size > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`${path} is ${size} bytes; the limit is ${maxBytes}`);
    }
    const text = await res.text();
    if (maxBytes !== undefined && Buffer.byteLength(text) > maxBytes) throw new Error(`${path} is ${Buffer.byteLength(text)} bytes; the limit is ${maxBytes}`);
    return text;
  }

  /** The newest `limit` commits on a branch, each with its statuses (every one, re-runs included) and its pipelines' builds. */
  async checkHistory({ repo, branch, limit }: { repo: string; branch: string; limit: number }): Promise<CommitChecks[]> {
    const q = new URLSearchParams({ "searchCriteria.itemVersion.version": branch, "searchCriteria.itemVersion.versionType": "branch", "searchCriteria.$top": String(Math.min(limit, 100)) });
    const commits = await this.az.list<{ commitId: string }>(repo, `${repoApi(repo)}/commits?${q}`, 1);
    const builds = await this.builds(repo, { branch });
    const out: CommitChecks[] = [];
    for (const c of commits.slice(0, limit)) {
      const statuses = await this.az.list<CommitStatus>(repo, `${repoApi(repo)}/commits/${c.commitId}/statuses?top=1000`, 3);
      const checks = [...statuses.map(statusCheck).filter((s): s is Check => s !== null), ...builds.filter((b) => b.sourceVersion?.toLowerCase() === c.commitId.toLowerCase()).map((b) => buildCheck(repo, b))];
      out.push({ sha: c.commitId, checks: checks.map((s) => ({ name: s.name, conclusion: s.conclusion, startedAt: s.startedAt, completedAt: s.completedAt })) });
    }
    return out;
  }
}

/** A version descriptor for `ref`: a commit when it looks like one, a branch otherwise. */
function version(ref: string): Record<string, string> {
  return { "versionDescriptor.version": ref, "versionDescriptor.versionType": SHA.test(ref) ? "commit" : "branch" };
}

/** An Azure Pipelines log without its timestamps and logging commands' markers. */
export function cleanLog(log: string): string {
  return log
    .replace(/^﻿/, "")
    .replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /gm, "")
    .replace(/^##\[(?:section|group|endgroup|command)\][^\n]*\n?/gm, "")
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
}

