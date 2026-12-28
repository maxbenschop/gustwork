import {
  ignoresCheck,
  cutText,
  judgeCi,
  PullRequestExists,
  reviewerNames,
  type ReviewersRequested,
  READ_FILES_LIMITS,
  RepoUnreachable,
  type CiStatus,
  type CommitChecks,
  type Forge,
  type ForgeInsights,
  type GitRemote,
  type IssueRef,
  type IssueTracker,
  type JudgedCheck,
  type PullRequestSnapshot,
  type PullRequestStatus,
  type RepoFile,
  type ReviewEvent,
  type ReviewLineComment,
  type ReviewThread,
} from "@gustwork/core";
import { failure, GitLabClient, GitLabError, projectId, type GitLabOptions } from "./client";
import { diffLines, type DiffLine } from "./diff";
import { TOKEN_BOT } from "./webhook";

export * from "./client";
export * from "./code";
export * from "./connection";
export * from "./diff";
export * from "./webhook";

/** Job states that mean CI hasn't finished. */
const RUNNING = new Set(["created", "waiting_for_callback", "waiting_for_resource", "preparing", "pending", "running", "scheduled", "canceling"]);

interface CommitStatus {
  id: number;
  name: string;
  status: string;
  /** The branch its pipeline ran for; "refs/merge-requests/5/head" or "/merge" when it ran for a merge request. */
  ref?: string | null;
  /** Only from newer GitLabs. */
  pipeline_id?: number | null;
  allow_failure?: boolean;
  description?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
  created_at?: string | null;
}

interface MergeRequest {
  iid: number;
  title: string;
  web_url: string;
  state: string;
  sha: string | null;
  target_branch: string;
  source_project_id?: number;
  target_project_id?: number;
  author?: { username?: string } | null;
  reviewers?: { id: number; username: string }[] | null;
  diff_refs?: { base_sha: string; start_sha: string; head_sha: string } | null;
}

interface Pipeline {
  id: number;
  /** The commit it ran on: the head, or for a merged results pipeline the merge of the head into the target branch. */
  sha: string;
  ref: string;
  /** Another project than the merge request's when it ran in the fork that one comes from. */
  project_id?: number;
}

/** Where a pipeline's jobs are listed: the project it ran in, as an address has it, and the commit it ran on. */
interface Place {
  project: string;
  sha: string;
}

type Job = CommitStatus & { at: Place };

interface FileChange {
  old_path: string;
  new_path: string;
  diff: string;
}

/** `CI_MUST_PASS` is INACTIVE when the merge request can merge without a passing pipeline. An experiment in GitLab's API since 16.5. */
const MERGE_CHECKS_QUERY = `query GustworkMergeChecks($project: ID!, $iid: String!) {
  project(fullPath: $project) { mergeRequest(iid: $iid) { mergeabilityChecks { identifier status } } }
}`;

const STATUS_QUERY = `query GustworkMergeRequestStatus($project: ID!, $iid: String!) {
  project(fullPath: $project) {
    mergeRequest(iid: $iid) {
      state
      draft
      targetBranch
      diffHeadSha
      conflicts
      mergeStatusEnum
      mergedAt
      closedAt
      author { username }
      diffStatsSummary { additions deletions }
      approvedBy { nodes { username } }
      reviewers { nodes { username mergeRequestInteraction { reviewState } } }
      notes(first: 100) { nodes { system createdAt body author { username bot } } }
    }
  }
}`;

interface StatusData {
  project: {
    mergeRequest: {
      state: string;
      draft?: boolean | null;
      targetBranch: string;
      diffHeadSha: string | null;
      conflicts?: boolean | null;
      /** CAN_BE_MERGED, CANNOT_BE_MERGED, or one of the "not checked yet" values. Only the code: approvals and pipelines are not in it. */
      mergeStatusEnum?: string | null;
      mergedAt: string | null;
      closedAt: string | null;
      author: { username: string } | null;
      diffStatsSummary: { additions: number; deletions: number } | null;
      approvedBy: { nodes: { username: string }[] } | null;
      reviewers: { nodes: { username: string; mergeRequestInteraction: { reviewState: string | null } | null }[] } | null;
      notes: { nodes: { system: boolean; createdAt: string; body: string; author: { username: string; bot: boolean } | null }[] } | null;
    } | null;
  } | null;
}

/** One comment of a merge request's discussion, as the discussions API returns it. */
interface DiscussionNote {
  body?: string | null;
  system?: boolean;
  created_at?: string | null;
  /** `bot` only where GitLab includes it; the user name tells an access token's account apart otherwise. */
  author?: { username?: string; bot?: boolean } | null;
  resolvable?: boolean;
  resolved?: boolean;
  position?: { new_path?: string | null; new_line?: number | null } | null;
}

/** A discussion's id: a hex digest, and the only kind of thread id that goes into an address. */
const DISCUSSION_ID = /^[0-9a-f]{40,64}$/;

/** System notes that record a person's review. They are stored in English whatever the reader's language. */
const REVIEW_NOTE = /^(approved this merge request|requested changes)$/;

/** The title prefixes GitLab reads as "this merge request is a draft". */
const DRAFT_TITLE = /^\s*(\[draft\]|\(draft\)|draft:)/i;
/** A draft's title without its prefixes: what marking it ready leaves. */
const readyTitle = (title: string) => {
  let out = title;
  while (DRAFT_TITLE.test(out)) out = out.replace(DRAFT_TITLE, "").trimStart();
  return out || title;
};

/**
 * GitLab (gitlab.com and self-managed; tested against 19.6, docs/code-hosts.md) over REST v4, GraphQL and smart HTTP,
 * with one access token. A "pull request" in the port is a merge request here, and its
 * number is the merge request's iid. The token stays in the worker: sandboxes reach git
 * through the worker's git gateway (see @gustwork/egress).
 */
export class GitLabForge implements Forge, IssueTracker, ForgeInsights {
  readonly kind = "gitlab";
  private gl: GitLabClient;
  private sleep: (ms: number) => Promise<void>;

  constructor(opts: GitLabOptions | GitLabClient, extra: { sleep?: (ms: number) => Promise<void> } = {}) {
    this.gl = opts instanceof GitLabClient ? opts : new GitLabClient(opts);
    this.sleep = extra.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /**
   * The merge request, once GitLab has worked out its diff. It does that in the background
   * after a merge request is opened or pushed to; until then there are no `diff_refs`, and
   * asking for the diff fails. Gives up after ten seconds and returns what there is.
   */
  private async prepared(repo: string, pr: number): Promise<MergeRequest> {
    const path = `/projects/${projectId(repo)}/merge_requests/${pr}`;
    for (let attempt = 0; ; attempt++) {
      const mr = (await this.gl.json(repo, "GET", path)) as MergeRequest;
      if (mr.diff_refs || attempt >= 20) return mr;
      await this.sleep(500);
    }
  }

  async gitRemote(repo: string): Promise<GitRemote> {
    return { url: `${this.gl.web}/${repo}.git`, headers: { authorization: this.gl.gitAuthorization() } };
  }

  /** Opens merge requests from a fork (`headRepo`): created in the fork, with the project as their target. */
  readonly forks = true;

  /** A project's numeric id: how a merge request names the project on its other side. */
  private async numericId(repo: string): Promise<number> {
    const project = (await this.gl.json(repo, "GET", `/projects/${projectId(repo)}`)) as { id?: number };
    if (typeof project.id !== "number") throw new Error(`GitLab gave no id for the project ${repo}`);
    return project.id;
  }

  async openPullRequest(input: { repo: string; head: string; headRepo?: string; base: string; title: string; body: string; draft?: boolean; labels?: string[]; reviewers?: string[] }) {
    const title = cutText(input.title, 240) || "Gustwork change";
    // From a fork, the merge request is created through the fork and targets the project: it lives in the project, numbered there.
    const fork = input.headRepo && input.headRepo.toLowerCase() !== input.repo.toLowerCase() ? input.headRepo : undefined;
    const body = {
      ...(fork ? { target_project_id: await this.numericId(input.repo) } : {}),
      // A comma separates labels for GitLab, so a label can't hold one. GitLab creates a label the project doesn't have yet.
      ...(input.labels?.length ? { labels: input.labels.map((l) => l.replace(/,/g, " ")).join(",") } : {}),
      source_branch: input.head,
      target_branch: input.base,
      // GitLab has no draft flag to send: a title that starts with "Draft:" makes it one.
      title: (input.draft ?? true) && !DRAFT_TITLE.test(title) ? `Draft: ${title}` : title,
      description: input.body,
    };
    for (let attempt = 1; ; attempt++) {
      try {
        const mr = (await this.gl.json(fork ?? input.repo, "POST", `/projects/${projectId(fork ?? input.repo)}/merge_requests`, body)) as MergeRequest;
        // The merge request is open: a reviewer GitLab refuses must not make the run open it again.
        const asked = input.reviewers?.length
          ? await this.requestReviewers({ repo: input.repo, pr: mr.iid, reviewers: input.reviewers }).catch((err: unknown) => ({ requested: [] as string[], problems: [`GitLab didn't take the review requests: ${(err instanceof Error ? err.message : String(err)).slice(0, 300)}`] }))
          : undefined;
        return { number: mr.iid, url: mr.web_url, ...(asked?.problems.length ? { problems: asked.problems } : {}), ...(asked ? { requested: asked.requested } : {}) };
      } catch (err) {
        // GitLab caches branch names: for a moment after a push it may not know the new branch yet.
        // 409 "Another open merge request already exists for this source branch: !12"
        if (err instanceof GitLabError && err.status === 409 && /already exists/i.test(err.message)) throw new PullRequestExists(input.repo, input.head, err.message);
        if (attempt >= 4 || !(err instanceof GitLabError) || err.status !== 400 || !/branch.*does not exist/i.test(err.message)) throw err;
        await this.sleep(1000 * attempt);
      }
    }
  }

  /**
   * Reviewers are people, by username: GitLab has no group reviewers, and finds nobody by an email
   * address they keep private. They are added to the reviewers the merge request already has.
   * GitLab Free keeps one reviewer per merge request; it drops the others without saying so.
   */
  async requestReviewers({ repo, pr, reviewers }: { repo: string; pr: number; reviewers: string[] }): Promise<ReviewersRequested> {
    const requested: { id: number; name: string }[] = [];
    const problems: string[] = [];
    for (const name of reviewerNames(reviewers)) {
      if (name.includes("/")) {
        problems.push(`GitLab takes people as reviewers, not groups (${name})`);
        continue;
      }
      const found = (await this.gl.json(repo, "GET", `/users?username=${encodeURIComponent(name)}`)) as { id: number; username: string }[];
      const user = found.find((u) => u.username.toLowerCase() === name.toLowerCase());
      if (user) requested.push({ id: user.id, name });
      else problems.push(`GitLab has no user ${name} to request a review from`);
    }
    if (!requested.length) return { requested: [], problems };
    const path = `/projects/${projectId(repo)}/merge_requests/${pr}`;
    const mr = (await this.gl.json(repo, "GET", path)) as MergeRequest;
    const ids = [...new Set([...(mr.reviewers ?? []).map((r) => r.id), ...requested.map((r) => r.id)])];
    await this.gl.json(repo, "PUT", path, { reviewer_ids: ids });
    return { requested: requested.map((r) => r.name), problems };
  }

  /**
   * Judges a commit by the jobs of its pipelines and the statuses other systems posted on it.
   *
   * GitLab lists them per commit, and a merge request's own pipeline need not have run on its head: a merged
   * results pipeline runs on the merge of the head into the target branch, and a fork's may run in the fork.
   * So that pipeline is looked up and read where it ran (gustwork#389). What is listed on the head keeps
   * counting beside it: a status another system posted is on no other commit.
   *
   * GitLab has no list of required checks per branch: a pipeline's own rules say what blocks it. A job
   * that is allowed to fail counts as passed, as in GitLab's own pipeline status, and a manual job nobody
   * started is left out. So are the jobs behind one that stopped its pipeline (gustwork#390), unless a merge
   * needs that pipeline to pass: they are then the required checks still missing (`awaiting`).
   *
   * With no job and no status at all, the pipelines themselves say whether one is still to come (`withoutJobs`).
   */
  async ciStatus({ repo, ref, branch, base, ignore = [], expectMissing }: { repo: string; ref: string; branch?: string; base?: string; ignore?: readonly string[]; expectMissing?: boolean }): Promise<CiStatus> {
    const head: Place = { project: projectId(repo), sha: ref };
    const listed = await this.jobs(repo, head);
    const mr = branch ? await this.mergeRequestAt(repo, ref, branch, base) : undefined;
    if (mr?.pipeline && (mr.pipeline.project !== head.project || mr.pipeline.sha !== ref)) listed.push(...(await unlessUnreachable(this.jobs(repo, mr.pipeline), [])));
    const waiting = await this.waitingForAPerson(repo, listed);
    const jobs = newestRuns(listed);
    const going = jobs.filter((j) => j.status !== "manual" && !waiting.has(j));
    const held = jobs.filter((j) => waiting.has(j));
    // GitLab goes by the merge request's own pipeline when it has one, and by no other.
    const needed = held.filter((j) => !mr?.pipeline || !j.pipeline_id || j.pipeline_id === mr.pipeline.id);
    const required = needed.length && (await this.pipelineMustPass(repo, mr?.iid)) ? needed : [];

    if (!jobs.length) {
      const { started, broken } = await this.withoutJobs(repo, ref, mr);
      // The only sign of a CI configuration GitLab can't read: no job will ever report.
      return judgeCi(broken ? [{ name: "pipeline", state: "failed" }] : [], { ignore, started }, () => `- pipeline: GitLab can't run this commit's CI configuration\n${(broken ?? "").slice(0, 1500)}`);
    }

    const checks: (JudgedCheck & { job: Job })[] = going.length
      ? going.map((job) => ({ name: job.name, state: jobState(job), ...(job.status === "skipped" ? { skipped: true } : {}), ...(job.status === "canceled" ? { cancelled: true } : {}), ...(required.length ? { required: true } : {}), job }))
      : // Nothing runs until someone starts a job. Like a pipeline whose jobs were all skipped, that tests nothing.
        jobs.map((job) => ({ name: job.name, state: "passed", skipped: true, job }));
    if (going.length && expectMissing !== false) checks.push(...required.map((job) => ({ name: job.name, state: "pending" as const, required: true, expected: true, job })));
    const verdict = await judgeCi(checks, { ignore }, async ({ job }, i) => {
      // A job's log, for the first few; an external status has none, only its description.
      const log = i < 5 ? (await this.jobLog(job.at.project, job.id)) || (await this.childFailures(repo, job)) : "";
      return `- ${job.name}: ${job.status}\n${(job.description ?? "").slice(0, 1500)}\n${log}`;
    });
    // Jobs that never got their turn and that a merge doesn't need: named, so that nobody takes them for passed.
    const left = going.length ? held.filter((j) => j.status !== "manual" && !required.includes(j)) : [];
    if (!left.length) return verdict;
    return { ...verdict, ignored: [...(verdict.ignored ?? []), ...left.map(({ name }) => ({ name, state: "pending" as const, why: ignoresCheck(ignore, name) ? ("ignored" as const) : ("optional" as const) }))] };
  }

  /** The jobs and external statuses of every pipeline on a commit, without the runs a retry replaced. A child pipeline counts through the job that started it. */
  private async jobs(repo: string, at: Place): Promise<Job[]> {
    const list = await this.gl.all<CommitStatus>(repo, `/projects/${at.project}/repository/commits/${encodeURIComponent(at.sha)}/statuses?per_page=100`, 5);
    return list.map((s) => ({ ...s, at }));
  }

  /**
   * What is known of a commit nothing reported on (gustwork#461). `started: false`: GitLab made no pipeline for
   * it, because the rules of its configuration leave it out, or made one that was skipped at once (`[skip ci]`).
   * `broken`: it made one that failed before it had a job, and why, as a mistake in `.gitlab-ci.yml` does.
   * Neither when GitLab won't say, or when a pipeline is there and its jobs aren't yet.
   */
  private async withoutJobs(repo: string, ref: string, mr: { pipeline?: Place & { id: number }; unsure?: boolean } | undefined): Promise<{ started?: false; broken?: string }> {
    if (mr?.unsure) return {};
    const project = mr?.pipeline?.project ?? projectId(repo);
    let id = mr?.pipeline?.id;
    if (id === undefined) {
      const made = (await unlessUnreachable(this.gl.json(repo, "GET", `/projects/${project}/pipelines?sha=${encodeURIComponent(ref)}&per_page=1`), undefined)) as Pipeline[] | undefined;
      if (!made) return {};
      if (!made[0]) return { started: false };
      id = made[0].id;
    }
    const pipeline = (await unlessUnreachable(this.gl.json(repo, "GET", `/projects/${project}/pipelines/${id}`), {})) as { status?: string; yaml_errors?: string | null };
    if (pipeline.status === "skipped") return { started: false };
    return pipeline.status === "failed" && pipeline.yaml_errors ? { broken: pipeline.yaml_errors } : {};
  }

  /**
   * The open merge request whose head is `ref`, and the pipeline GitLab judges it by: the newest one that was
   * made for it, or else for its branch. No `pipeline` while that one is still an older head's, as just after
   * a push. A merge train's pipeline is passed over: it also tests the changes ahead in the train. `unsure`
   * when GitLab doesn't show the commit the newest one ran on.
   */
  private async mergeRequestAt(repo: string, ref: string, branch: string, base?: string): Promise<{ iid: number; pipeline?: Place & { id: number }; unsure?: boolean } | undefined> {
    const path = `/projects/${projectId(repo)}/merge_requests`;
    const q = new URLSearchParams({ state: "opened", source_branch: branch, per_page: "20" });
    const open = ((await unlessUnreachable(this.gl.json(repo, "GET", `${path}?${q}`), [])) as MergeRequest[]).filter((m) => m.sha === ref);
    const mr = open.find((m) => m.target_branch === base) ?? open[0];
    if (!mr) return undefined;
    // GitLab lists the merge request's own pipelines first, then those of its branch, both newest first.
    const pipelines = (await unlessUnreachable(this.gl.json(repo, "GET", `${path}/${mr.iid}/pipelines?per_page=20`), [])) as Pipeline[];
    const newest = pipelines.find((p) => !/^refs\/merge-requests\/\d+\/train$/.test(p.ref));
    if (!newest) return { iid: mr.iid };
    const project = newest.project_id === undefined || newest.project_id === mr.target_project_id ? projectId(repo) : String(newest.project_id);
    if (newest.sha !== ref) {
      // A merged results pipeline's commit: its parents are the target branch and the head it tested.
      const commit = (await unlessUnreachable(this.gl.json(repo, "GET", `/projects/${project}/repository/commits/${newest.sha}`), {})) as { parent_ids?: string[] };
      if (commit.parent_ids?.[1] !== ref) return { iid: mr.iid, ...(commit.parent_ids ? {} : { unsure: true }) };
    }
    return { iid: mr.iid, pipeline: { id: newest.id, project, sha: newest.sha } };
  }

  /**
   * The jobs that only a person can get going. A manual job that isn't allowed to fail stops its pipeline, and
   * the jobs after it stay `created`, as jobs do that are about to start. GitLab tells the two apart: the
   * status of a pipeline that has stopped is "manual".
   */
  private async waitingForAPerson(repo: string, jobs: Job[]): Promise<Set<Job>> {
    const stops = (j: Job) => j.status === "manual" && j.allow_failure === false;
    const waiting = new Set(jobs.filter(stops));
    for (const at of new Set([...waiting].map((j) => j.at))) {
      const created = jobs.filter((j) => j.at === at && j.status === "created");
      if (!created.length) continue;
      const stopped = (await unlessUnreachable(this.gl.json(repo, "GET", `/projects/${at.project}/pipelines?sha=${encodeURIComponent(at.sha)}&status=manual&per_page=100`), [])) as Pipeline[];
      for (const j of created) if (stopped.some((p) => (j.pipeline_id ? p.id === j.pipeline_id : p.ref === j.ref))) waiting.add(j);
    }
    return waiting;
  }

  /** Whether a merge needs a passing pipeline ("Pipelines must succeed"): a setting of the project, or of a group it is in. */
  private async pipelineMustPass(repo: string, mr?: number): Promise<boolean> {
    const project = (await this.gl.json(repo, "GET", `/projects/${projectId(repo)}`)) as { only_allow_merge_if_pipeline_succeeds?: boolean };
    if (project.only_allow_merge_if_pipeline_succeeds) return true;
    if (mr === undefined) return false;
    // The project's own setting doesn't show its group's. What GitLab checks before it merges does.
    try {
      const data = await this.gl.graphql<{ project: { mergeRequest: { mergeabilityChecks: { identifier: string; status: string }[] | null } | null } | null }>(repo, MERGE_CHECKS_QUERY, { project: repo, iid: String(mr) });
      return (data.project?.mergeRequest?.mergeabilityChecks ?? []).some((c) => c.identifier === "CI_MUST_PASS" && c.status !== "INACTIVE");
    } catch (err) {
      // An older GitLab, without the field.
      if (err instanceof GitLabError && err.status === 422) return false;
      throw err;
    }
  }

  /**
   * The jobs that failed in the child pipeline a job started, each with the end of its log. The job itself has
   * none: it runs nothing, and GitLab shows it as failed when the child failed. Empty for any other job.
   */
  private async childFailures(repo: string, job: Job): Promise<string> {
    if (!job.pipeline_id || job.status !== "failed") return "";
    const bridges = (await unlessUnreachable(this.gl.json(repo, "GET", `/projects/${job.at.project}/pipelines/${job.pipeline_id}/bridges?per_page=100`), [])) as { id: number; downstream_pipeline?: { id: number; project_id?: number } | null }[];
    const child = bridges.find((b) => b.id === job.id)?.downstream_pipeline;
    if (!child) return "";
    const project = String(child.project_id ?? job.at.project);
    const failed = (await unlessUnreachable(this.gl.json(repo, "GET", `/projects/${project}/pipelines/${child.id}/jobs?scope[]=failed&per_page=100`), [])) as { id: number; name: string; allow_failure?: boolean }[];
    const out: string[] = [];
    for (const j of failed.filter((f) => !f.allow_failure).slice(0, MAX_CHILD_JOBS)) out.push(`In the pipeline it started, ${j.name} failed:\n${await this.jobLog(project, j.id)}`);
    return out.join("\n");
  }

  private async jobLog(project: string, job: number): Promise<string> {
    const res = await this.gl.request("GET", `/projects/${project}/jobs/${job}/trace`, undefined, { accept: "text/plain" });
    if (!res.ok) return "";
    return cleanLog(await res.text()).slice(-2500);
  }

  /**
   * One review: its comments are created as the token's draft notes and published together, so
   * people get one notification. GitLab stores a comment at a place the diff doesn't show without
   * complaint, as a comment nobody can see in the diff; those are refused here, before anything
   * is published.
   */
  async postReview(input: { repo: string; pr: number; body: string; event?: ReviewEvent; commitId?: string; comments?: ReviewLineComment[] }) {
    const { repo, pr, body, event = "COMMENT", commitId, comments = [] } = input;
    const base = `/projects/${projectId(repo)}/merge_requests/${pr}`;
    const mr = comments.length ? await this.prepared(repo, pr) : ((await this.gl.json(repo, "GET", base)) as MergeRequest);
    const positions = comments.length ? await this.positions(repo, pr, mr, commitId, comments) : [];

    // Drafts left by an attempt that died halfway would be published with this review.
    await this.discardDrafts(repo, pr);
    try {
      for (const [i, c] of comments.entries()) {
        const draft = (await this.gl.json(repo, "POST", `${base}/draft_notes`, { note: c.body, position: positions[i] })) as { line_code?: string | null };
        if (!draft.line_code) throw new GitLabError(422, `GitLab did not place the comment on ${c.path}:${c.line} in the diff`);
      }
      if (body) await this.gl.json(repo, "POST", `${base}/draft_notes`, { note: body });
      await this.gl.json(repo, "POST", `${base}/draft_notes/bulk_publish`);
    } catch (err) {
      await this.discardDrafts(repo, pr).catch(() => {});
      throw err;
    }
    // Nobody can request changes on their own merge request; then the review stays a comment.
    if (event === "REQUEST_CHANGES" && mr.author?.username !== (await this.gl.username())) {
      await this.gl
        .graphql(repo, "mutation GustworkRequestChanges($project: ID!, $iid: String!) { mergeRequestRequestChanges(input: { projectPath: $project, iid: $iid }) { errors } }", { project: repo, iid: String(pr) })
        .catch(() => {});
    }
  }

  private async discardDrafts(repo: string, pr: number) {
    const base = `/projects/${projectId(repo)}/merge_requests/${pr}/draft_notes`;
    for (const d of await this.gl.all<{ id: number }>(repo, `${base}?per_page=100`, 5)) await this.gl.json(repo, "DELETE", `${base}/${d.id}`);
  }

  /** Where each comment goes in the diff of the version reviewed (`commitId`), or the latest one. */
  private async positions(repo: string, pr: number, mr: MergeRequest, commitId: string | undefined, comments: ReviewLineComment[]) {
    const base = `/projects/${projectId(repo)}/merge_requests/${pr}`;
    let refs = mr.diff_refs ?? undefined;
    let changes: FileChange[] | undefined;
    // The reviewer read `commitId`; if the branch moved on since, comment on that version's diff.
    if (commitId && refs && refs.head_sha !== commitId) {
      const versions = await this.gl.all<{ id: number; head_commit_sha: string; base_commit_sha: string; start_commit_sha: string }>(repo, `${base}/versions?per_page=100`, 3);
      const version = versions.find((v) => v.head_commit_sha === commitId);
      if (version) {
        refs = { base_sha: version.base_commit_sha, start_sha: version.start_commit_sha, head_sha: version.head_commit_sha };
        changes = ((await this.gl.json(repo, "GET", `${base}/versions/${version.id}`)) as { diffs?: FileChange[] }).diffs ?? [];
      }
    }
    if (!refs) throw new GitLabError(409, `GitLab is still preparing the diff of ${repo}!${pr}`);
    changes ??= await this.gl.all<FileChange>(repo, `${base}/diffs?per_page=100`, 30);
    const files = new Map<string, { change: FileChange; lines: Map<number, DiffLine> }>();
    const at = (c: ReviewLineComment, line: number) => {
      const change = changes.find((d) => d.new_path === c.path);
      if (!change) throw new GitLabError(422, `${c.path} is not part of the diff`);
      let file = files.get(c.path);
      if (!file) files.set(c.path, (file = { change, lines: diffLines(c.path, change.diff) }));
      const found = file.lines.get(line);
      if (!found) throw new GitLabError(422, `${c.path}:${line} is not part of the diff`);
      return { change, ...found };
    };
    const range = (line: number, l: DiffLine) => ({ line_code: l.lineCode, type: l.oldLine === null ? "new" : null, new_line: line, ...(l.oldLine === null ? {} : { old_line: l.oldLine }) });
    return comments.map((c) => {
      const end = at(c, c.line);
      const start = c.startLine && c.startLine < c.line ? at(c, c.startLine) : undefined;
      return {
        position_type: "text",
        base_sha: refs.base_sha,
        start_sha: refs.start_sha,
        head_sha: refs.head_sha,
        old_path: end.change.old_path,
        new_path: end.change.new_path,
        new_line: c.line,
        ...(end.oldLine === null ? {} : { old_line: end.oldLine }),
        ...(start ? { line_range: { start: range(c.startLine!, start), end: range(c.line, end) } } : {}),
      };
    });
  }

  /** Comments on a GitLab issue that started a session. */
  async comment(issue: IssueRef, body: string) {
    if (issue.tracker !== "gitlab") throw new Error(`not a GitLab issue: ${issue.tracker}`);
    await this.gl.json(issue.repo, "POST", `/projects/${projectId(issue.repo)}/issues/${issue.number}/notes`, { body });
  }

  /**
   * Bodies of the comments Gustwork itself posted. Everyone else's are ignored: anyone on
   * the merge request could otherwise write a `gustwork:finding` marker and hide the
   * findings on those lines.
   */
  async reviewHistory({ repo, pr }: { repo: string; pr: number }): Promise<string[]> {
    const me = await this.gl.username();
    const notes = await this.gl.all<{ body?: string | null; system?: boolean; author?: { username?: string } | null }>(repo, `/projects/${projectId(repo)}/merge_requests/${pr}/notes?sort=asc&per_page=100`, 10);
    return notes.filter((n) => !n.system && n.author?.username === me).map((n) => n.body ?? "").filter(Boolean);
  }

  /**
   * A merge request's discussions that a person started: comments on lines of the diff, threads
   * and plain comments alike (GitLab keeps a plain comment as a discussion of one note, and a
   * reply turns it into a thread). System notes ("approved this merge request", "added 1 commit")
   * are discussions too and are left out, as are the ones Gustwork's own account or an access
   * token's bot started.
   */
  async reviewThreads({ repo, pr, own = false }: { repo: string; pr: number; own?: boolean }): Promise<ReviewThread[]> {
    const me = await this.gl.username();
    const discussions = await this.gl.all<{ id: string; notes?: DiscussionNote[] | null }>(repo, `/projects/${projectId(repo)}/merge_requests/${pr}/discussions?per_page=100`, 10);
    const found: { at: number; thread: ReviewThread }[] = [];
    for (const d of discussions) {
      const [first, ...rest] = (d.notes ?? []).filter((n) => !n.system);
      const author = first?.author?.username;
      if (!first || !author) continue;
      const path = first.position?.new_path || null;
      // Gustwork's own findings (comments on a line) and people's threads never mix.
      if (own ? author !== me || !path : author === me || first.author?.bot === true || TOKEN_BOT.test(author)) continue;
      const line = first.position?.new_line;
      found.push({
        at: Date.parse(first.created_at ?? "") || 0,
        thread: {
          id: d.id,
          path,
          line: path && typeof line === "number" ? line : null,
          author,
          body: first.body ?? "",
          resolved: first.resolvable === true && first.resolved === true,
          replies: rest.map((n) => ({ author: n.author?.username ?? "ghost", body: n.body ?? "", own: n.author?.username === me })),
        },
      });
    }
    // GitLab lists discussions oldest first already; the sort keeps that true whatever it does.
    return found.sort((a, b) => a.at - b.at).map((f) => f.thread);
  }

  /** A new note on the discussion. A note added to a thread never resolves it, and nothing here does. */
  async replyToReviewThread({ repo, pr, thread, body }: { repo: string; pr: number; thread: string; body: string }): Promise<void> {
    if (!DISCUSSION_ID.test(thread)) throw new Error(`not a GitLab review thread: ${thread}`);
    await this.gl.json(repo, "POST", `/projects/${projectId(repo)}/merge_requests/${pr}/discussions/${thread}/notes`, { body });
  }

  /** An emoji reaction on the note. GitLab refuses the same one twice, which callers treat as any failure. */
  async acknowledgeComment({ repo, pr, comment }: { repo: string; pr: number; comment: string }): Promise<void> {
    if (!/^\d+$/.test(comment)) throw new Error(`not a GitLab note: ${comment}`);
    await this.gl.json(repo, "POST", `/projects/${projectId(repo)}/merge_requests/${pr}/notes/${comment}/award_emoji`, { name: "eyes" });
  }

  readonly resolvesThreads = true;

  /** Resolves a discussion. GitLab answers a discussion that is resolved already the same way. */
  async resolveThread({ repo, pr, thread }: { repo: string; pr: number; thread: string }): Promise<void> {
    if (!DISCUSSION_ID.test(thread)) throw new Error(`not a GitLab review thread: ${thread}`);
    await this.gl.json(repo, "PUT", `/projects/${projectId(repo)}/merge_requests/${pr}/discussions/${thread}?resolved=true`);
  }

  /**
   * One GraphQL request, so re-checking every open merge request each minute stays cheap.
   * Who approved and who asked for changes are GitLab's own lists. A merge request that is
   * approved asks two small things more, to say which commit the approval was given on, and a
   * merged one asks once for the commit that landed.
   */
  async pullRequestStatus({ repo, pr }: { repo: string; pr: number }): Promise<PullRequestStatus> {
    const data = await this.gl.graphql<StatusData>(repo, STATUS_QUERY, { project: repo, iid: String(pr) });
    if (!data.project) throw new RepoUnreachable(repo, `Gustwork's GitLab access token can't reach ${repo}: the project is gone, or the token isn't a member of it.`);
    const mr = data.project.mergeRequest;
    if (!mr) throw new GitLabError(404, `GitLab has no merge request ${repo}!${pr}`);
    const blocking = (mr.reviewers?.nodes ?? []).filter((r) => r.mergeRequestInteraction?.reviewState === "REQUESTED_CHANGES").map((r) => r.username);
    const approvals = (mr.approvedBy?.nodes ?? []).map((u) => u.username);
    const review: PullRequestStatus["review"] = blocking.length ? { state: "changes_requested", by: blocking } : approvals.length ? { state: "approved", by: approvals } : { state: "none", by: [] };
    const headSha = mr.diffHeadSha ?? "";
    // A person's first comment, approval or change request. The author's own comments are not reviews.
    const reviewed = (mr.notes?.nodes ?? []).find((n) => n.author && !n.author.bot && (n.system ? REVIEW_NOTE.test(n.body) : n.author.username !== mr.author?.username));
    const approval = review.state === "approved" ? await this.approval(repo, pr, headSha) : undefined;
    // The note recording an approval is written a moment after the approval itself.
    const times = [reviewed ? Date.parse(reviewed.createdAt) : NaN, approval?.first ?? NaN].filter((t) => !Number.isNaN(t));
    const firstReviewedAt = times.length ? Math.min(...times) : undefined;
    return {
      state: mr.state === "merged" ? "merged" : mr.state === "closed" ? "closed" : "open",
      review,
      additions: mr.diffStatsSummary?.additions ?? 0,
      deletions: mr.diffStatsSummary?.deletions ?? 0,
      base: mr.targetBranch,
      // Asking is what makes GitLab check a merge request it hasn't looked at since the target moved: "unknown" until it has.
      mergeable: mr.state !== "opened" ? "unknown" : mr.conflicts ? "conflicting" : mr.mergeStatusEnum === "CAN_BE_MERGED" ? "clean" : "unknown",
      headSha,
      approvedSha: approval ? approval.sha : null,
      firstReviewedAt: firstReviewedAt === undefined ? null : new Date(firstReviewedAt),
      mergedAt: mr.mergedAt ? new Date(mr.mergedAt) : null,
      mergeSha: mr.state === "merged" ? await this.mergeSha(repo, pr) : null,
      // A merge request opened again is not closed, whatever time GitLab still holds for when it once was.
      closedAt: mr.state === "opened" ? null : mr.closedAt ? new Date(mr.closedAt) : mr.mergedAt ? new Date(mr.mergedAt) : null,
      draft: mr.draft ?? false,
    };
  }

  /** The commit a merge put on the target branch, read as the webhook reads it: a fast-forward has no merge commit, so its head is what landed. */
  private async mergeSha(repo: string, pr: number): Promise<string | null> {
    const mr = (await this.gl.json(repo, "GET", `/projects/${projectId(repo)}/merge_requests/${pr}`)) as { merge_commit_sha?: string | null; squash_commit_sha?: string | null; sha?: string | null };
    return (mr.merge_commit_sha || mr.squash_commit_sha || mr.sha)?.toLowerCase() ?? null;
  }

  /**
   * `sha`: the head commit when the newest approval was given, which is the newest version of
   * the merge request pushed before it. GitLab keeps an approval across pushes unless the
   * project resets them, so "approved" alone doesn't say the current head was seen.
   * `first`: when the earliest approval still standing was given.
   */
  private async approval(repo: string, pr: number, headSha: string): Promise<{ sha: string; first?: number }> {
    const base = `/projects/${projectId(repo)}/merge_requests/${pr}`;
    try {
      const approvals = (await this.gl.json(repo, "GET", `${base}/approvals`)) as { approved_by?: { approved_at?: string | null }[] };
      const times = (approvals.approved_by ?? []).map((a) => Date.parse(a.approved_at ?? "")).filter((t) => !Number.isNaN(t));
      if (!times.length) return { sha: headSha };
      const newest = Math.max(...times);
      const versions = await this.gl.all<{ head_commit_sha: string; created_at: string }>(repo, `${base}/versions?per_page=100`, 1);
      // Newest first.
      const sha = versions.find((v) => Date.parse(v.created_at) <= newest)?.head_commit_sha ?? versions.at(-1)?.head_commit_sha ?? headSha;
      return { sha, first: Math.min(...times) };
    } catch {
      return { sha: headSha };
    }
  }

  async findPullRequest({ repo, head, headRepo }: { repo: string; head: string; headRepo?: string }) {
    // The filter names the branch only: a fork's branch of the same name is told apart by its source project.
    const q = new URLSearchParams({ state: "opened", source_branch: head, per_page: "20" });
    const list = (await this.gl.json(repo, "GET", `/projects/${projectId(repo)}/merge_requests?${q}`)) as MergeRequest[];
    const fork = headRepo && headRepo.toLowerCase() !== repo.toLowerCase() ? await this.numericId(headRepo) : undefined;
    const mr = list.find((m) => (fork === undefined ? m.source_project_id === undefined || m.source_project_id === m.target_project_id : m.source_project_id === fork));
    return mr ? { number: mr.iid, url: mr.web_url, base: mr.target_branch } : undefined;
  }

  async updatePullRequestBase({ repo, pr, base }: { repo: string; pr: number; base: string }) {
    await this.gl.json(repo, "PUT", `/projects/${projectId(repo)}/merge_requests/${pr}`, { target_branch: base });
  }

  /** GitLab has no draft flag to send: the title's "Draft:" prefix is the state, so the title is rewritten. */
  async setDraft({ repo, pr, draft }: { repo: string; pr: number; draft: boolean }) {
    const path = `/projects/${projectId(repo)}/merge_requests/${pr}`;
    const mr = (await this.gl.json(repo, "GET", path)) as { title: string; draft?: boolean | null; work_in_progress?: boolean | null };
    if ((mr.draft ?? mr.work_in_progress ?? DRAFT_TITLE.test(mr.title)) === draft) return;
    await this.gl.json(repo, "PUT", path, { title: draft ? `Draft: ${mr.title}` : readyTitle(mr.title) });
  }

  async closePullRequest({ repo, pr }: { repo: string; pr: number }) {
    await this.gl.json(repo, "PUT", `/projects/${projectId(repo)}/merge_requests/${pr}`, { state_event: "close" });
  }

  async deleteBranch({ repo, branch }: { repo: string; branch: string }) {
    try {
      await this.gl.json(repo, "DELETE", `/projects/${projectId(repo)}/repository/branches/${encodeURIComponent(branch)}`);
      return true;
    } catch (err) {
      // "Branch Not Found": already gone. A project that isn't there is `RepoUnreachable`, not this.
      if (err instanceof GitLabError && err.status === 404) return false;
      throw err;
    }
  }

  async branchHead({ repo, branch }: { repo: string; branch: string }) {
    const data = (await this.gl.json(repo, "GET", `/projects/${projectId(repo)}/repository/branches/${encodeURIComponent(branch)}`)) as { commit: { id: string } };
    return data.commit.id;
  }

  async branches({ repo, query = "", limit = 30 }: { repo: string; query?: string; limit?: number }): Promise<string[]> {
    const q = new URLSearchParams({ per_page: String(Math.min(limit, 100)), ...(query ? { search: query } : {}) });
    const found = (await this.gl.json(repo, "GET", `/projects/${projectId(repo)}/repository/branches?${q}`)) as { name: string }[];
    return found.map((b) => b.name).slice(0, limit);
  }

  async defaultBranch({ repo }: { repo: string }): Promise<string> {
    const project = (await this.gl.json(repo, "GET", `/projects/${projectId(repo)}`)) as { default_branch?: string | null };
    if (!project.default_branch) throw new Error(`${repo} has no default branch`);
    return project.default_branch;
  }

  async readFiles({ repo, ref, dir, match }: { repo: string; ref: string; dir: string; match: (name: string) => boolean }): Promise<RepoFile[]> {
    const q = new URLSearchParams({ path: dir, ref, per_page: "100" });
    const path = `/projects/${projectId(repo)}/repository/tree?${q}`;
    const res = await this.gl.request("GET", path);
    if (!res.ok) {
      const err = await failure(repo, res, `GitLab GET ${path}`);
      // A missing directory or branch inside a project we can see: nothing to read.
      if (err instanceof GitLabError && err.status === 404) return [];
      throw err;
    }
    const entries = ((await res.json()) as { type: string; name: string; path: string }[]).filter((e) => e.type === "blob" && match(e.name)).sort((a, b) => a.name.localeCompare(b.name));
    if (entries.length > READ_FILES_LIMITS.files) throw new Error(`${dir} has ${entries.length} matching files; the limit is ${READ_FILES_LIMITS.files}`);
    return Promise.all(entries.map(async (e) => ({ path: e.path, content: await this.file(repo, ref, e.path, READ_FILES_LIMITS.bytes) })));
  }

  /** Every file path, a hundred a page. Stops at 200,000 entries; what it has by then is still useful. */
  async listFiles({ repo, ref }: { repo: string; ref: string }): Promise<string[]> {
    const q = new URLSearchParams({ ref, recursive: "true", per_page: "100", pagination: "keyset" });
    const entries = await this.gl.all<{ path: string; type: string }>(repo, `/projects/${projectId(repo)}/repository/tree?${q}`, 2000);
    return entries.filter((e) => e.type === "blob").map((e) => e.path);
  }

  readFile({ repo, ref, path }: { repo: string; ref: string; path: string }): Promise<string> {
    return this.file(repo, ref, path);
  }

  private async file(repo: string, ref: string, path: string, maxBytes?: number): Promise<string> {
    const url = `/projects/${projectId(repo)}/repository/files/${encodeURIComponent(path)}/raw?ref=${encodeURIComponent(ref)}`;
    const res = await this.gl.request("GET", url, undefined, { accept: "text/plain" });
    if (!res.ok) throw await failure(repo, res, `GitLab GET ${url}`);
    const size = Number(res.headers.get("x-gitlab-size") ?? res.headers.get("content-length") ?? 0);
    if (maxBytes !== undefined && size > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`${path} is ${size} bytes; the limit is ${maxBytes}`);
    }
    const text = await res.text();
    if (maxBytes !== undefined && Buffer.byteLength(text) > maxBytes) throw new Error(`${path} is ${Buffer.byteLength(text)} bytes; the limit is ${maxBytes}`);
    return text;
  }

  /** One request for the commits, then one per commit for its jobs and statuses (`all` keeps retries). */
  async checkHistory({ repo, branch, limit }: { repo: string; branch: string; limit: number }): Promise<CommitChecks[]> {
    const base = `/projects/${projectId(repo)}/repository/commits`;
    const commits = (await this.gl.json(repo, "GET", `${base}?ref_name=${encodeURIComponent(branch)}&per_page=${Math.min(limit, 100)}`)) as { id: string }[];
    const out: CommitChecks[] = [];
    for (const c of commits) {
      const statuses = await this.gl.all<CommitStatus>(repo, `${base}/${c.id}/statuses?all=true&per_page=100`, 3);
      out.push({
        sha: c.id,
        checks: statuses.filter((s) => s.status !== "manual").map((s) => ({ name: s.name, conclusion: conclusion(s), startedAt: s.started_at ?? s.created_at ?? null, completedAt: s.finished_at ?? null })),
      });
    }
    return out;
  }

  /** The merge request's metadata, and its diff as git prints it, at its own head commit. */
  async pullRequest({ repo, number }: { repo: string; number: number }): Promise<PullRequestSnapshot> {
    const path = `/projects/${projectId(repo)}/merge_requests/${number}`;
    const mr = await this.prepared(repo, number);
    return { number: mr.iid, title: mr.title, url: mr.web_url, headSha: mr.sha ?? "", merged: mr.state === "merged", diff: await this.gl.text(repo, `${path}/raw_diffs`) };
  }
}

/** Failed jobs of a child pipeline whose log the agent gets. */
const MAX_CHILD_JOBS = 3;

/** What `call` gives, or `otherwise` when the token can't see it: a fork it isn't a member of, or a feature the project has turned off. */
async function unlessUnreachable<T>(call: Promise<T>, otherwise: T): Promise<T> {
  try {
    return await call;
  } catch (err) {
    if (err instanceof RepoUnreachable || (err instanceof GitLabError && (err.status === 403 || err.status === 404))) return otherwise;
    throw err;
  }
}

/**
 * Each job once, as the newest pipeline ran it: a pipeline started again on the same commit, or on a new merge
 * of it, leaves the older one's jobs in the list. A branch's pipeline and a merge request's each count.
 */
function newestRuns(jobs: Job[]): Job[] {
  const newest = new Map<string, Job>();
  for (const j of jobs) {
    const key = [j.at.project, (j.ref ?? "").replace(/^(refs\/merge-requests\/\d+)\/.*$/, "$1"), j.name].join("\n");
    const had = newest.get(key);
    if (!had || (j.pipeline_id ?? 0) > (had.pipeline_id ?? 0) || (j.pipeline_id === had.pipeline_id && j.id > had.id)) newest.set(key, j);
  }
  return [...newest.values()];
}

/** A job that has started or finished, or is about to, as `judgeCi` takes it. */
const jobState = (s: CommitStatus): "pending" | "passed" | "failed" =>
  RUNNING.has(s.status) ? "pending" : s.status === "success" || s.status === "skipped" || s.allow_failure ? "passed" : "failed";

/** A job's state in the words the readiness report reads (GitHub's check conclusions); null while it runs. */
function conclusion(s: CommitStatus): string | null {
  if (RUNNING.has(s.status)) return null;
  if (s.status === "success") return "success";
  if (s.status === "skipped") return "skipped";
  if (s.status === "canceled") return "cancelled";
  return s.allow_failure ? "neutral" : "failure";
}

/** A job log without terminal colours and GitLab's section markers. */
export function cleanLog(log: string): string {
  return log
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/section_(start|end):\d+:[^\r\n]*\r?/g, "")
    .replace(/\r(?!\n)/g, "\n");
}
