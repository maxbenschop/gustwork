import { cutText, ipAllowListRefusal, judgeCi, PullRequestExists, READ_FILES_LIMITS, reviewerNames, type ReviewersRequested, RepoUnreachable, retryingFetch, type RetryOptions, type CiStatus, type CommitChecks, type Forge, type ForgeInsights, type GitRemote, type IssueRef, type IssueTracker, type JudgedCheck, type PullRequestSnapshot, type PullRequestStatus, type RepoFile, type ReviewEvent, type ReviewLineComment, type ReviewThread } from "@gustwork/core";
import type { GitHubAuth } from "./auth";

export * from "./auth";
export * from "./docs";
export * from "./code";
export * from "./webhook";
export * from "./identity";

export { READ_FILES_LIMITS } from "@gustwork/core";
export * from "./manifest";
export * from "./polling";

/**
 * GitHub over REST and smart HTTP. With a GitHub App, `auth` mints
 * installation tokens scoped to one repository that last an hour; a token
 * GitHub rejects is dropped and re-minted once. Tokens stay in the worker:
 * sandboxes reach git through the worker's git gateway (see @gustwork/egress).
 */
export class GitHubForge implements Forge, IssueTracker, ForgeInsights {
  readonly kind = "github";
  private api: string;
  private web: string;
  private fetchImpl: typeof fetch;
  /**
   * Responses to conditional GETs, by path. GitHub doesn't count a 304 against the
   * rate limit, so re-asking about a PR that hasn't changed is free. Oldest out first.
   */
  private etags = new Map<string, { etag: string; data: unknown }>();

  constructor(
    private auth: GitHubAuth,
    opts: { api?: string; web?: string; fetch?: typeof fetch; retry?: RetryOptions } = {},
  ) {
    this.api = (opts.api ?? "https://api.github.com").replace(/\/+$/, "");
    this.web = (opts.web ?? "https://github.com").replace(/\/+$/, "");
    // Rate limits, 5xx answers and dropped connections are retried with backoff (#175).
    this.fetchImpl = retryingFetch(opts.fetch ?? fetch, opts.retry);
  }

  /** App tokens are minted without the `workflows` permission (TOKEN_PERMISSIONS), so GitHub refuses their pushes to `.github/workflows/`. A personal token's scopes are its owner's business. */
  get refusesWorkflowPushes(): boolean {
    return this.auth.kind === "app";
  }

  async gitRemote(repo: string): Promise<GitRemote> {
    const token = await this.auth.token(repo);
    return {
      url: `${this.web}/${repo}.git`,
      headers: { authorization: `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}` },
    };
  }

  /** Opens pull requests from a fork (`headRepo`): GitHub names such a head `owner:branch`. */
  readonly forks = true;

  async openPullRequest(input: { repo: string; head: string; headRepo?: string; base: string; title: string; body: string; draft?: boolean; labels?: string[]; reviewers?: string[] }) {
    let pr: { number: number; html_url: string };
    try {
      pr = (await this.call(input.repo, "POST", `/repos/${input.repo}/pulls`, {
        title: cutText(input.title, 250) || "Gustwork change",
        ...forkHead(input.repo, input.head, input.headRepo),
        base: input.base,
        body: input.body,
        draft: input.draft ?? true,
      })) as { number: number; html_url: string };
    } catch (err) {
      // 422 "A pull request already exists for owner:branch."
      if (err instanceof GitHubError && err.status === 422 && /pull request already exists/i.test(err.message)) throw new PullRequestExists(input.repo, input.head, err.message);
      throw err;
    }
    // The pull request is open: a label or a reviewer GitHub refuses must not make the run open it again.
    const problems: string[] = [];
    const why = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 300);
    if (input.labels?.length) {
      // A pull request is an issue as far as labels go. GitHub creates a label the repository doesn't have yet.
      await this.call(input.repo, "POST", `/repos/${input.repo}/issues/${pr.number}/labels`, { labels: input.labels }).catch((err: unknown) => problems.push(`GitHub didn't take the labels ${input.labels!.join(", ")}: ${why(err)}`));
    }
    let requested: string[] | undefined;
    if (input.reviewers?.length) {
      const asked = await this.requestReviewers({ repo: input.repo, pr: pr.number, reviewers: input.reviewers }).catch((err: unknown) => ({ requested: [] as string[], problems: [`GitHub didn't take the review requests: ${why(err)}`] }));
      problems.push(...asked.problems);
      requested = asked.requested;
    }
    return { number: pr.number, url: pr.html_url, ...(problems.length ? { problems } : {}), ...(requested ? { requested } : {}) };
  }

  /** "org/team" is a team of the repository's organization; anything else is a login. GitHub can't ask by email address. */
  async requestReviewers({ repo, pr, reviewers }: { repo: string; pr: number; reviewers: string[] }): Promise<ReviewersRequested> {
    const names = reviewerNames(reviewers);
    const problems: string[] = [];
    const byEmail = names.filter((n) => n.includes("@"));
    for (const n of byEmail) problems.push(`GitHub can't request a review by email address (${n}); name the reviewer by login`);
    const askable = names.filter((n) => !n.includes("@"));
    const ask = (list: string[]) =>
      this.call(repo, "POST", `/repos/${repo}/pulls/${pr}/requested_reviewers`, {
        reviewers: list.filter((n) => !n.includes("/")),
        team_reviewers: list.filter((n) => n.includes("/")).map((n) => n.slice(n.indexOf("/") + 1)),
      });
    // GitHub refuses the whole request when one name is not a collaborator, or is the author: then each is asked alone.
    const refused = (err: unknown): err is GitHubError => err instanceof GitHubError && (err.status === 422 || err.status === 404);
    if (!askable.length) return { requested: [], problems };
    try {
      await ask(askable);
      return { requested: askable, problems };
    } catch (err) {
      if (!refused(err)) throw err;
      if (askable.length === 1) return { requested: [], problems: [...problems, `GitHub didn't request a review from ${askable[0]}: ${err.message.slice(0, 200)}`] };
    }
    const requested: string[] = [];
    for (const name of askable) {
      try {
        await ask([name]);
        requested.push(name);
      } catch (err) {
        if (!refused(err)) throw err;
        problems.push(`GitHub didn't request a review from ${name}: ${err.message.slice(0, 200)}`);
      }
    }
    return { requested, problems };
  }

  /**
   * Every check run and the combined commit status together: external CI (Jenkins, CircleCI,
   * Buildkite...) reports through statuses (#169). With `base`, each is marked with whether that branch
   * requires it, and a required check that hasn't reported yet is waited for (gustwork#210).
   *
   * GitHub Actions' check runs don't say everything, so its workflow runs are read too: whether any
   * was started for this commit (gustwork#381), which one took another's place (gustwork#384), and
   * whether more jobs are to come (gustwork#386).
   */
  async ciStatus({ repo, ref, base, ignore, expectMissing }: { repo: string; ref: string; branch?: string; base?: string; ignore?: readonly string[]; expectMissing?: boolean }): Promise<CiStatus> {
    // Read before the check runs: a workflow that is finished by now has all its jobs among them.
    const workflows = await this.workflowRuns(repo, ref);
    const [runs, statuses, required] = await Promise.all([this.checkRuns(repo, ref), this.commitStatuses(repo, ref), base === undefined ? undefined : this.requiredChecks(repo, base)]);
    const mark = (name: string) => (required ? { required: required.includes(name) } : {});
    const bySuite = new Map((workflows ?? []).map((w) => [w.check_suite_id, w]));
    const workflowOf = (r: CheckRun) => (r.check_suite?.id === undefined ? undefined : bySuite.get(r.check_suite.id));
    type Check = JudgedCheck & { run?: CheckRun; status?: (typeof statuses)[number]; unstarted?: WorkflowRun };
    const checks: Check[] = [
      ...standing(runs, workflows ?? [], workflowOf).map((r) => ({ name: r.name, ...stateOf(r), ...mark(r.name), ...(workflowOf(r) && isGoing(r) ? { more: true } : {}), run: r })),
      ...statuses.map((s) => ({ name: s.context, state: s.state === "pending" ? ("pending" as const) : s.state === "success" ? ("passed" as const) : ("failed" as const), ...mark(s.context), status: s })),
    ];
    // GitHub lists a job that waits for another (`needs:`) once that one is done, and no job at all of
    // a workflow that is held back. In between, the workflow itself is the check that isn't finished.
    for (const w of workflows ?? []) {
      if (w.status === "completed" || runs.some((r) => workflowOf(r) === w && r.status !== "completed")) continue;
      const name = w.name || w.path || "GitHub Actions";
      checks.push({ name, state: "pending", ...mark(name), ...(isGoing(w) ? { more: true } : {}) });
    }
    // Workflows that ended without a job, when nothing else speaks for the commit: no check will ever report for them.
    // Beside other checks they don't count, because GitHub fails a broken workflow file on every push, whatever it is for.
    let stalled: string | undefined;
    if (!checks.length) {
      const failed = (workflows ?? []).filter((w) => w.conclusion === "failure" || w.conclusion === "startup_failure");
      for (const w of failed) checks.push({ name: w.name || w.path || "GitHub Actions", state: "failed", ...mark(w.name ?? ""), unstarted: w });
      if (!failed.length && workflows?.some((w) => w.conclusion === "action_required")) stalled = "GitHub waits for a maintainer to approve this pull request's workflow runs. Approve them on the pull request.";
    }
    // "Expected: waiting for status to be reported": a required check nothing has reported for yet.
    for (const name of expectMissing === false ? [] : (required ?? [])) if (!checks.some((c) => c.name === name)) checks.push({ name, state: "pending", required: true, expected: true });
    let logged = 0;
    const verdict = await judgeCi(checks, { ignore, started: workflows && workflows.length > 0 }, (c) => {
      if (c.unstarted) return `- ${c.name}: GitHub ended this workflow (${c.unstarted.conclusion}) before it had a job. Its file${c.unstarted.path ? `, ${c.unstarted.path},` : ""} is most likely invalid.`;
      const s = c.status;
      if (s) return `- ${s.context}: ${s.state}\n${(s.description ?? "").slice(0, 1500)}${s.target_url ? `\n${s.target_url}` : ""}`;
      return this.runFailure(repo, c.run!, logged++ < MAX_LOGGED_RUNS);
    });
    return stalled && verdict.none ? { ...verdict, stalled } : verdict;
  }

  /**
   * The names of the status checks `base` requires before a merge, from its rulesets and its
   * classic branch protection; both are readable with read access to the repository. Undefined
   * when it requires none or GitHub won't say: every check then counts.
   */
  private async requiredChecks(repo: string, base: string): Promise<string[] | undefined> {
    const names = new Set<string>();
    // Not found (no such branch, rulesets not on this GitHub Enterprise Server) or not allowed reads
    // as "requires nothing". Anything else (a rate limit, a bad gateway) fails the poll, which is
    // tried again: a verdict must not flip because the rules couldn't be read once.
    const read = async (path: string) => {
      const res = await this.request(repo, "GET", path);
      if (res.ok) return (await res.json()) as unknown;
      if (res.status === 404 || (res.status === 403 && !(await rateLimited(res.clone())))) return undefined;
      throw await failure(repo, res, `GitHub GET ${path} failed`);
    };
    const branch = base.split("/").map(encodeURIComponent).join("/");
    type Rule = { type?: string; parameters?: { required_status_checks?: { context?: string }[] } };
    // Every active rule for the branch, page by page: a required_status_checks rule past the first hundred counts too.
    const allRules = async () => {
      const rules: Rule[] = [];
      for (let page = 1; page <= MAX_CI_PAGES; page++) {
        const data = await read(`/repos/${repo}/rules/branches/${branch}?per_page=100&page=${page}`);
        if (!Array.isArray(data)) break;
        rules.push(...(data as Rule[]));
        if (data.length < 100) break;
      }
      return rules;
    };
    const [rules, protectedBranch] = await Promise.all([allRules(), read(`/repos/${repo}/branches/${branch}`)]);
    for (const rule of rules) {
      if (rule.type === "required_status_checks") for (const c of rule.parameters?.required_status_checks ?? []) if (c.context) names.add(c.context);
    }
    const protection = (protectedBranch as { protection?: { enabled?: boolean; required_status_checks?: { enforcement_level?: string; contexts?: string[]; checks?: { context?: string }[] } } } | undefined)?.protection;
    const classic = protection?.enabled === false ? undefined : protection?.required_status_checks;
    if (classic && classic.enforcement_level !== "off") for (const c of [...(classic.contexts ?? []), ...(classic.checks ?? []).map((x) => x.context)]) if (c) names.add(c);
    return names.size ? [...names] : undefined;
  }

  /**
   * What the fix agent reads about one failed check run: its name, verdict and output, then (with
   * `detail`) its error annotations and, for a GitHub Actions job, the end of the job log. Actions
   * leaves `output` nearly empty; the error is in those two (#176).
   */
  private async runFailure(repo: string, run: CheckRun, detail: boolean): Promise<string> {
    const head = `- ${run.name}: ${run.conclusion}\n${(run.output?.summary ?? "").slice(0, 1500)}\n${(run.output?.text ?? "").slice(-2500)}`;
    if (!detail || run.id === undefined) return head;
    const [annotations, log] = await Promise.all([
      run.output?.annotations_count ? this.errorAnnotations(repo, run.id) : "",
      run.app?.slug === "github-actions" ? this.jobLog(repo, run.id) : "",
    ]);
    return [head, annotations, log].filter(Boolean).join("\n");
  }

  /** A check run's error annotations, one per line: `path:line: message`. Empty when GitHub won't give them. */
  private async errorAnnotations(repo: string, run: number): Promise<string> {
    type Annotation = { path?: string; start_line?: number; annotation_level?: string; title?: string | null; message?: string | null };
    try {
      const res = await this.request(repo, "GET", `/repos/${repo}/check-runs/${run}/annotations?per_page=50`);
      if (!res.ok) return "";
      return ((await res.json()) as Annotation[])
        .filter((a) => a.annotation_level === "failure")
        .map((a) => `${a.path ?? ""}:${a.start_line ?? ""}: ${[a.title, a.message].filter(Boolean).join(": ")}`.slice(0, 500))
        .join("\n")
        .slice(0, 1500);
    } catch {
      return "";
    }
  }

  /**
   * The end of a GitHub Actions job's log (a check run's id is its job's id). Empty when GitHub
   * won't give it: an installation that hasn't accepted `actions: read` gets a 403, and logs expire.
   * The agent then works from the summary, as before.
   */
  private async jobLog(repo: string, job: number): Promise<string> {
    try {
      // GitHub answers with a redirect to a short-lived download URL, which fetch follows.
      const res = await this.request(repo, "GET", `/repos/${repo}/actions/jobs/${job}/logs`);
      if (!res.ok) return "";
      return logTail(await res.text());
    } catch {
      return "";
    }
  }

  /** Every check run on `ref`, the latest of each, page by page (GitHub serves 100 at a time). */
  private async checkRuns(repo: string, ref: string) {
    const runs: CheckRun[] = [];
    for (let page = 1; page <= MAX_CI_PAGES; page++) {
      const data = (await this.call(repo, "GET", `/repos/${repo}/commits/${ref}/check-runs?per_page=100&page=${page}`)) as { total_count?: number; check_runs: CheckRun[] };
      runs.push(...data.check_runs);
      if (data.check_runs.length < 100 || runs.length >= (data.total_count ?? Infinity)) break;
    }
    return runs;
  }

  /**
   * The runs of GitHub Actions workflows for commit `sha`, whatever event started them. Undefined
   * when GitHub won't say, as for an installation that hasn't accepted `actions: read`: the check
   * runs are then judged by themselves.
   */
  private async workflowRuns(repo: string, sha: string): Promise<WorkflowRun[] | undefined> {
    // GitHub finds them by a whole commit id only.
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) return undefined;
    const runs: WorkflowRun[] = [];
    try {
      for (let page = 1; page <= MAX_CI_PAGES; page++) {
        const list = (await this.conditionalGet(repo, `/repos/${repo}/actions/runs?head_sha=${sha}&per_page=100&page=${page}`, pickWorkflowRuns)) as WorkflowRun[] | undefined;
        // A server that doesn't know the filter answers with the runs of every commit.
        if (!list || list.some((r) => r.head_sha !== sha)) return undefined;
        runs.push(...list);
        if (list.length < 100) break;
      }
    } catch (err) {
      if (err instanceof RepoUnreachable) return undefined;
      throw err;
    }
    return runs;
  }

  /**
   * The latest commit status of each context on `ref`. An installation that hasn't accepted the
   * `statuses` permission gets a 403: that reads as no statuses, so checks alone decide (#169).
   */
  private async commitStatuses(repo: string, ref: string) {
    type Status = { context: string; state: string; description?: string | null; target_url?: string | null };
    const statuses: Status[] = [];
    for (let page = 1; page <= MAX_CI_PAGES; page++) {
      const path = `/repos/${repo}/commits/${ref}/status?per_page=100&page=${page}`;
      const res = await this.request(repo, "GET", path);
      if (res.status === 403 && !(await rateLimited(res.clone()))) return [];
      if (!res.ok) throw await failure(repo, res, `GitHub GET ${path} failed`);
      const data = (await res.json()) as { total_count?: number; statuses?: Status[] };
      const list = data.statuses ?? [];
      statuses.push(...list);
      if (list.length < 100 || statuses.length >= (data.total_count ?? Infinity)) break;
    }
    return statuses;
  }

  async postReview(input: { repo: string; pr: number; body: string; event?: ReviewEvent; commitId?: string; comments?: ReviewLineComment[] }) {
    const { repo, pr, body, event = "COMMENT", commitId, comments = [] } = input;
    const payload = {
      body,
      event,
      ...(commitId ? { commit_id: commitId } : {}),
      comments: comments.map((c) => ({
        path: c.path,
        line: c.line,
        side: "RIGHT",
        ...(c.startLine ? { start_line: c.startLine, start_side: "RIGHT" } : {}),
        body: c.body,
      })),
    };
    try {
      await this.call(repo, "POST", `/repos/${repo}/pulls/${pr}/reviews`, payload);
    } catch (err) {
      // GitHub returns 422 when requesting changes is not allowed, for example on the app's own pull request.
      if (event !== "REQUEST_CHANGES" || !(err instanceof GitHubError) || err.status !== 422) throw err;
      await this.call(repo, "POST", `/repos/${repo}/pulls/${pr}/reviews`, { ...payload, event: "COMMENT" });
    }
  }

  /**
   * Comments on an issue. With an App, give this forge a session with ISSUE_PERMISSIONS:
   * run tokens don't ask for `issues`, so installations that never granted it keep working.
   */
  async comment(issue: IssueRef, body: string) {
    if (issue.tracker !== "github") throw new Error(`not a GitHub issue: ${issue.tracker}`);
    await this.call(issue.repo, "POST", `/repos/${issue.repo}/issues/${issue.number}/comments`, { body });
  }

  /**
   * Bodies of the reviews and review comments Gustwork itself posted. Everyone
   * else's are ignored: anyone on the pull request could otherwise write a
   * `gustwork:finding` marker and hide the findings on those lines.
   */
  async reviewHistory({ repo, pr }: { repo: string; pr: number }): Promise<string[]> {
    const me = await this.login(repo);
    const bodies: string[] = [];
    for (const kind of ["comments", "reviews"]) {
      // Ten pages of a hundred is far more than any pull request a reviewer should see.
      for (let page = 1; page <= 10; page++) {
        const items = (await this.call(repo, "GET", `/repos/${repo}/pulls/${pr}/${kind}?per_page=100&page=${page}`)) as {
          body?: string | null;
          user?: { login?: string } | null;
        }[];
        bodies.push(...items.filter((i) => i.user?.login === me).map((i) => i.body ?? "").filter(Boolean));
        if (items.length < 100) break;
      }
    }
    return bodies;
  }

  async pullRequestStatus({ repo, pr }: { repo: string; pr: number }): Promise<PullRequestStatus> {
    const data = (await this.conditionalGet(repo, `/repos/${repo}/pulls/${pr}`)) as {
      state: string;
      draft?: boolean;
      merged: boolean;
      merged_at?: string | null;
      closed_at?: string | null;
      merge_commit_sha?: string | null;
      additions: number;
      deletions: number;
      base?: { ref: string };
      head?: { sha: string };
      mergeable?: boolean | null;
      mergeable_state?: string;
    };
    // GitHub works mergeability out in the background and answers null until it has. The answer
    // arriving doesn't always change the ETag, so an unfinished one is never served from the cache.
    if (data.state === "open" && typeof data.mergeable !== "boolean") this.etags.delete(`/repos/${repo}/pulls/${pr}`);
    const reviews = (await this.conditionalGet(repo, `/repos/${repo}/pulls/${pr}/reviews?per_page=100`)) as {
      user: { login: string; type?: string } | null;
      state: string;
      commit_id?: string | null;
      submitted_at?: string | null;
    }[];
    const review = decisiveReview(reviews);
    // People only: Gustwork's own AI review is posted by a bot.
    const human = reviews.filter((r) => r.user && r.user.type !== "Bot" && r.submitted_at);
    const approvals = reviews.filter((r) => r.state === "APPROVED" && r.user && review.state === "approved" && review.by.includes(r.user.login));
    return {
      state: data.merged ? "merged" : data.state === "closed" ? "closed" : "open",
      review,
      additions: data.additions,
      deletions: data.deletions,
      base: data.base?.ref ?? "",
      // "dirty" is GitHub's word for conflicts. Blocked, behind and unstable all merge cleanly as far as the code goes.
      mergeable: data.state !== "open" ? "unknown" : data.mergeable === false || data.mergeable_state === "dirty" ? "conflicting" : data.mergeable === true ? "clean" : "unknown",
      headSha: data.head?.sha ?? "",
      approvedSha: approvals.at(-1)?.commit_id ?? null,
      firstReviewedAt: human.length ? new Date(Math.min(...human.map((r) => Date.parse(r.submitted_at!)))) : null,
      mergedAt: data.merged_at ? new Date(data.merged_at) : null,
      // On an open pull request this is GitHub's trial merge, which never lands.
      mergeSha: data.merged ? (data.merge_commit_sha?.toLowerCase() ?? null) : null,
      closedAt: data.closed_at ? new Date(data.closed_at) : null,
      draft: data.draft ?? false,
    };
  }

  async findPullRequest({ repo, head, headRepo }: { repo: string; head: string; headRepo?: string }) {
    const owner = (headRepo ?? repo).split("/")[0]!;
    // The filter names the head's owner, not its repository: an organization that holds the repository and
    // a fork of it has both under one owner, so the head's repository is checked on what comes back.
    const q = new URLSearchParams({ head: `${owner}:${head}`, state: "open", per_page: "30" });
    const list = (await this.call(repo, "GET", `/repos/${repo}/pulls?${q}`)) as { number: number; html_url: string; base: { ref: string }; head?: { repo?: { full_name?: string } | null } }[];
    const from = (headRepo ?? repo).toLowerCase();
    const pr = list.find((p) => (p.head?.repo?.full_name ?? repo).toLowerCase() === from);
    return pr ? { number: pr.number, url: pr.html_url, base: pr.base.ref } : undefined;
  }

  async updatePullRequestBase({ repo, pr, base }: { repo: string; pr: number; base: string }) {
    await this.call(repo, "PATCH", `/repos/${repo}/pulls/${pr}`, { base });
  }

  /** REST can't change a pull request's draft state: only GraphQL's two mutations can, by node id. */
  async setDraft({ repo, pr, draft }: { repo: string; pr: number; draft: boolean }) {
    const data = (await this.call(repo, "GET", `/repos/${repo}/pulls/${pr}`)) as { node_id: string; draft?: boolean };
    if ((data.draft ?? false) === draft) return;
    await this.graphql(repo, draft ? CONVERT_TO_DRAFT_MUTATION : MARK_READY_MUTATION, { id: data.node_id });
    // The cached answer still says what it was before.
    this.etags.delete(`/repos/${repo}/pulls/${pr}`);
  }

  async closePullRequest({ repo, pr }: { repo: string; pr: number }) {
    await this.call(repo, "PATCH", `/repos/${repo}/pulls/${pr}`, { state: "closed" });
  }

  async deleteBranch({ repo, branch }: { repo: string; branch: string }) {
    const path = `/repos/${repo}/git/refs/heads/${branch.split("/").map(encodeURIComponent).join("/")}`;
    const res = await this.request(repo, "DELETE", path);
    // 422 "Reference does not exist": the branch is already gone. A 404 is the repository itself.
    if (!res.ok && res.status !== 422) throw await failure(repo, res, `GitHub DELETE ${path} failed`);
    await res.body?.cancel().catch(() => {});
    return res.ok;
  }

  async branchHead({ repo, branch }: { repo: string; branch: string }) {
    const data = (await this.call(repo, "GET", `/repos/${repo}/branches/${encodeURIComponent(branch)}`)) as { commit: { sha: string } };
    return data.commit.sha;
  }

  async branches({ repo, query = "", limit = 30 }: { repo: string; query?: string; limit?: number }): Promise<string[]> {
    // Refs under `heads/<query>`: GitHub's REST API has no search inside branch names.
    const prefix = query.split("/").map(encodeURIComponent).join("/");
    const refs = (await this.call(repo, "GET", `/repos/${repo}/git/matching-refs/heads/${prefix}?per_page=${Math.min(limit, 100)}`)) as { ref: string }[];
    return refs.map((r) => r.ref.replace(/^refs\/heads\//, "")).slice(0, limit);
  }

  async defaultBranch({ repo }: { repo: string }): Promise<string> {
    const data = (await this.call(repo, "GET", `/repos/${repo}`)) as { default_branch?: string };
    if (!data.default_branch) throw new Error(`${repo} has no default branch`);
    return data.default_branch;
  }

  async readFiles({ repo, ref, dir, match }: { repo: string; ref: string; dir: string; match: (name: string) => boolean }): Promise<RepoFile[]> {
    const q = `?ref=${encodeURIComponent(ref)}`;
    const contents = (p: string) => `/repos/${repo}/contents/${p.split("/").map(encodeURIComponent).join("/")}${q}`;
    const res = await this.request(repo, "GET", contents(dir));
    if (res.status === 404) return []; // missing directory
    if (!res.ok) throw await failure(repo, res, `GitHub GET ${contents(dir)} failed`);
    const listing = await res.json();
    if (!Array.isArray(listing)) return []; // `dir` is a file
    const entries = (listing as { type: string; name: string; path: string; size: number }[])
      .filter((e) => e.type === "file" && match(e.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (entries.length > READ_FILES_LIMITS.files) throw new Error(`${dir} has ${entries.length} matching files; the limit is ${READ_FILES_LIMITS.files}`);
    return Promise.all(
      entries.map(async (e) => {
        if (e.size > READ_FILES_LIMITS.bytes) throw new Error(`${e.path} is ${e.size} bytes; the limit is ${READ_FILES_LIMITS.bytes}`);
        const file = (await this.call(repo, "GET", contents(e.path))) as { content: string; encoding: string };
        return { path: e.path, content: file.encoding === "base64" ? Buffer.from(file.content, "base64").toString("utf8") : file.content };
      }),
    );
  }

  /** The whole tree in one request. GitHub truncates very large trees (~100k entries); what it returns is still useful. */
  async listFiles({ repo, ref }: { repo: string; ref: string }): Promise<string[]> {
    const data = (await this.call(repo, "GET", `/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`)) as { tree: { path: string; type: string }[] };
    return data.tree.filter((e) => e.type === "blob").map((e) => e.path);
  }

  async readFile({ repo, ref, path }: { repo: string; ref: string; path: string }): Promise<string> {
    const data = (await this.call(repo, "GET", `/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`)) as { content?: string; encoding?: string };
    if (data.encoding !== "base64" || typeof data.content !== "string") throw new Error(`${path} is not a file or is too large`);
    return Buffer.from(data.content, "base64").toString("utf8");
  }

  /** One request for the commits, then one per commit for its check runs (`filter=all` keeps re-runs). */
  async checkHistory({ repo, branch, limit }: { repo: string; branch: string; limit: number }): Promise<CommitChecks[]> {
    const commits = (await this.call(repo, "GET", `/repos/${repo}/commits?sha=${encodeURIComponent(branch)}&per_page=${Math.min(limit, 100)}`)) as { sha: string }[];
    const out: CommitChecks[] = [];
    for (const c of commits) {
      const data = (await this.call(repo, "GET", `/repos/${repo}/commits/${c.sha}/check-runs?filter=all&per_page=100`)) as {
        check_runs: { name: string; conclusion: string | null; started_at: string | null; completed_at: string | null }[];
      };
      out.push({
        sha: c.sha,
        checks: data.check_runs.map((r) => ({ name: r.name, conclusion: r.conclusion, startedAt: r.started_at, completedAt: r.completed_at })),
      });
    }
    return out;
  }

  /** The PR's metadata, and its diff exactly as GitHub shows it: base...head at the PR's own head commit. */
  async pullRequest({ repo, number }: { repo: string; number: number }): Promise<PullRequestSnapshot> {
    const path = `/repos/${repo}/pulls/${number}`;
    const pr = (await this.call(repo, "GET", path)) as { number: number; title: string; html_url: string; merged: boolean; head: { sha: string } };
    const res = await this.request(repo, "GET", path, undefined, { accept: "application/vnd.github.diff" });
    if (!res.ok) throw await failure(repo, res, `GitHub GET ${path} failed`);
    return { number: pr.number, title: pr.title, url: pr.html_url, headSha: pr.head.sha, merged: pr.merged, diff: await res.text() };
  }

  /** With an App: `<slug>[bot]` and the no-reply address GitHub links to the App's bot account, so its commits show the App. */
  async commitAuthor(repo: string): Promise<{ name: string; email: string } | undefined> {
    if (!this.auth.botLogin) return undefined;
    const login = await this.auth.botLogin();
    const user = (await this.call(repo, "GET", `/users/${encodeURIComponent(login)}`)) as { id: number };
    const host = new URL(this.web).hostname;
    return { name: login, email: `${user.id}+${login}@${host === "github.com" ? "users.noreply.github.com" : `noreply.${host}`}` };
  }

  /**
   * GitHub keeps three kinds of review feedback, and only the first is a thread of its own:
   * comments on lines of the diff (read over GraphQL, the one API that says whether a thread is
   * resolved), the summary a person submits a review with, and comments in the conversation.
   * The last two can't be answered in place or resolved, so Gustwork answers them with a
   * conversation comment that names what it answers (`replyMarker`), and reads that back as the reply.
   */
  async reviewThreads({ repo, pr, own: ownOnly = false }: { repo: string; pr: number; own?: boolean }): Promise<ReviewThread[]> {
    const me = await this.login(repo);
    // GraphQL names an App's account without the "[bot]" that REST adds.
    const own = (login: string | undefined) => !!login && (login === me || `${login}[bot]` === me);
    const [owner, name] = repo.split("/");
    const found: { at: number; thread: ReviewThread }[] = [];

    type Node = { isResolved: boolean; path: string | null; line: number | null; originalLine: number | null; comments: { nodes: { databaseId: number; body: string; createdAt: string; author: { login: string; __typename: string } | null }[] } };
    let after: string | null = null;
    for (let page = 0; page < MAX_THREAD_PAGES; page++) {
      const data = (await this.graphql(repo, REVIEW_THREADS_QUERY, { owner, name, pr, after })) as {
        repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: Node[] } } | null } | null;
      };
      const threads = data.repository?.pullRequest?.reviewThreads;
      if (!threads) break;
      for (const t of threads.nodes) {
        const [first, ...rest] = t.comments.nodes;
        if (!first?.author) continue;
        // Gustwork's own findings and people's threads never mix: a re-review follows up on the first, a run answers the second.
        if (ownOnly ? !own(first.author.login) : first.author.__typename === "Bot" || own(first.author.login)) continue;
        found.push({
          at: Date.parse(first.createdAt) || 0,
          thread: {
            id: `line:${first.databaseId}`,
            path: t.path,
            // An outdated thread has no line any more. Its original line is numbered in the commit that was
            // reviewed, which says nothing about the code now: a follow-up on Gustwork's own findings gets none.
            line: t.line ?? (ownOnly ? null : t.originalLine) ?? null,
            author: first.author.login,
            body: first.body,
            resolved: t.isResolved,
            replies: rest.map((c) => ({ author: c.author?.login ?? "ghost", body: c.body, own: own(c.author?.login) })),
          },
        });
      }
      if (!threads.pageInfo.hasNextPage) break;
      after = threads.pageInfo.endCursor;
    }
    // Only a comment on a line is a thread Gustwork can have started as a finding.
    if (ownOnly) return found.sort((a, b) => a.at - b.at).map((f) => f.thread);

    type Flat = { id: number; body?: string | null; user?: { login?: string; type?: string } | null; created_at?: string; submitted_at?: string | null };
    const [reviews, comments] = await Promise.all([this.pages<Flat>(repo, `/repos/${repo}/pulls/${pr}/reviews`), this.pages<Flat>(repo, `/repos/${repo}/issues/${pr}/comments`)]);
    /** Gustwork's answers to summaries and conversation comments, by what they answer. */
    const answers = new Map<string, string[]>();
    for (const c of comments) {
      const m = c.user?.login === me ? REPLY_MARKER.exec(c.body ?? "") : null;
      if (m) answers.set(m[1]!, [...(answers.get(m[1]!) ?? []), stripReply(c.body ?? "")]);
    }
    const flat = (kind: "summary" | "comment", list: Flat[]) => {
      for (const c of list) {
        const login = c.user?.login;
        if (!login || c.user?.type === "Bot" || login === me || !c.body?.trim()) continue;
        const id = `${kind}:${c.id}`;
        found.push({
          at: Date.parse(c.submitted_at ?? c.created_at ?? "") || 0,
          thread: { id, path: null, line: null, author: login, body: c.body, resolved: false, replies: (answers.get(id) ?? []).map((body) => ({ author: me, body, own: true })) },
        });
      }
    };
    flat("summary", reviews);
    flat("comment", comments);
    return found.sort((a, b) => a.at - b.at).map((f) => f.thread);
  }

  async replyToReviewThread({ repo, pr, thread, body }: { repo: string; pr: number; thread: string; body: string }): Promise<void> {
    const m = /^(line|summary|comment):(\d+)$/.exec(thread);
    if (!m) throw new Error(`not a GitHub review thread: ${thread}`);
    if (m[1] === "line") {
      await this.call(repo, "POST", `/repos/${repo}/pulls/${pr}/comments/${m[2]}/replies`, { body });
      return;
    }
    const anchor = m[1] === "summary" ? `pullrequestreview-${m[2]}` : `issuecomment-${m[2]}`;
    await this.call(repo, "POST", `/repos/${repo}/issues/${pr}/comments`, { body: `> In reply to ${this.web}/${repo}/pull/${pr}#${anchor}\n\n${body}\n\n${replyMarker(thread)}` });
  }

  /** Works with `pull_requests: write` alone, as replies in the conversation do. Reacting twice is not an error. */
  async acknowledgeComment({ repo, comment }: { repo: string; pr: number; comment: string }): Promise<void> {
    if (!/^\d+$/.test(comment)) throw new Error(`not a GitHub comment: ${comment}`);
    await this.call(repo, "POST", `/repos/${repo}/issues/comments/${comment}/reactions`, { content: "eyes" });
  }

  readonly resolvesThreads = true;

  /**
   * Resolves a line thread. GraphQL alone can do it and it names a thread by its node id, which
   * `reviewThreads` does not carry: the thread is looked up again by its first comment.
   */
  async resolveThread({ repo, pr, thread }: { repo: string; pr: number; thread: string }): Promise<void> {
    const m = /^line:(\d+)$/.exec(thread);
    if (!m) throw new Error(`not a GitHub review thread that can be resolved: ${thread}`);
    const [owner, name] = repo.split("/");
    let after: string | null = null;
    for (let page = 0; page < MAX_THREAD_PAGES; page++) {
      const data = (await this.graphql(repo, REVIEW_THREADS_QUERY, { owner, name, pr, after })) as {
        repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: { id: string; isResolved: boolean; comments: { nodes: { databaseId: number }[] } }[] } } | null } | null;
      };
      const threads = data.repository?.pullRequest?.reviewThreads;
      if (!threads) break;
      const node = threads.nodes.find((t) => t.comments.nodes[0]?.databaseId === Number(m[1]));
      if (node) {
        if (!node.isResolved) await this.graphql(repo, RESOLVE_THREAD_MUTATION, { id: node.id });
        return;
      }
      if (!threads.pageInfo.hasNextPage) break;
      after = threads.pageInfo.endCursor;
    }
    throw new GitHubError(404, `GitHub has no review thread ${thread} on ${repo}#${pr}`);
  }

  /** Every page of a list, a hundred at a time: far more than any pull request a person reviews. */
  private async pages<T>(repo: string, path: string): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; page <= 10; page++) {
      const items = (await this.call(repo, "GET", `${path}?per_page=100&page=${page}`)) as T[];
      out.push(...items);
      if (items.length < 100) break;
    }
    return out;
  }

  /** GitHub's GraphQL API: next to REST on github.com, under `/api/graphql` on GitHub Enterprise Server (REST is `/api/v3`). */
  private async graphql(repo: string, query: string, variables: Record<string, unknown>): Promise<unknown> {
    const path = "/graphql";
    const token = await this.auth.token(repo);
    const res = await this.fetchImpl(`${this.api.replace(/\/v3$/, "")}${path}`, {
      method: "POST",
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) throw await failure(repo, res, `GitHub POST ${path} failed`);
    const out = (await res.json()) as { data?: unknown; errors?: { type?: string; message?: string }[] };
    if (out.errors?.length) {
      const text = out.errors.map((e) => e.message ?? "").join("; ").slice(0, 500);
      // GraphQL answers 200 for a repository it won't show.
      if (out.errors.some((e) => e.type === "NOT_FOUND" || e.type === "FORBIDDEN")) throw new RepoUnreachable(repo, ipAllowListRefusal(text) ?? `GitHub POST ${path} failed: ${text}. Gustwork's GitHub App can't reach ${repo}.`);
      throw new GitHubError(res.status, `GitHub POST ${path} failed: ${text}`);
    }
    return out.data;
  }

  private me?: Promise<string>;

  /** Who Gustwork posts as: the App's bot account, or the token's user. */
  private login(repo: string): Promise<string> {
    if (!this.me) {
      const p = this.auth.botLogin
        ? this.auth.botLogin()
        : (this.call(repo, "GET", "/user") as Promise<{ login: string }>).then((u) => u.login);
      p.catch(() => this.me === p && (this.me = undefined));
      this.me = p;
    }
    return this.me;
  }

  /** A GET that sends the last ETag and reuses the cached body on 304 Not Modified. Only what `pick` takes from the body is kept. */
  private async conditionalGet(repo: string, path: string, pick: (body: unknown) => unknown = (body) => body): Promise<unknown> {
    const cached = this.etags.get(path);
    const res = await this.request(repo, "GET", path, undefined, cached ? { "if-none-match": cached.etag } : {});
    if (res.status === 304 && cached) {
      // Refresh its place so busy paths stay cached.
      this.etags.delete(path);
      this.etags.set(path, cached);
      return cached.data;
    }
    if (!res.ok) throw await failure(repo, res, `GitHub GET ${path} failed`);
    const data = pick(await res.json());
    const etag = res.headers.get("etag");
    this.etags.delete(path);
    if (etag) {
      this.etags.set(path, { etag, data });
      if (this.etags.size > MAX_CACHED_RESPONSES) this.etags.delete(this.etags.keys().next().value!);
    }
    return data;
  }

  private async call(repo: string, method: string, path: string, body?: unknown): Promise<unknown> {
    const res = await this.request(repo, method, path, body);
    if (!res.ok) throw await failure(repo, res, `GitHub ${method} ${path} failed`);
    return res.status === 204 ? null : res.json();
  }

  private async request(repo: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}, retried = false): Promise<Response> {
    const token = await this.auth.token(repo);
    const res = await this.fetchImpl(`${this.api}${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
        ...(body ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    // Expired or revoked: mint a new token and try once more.
    if (res.status === 401 && !retried && this.auth.kind === "app") {
      this.auth.invalidate(repo);
      return this.request(repo, method, path, body, headers, true);
    }
    return res;
  }
}

/**
 * The error for a failed response. A 404 or a 403 that isn't a rate limit means GitHub won't show
 * this repository to Gustwork at all: the App lost access to it, it was deleted, or the organization's
 * IP allow list keeps this server out.
 */
async function failure(repo: string, res: Response, what: string): Promise<Error> {
  const text = (await res.text()).slice(0, 500);
  if (res.status === 404 || (res.status === 403 && !isRateLimit(res, text))) {
    return new RepoUnreachable(repo, ipAllowListRefusal(text) ?? `${what}: ${res.status}. Gustwork's GitHub App can't reach ${repo}.`);
  }
  return new GitHubError(res.status, `${what}: ${res.status} ${text}`);
}

function isRateLimit(res: Response, text: string): boolean {
  return res.headers.get("x-ratelimit-remaining") === "0" || res.headers.has("retry-after") || /rate limit/i.test(text);
}

async function rateLimited(res: Response): Promise<boolean> {
  return isRateLimit(res, (await res.text()).slice(0, 500));
}

/** Pages of a hundred review threads read from one pull request. */
const MAX_THREAD_PAGES = 5;

const MARK_READY_MUTATION = `mutation($id: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $id }) {
    pullRequest { isDraft }
  }
}`;

const CONVERT_TO_DRAFT_MUTATION = `mutation($id: ID!) {
  convertPullRequestToDraft(input: { pullRequestId: $id }) {
    pullRequest { isDraft }
  }
}`;

const REVIEW_THREADS_QUERY = `query($owner: String!, $name: String!, $pr: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $pr) {
      reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          path
          line
          originalLine
          comments(first: 100) { nodes { databaseId body createdAt author { login __typename } } }
        }
      }
    }
  }
}`;

const RESOLVE_THREAD_MUTATION = `mutation($id: ID!) {
  resolveReviewThread(input: { threadId: $id }) {
    thread { isResolved }
  }
}`;

/** Hidden in a conversation comment Gustwork posts: the review summary or comment it answers (`reviewThreads`). */
const replyMarker = (thread: string) => `<!-- gustwork:reply ${thread} -->`;
const REPLY_MARKER = /<!-- gustwork:reply ((?:summary|comment):\d+) -->/;
/** An answer without what `replyToReviewThread` wrapped it in. */
const stripReply = (body: string) => body.replace(REPLY_MARKER, "").replace(/^> In reply to \S+\n\n/, "").trim();

interface CheckRun {
  id?: number;
  name: string;
  status: string;
  conclusion: string | null;
  app?: { slug?: string } | null;
  check_suite?: { id?: number } | null;
  output?: { summary?: string | null; text?: string | null; annotations_count?: number };
}

/** One run of a GitHub Actions workflow. Its jobs are the check runs in its check suite. */
interface WorkflowRun {
  name?: string | null;
  path?: string;
  event: string;
  status: string | null;
  conclusion: string | null;
  run_number: number;
  workflow_id: number;
  check_suite_id?: number;
  head_sha: string;
}

/** What `ciStatus` needs of a page of workflow runs: GitHub sends some 15 KB about each. */
function pickWorkflowRuns(body: unknown): WorkflowRun[] | undefined {
  const runs = (body as { workflow_runs?: WorkflowRun[] } | null)?.workflow_runs;
  if (!Array.isArray(runs)) return undefined;
  return runs.map((r) => ({ name: r.name, path: r.path, event: r.event, status: r.status, conclusion: r.conclusion, run_number: r.run_number, workflow_id: r.workflow_id, check_suite_id: r.check_suite_id, head_sha: r.head_sha }));
}

/** Unfinished, and not because a person has to approve it first. */
const isGoing = (r: { status: string | null }) => r.status !== "completed" && r.status !== "waiting";

/** GitHub lets a skipped or neutral check run pass, though it tested nothing. */
function stateOf(r: CheckRun): Pick<JudgedCheck, "state" | "skipped" | "cancelled"> {
  if (r.status !== "completed") return { state: "pending" };
  if (r.conclusion === "skipped" || r.conclusion === "neutral") return { state: "passed", skipped: true };
  if (r.conclusion === "cancelled") return { state: "failed", cancelled: true };
  return { state: r.conclusion === "success" ? "passed" : "failed" };
}

/**
 * The check runs that still stand. A workflow that a label or a new title starts again on the same
 * commit leaves the jobs of each run behind, and with `cancel-in-progress` those of the older run
 * as cancelled (gustwork#384). So:
 *
 * - a job cancelled with its run is left out when the same workflow has a run that wasn't cancelled;
 * - of a workflow that one event started more than once, each job counts once: as it is in the
 *   newest run that didn't skip it, because a label often starts only some of the jobs.
 *
 * Check runs of other apps aren't in a workflow run, and all stay.
 */
function standing(checks: CheckRun[], workflows: WorkflowRun[], workflowOf: (c: CheckRun) => WorkflowRun | undefined): CheckRun[] {
  const wentOn = new Set(workflows.filter((w) => w.conclusion !== "cancelled").map((w) => w.workflow_id));
  const left = checks.filter((c) => {
    const w = workflowOf(c);
    return !(w && c.conclusion === "cancelled" && w.conclusion === "cancelled" && wentOn.has(w.workflow_id));
  });
  const key = (c: CheckRun, w: WorkflowRun) => `${w.workflow_id} ${w.event} ${c.name}`;
  const newest = new Map<string, { w: WorkflowRun; skipped: boolean }>();
  for (const c of left) {
    const w = workflowOf(c);
    if (!w) continue;
    const skipped = c.conclusion === "skipped";
    const best = newest.get(key(c, w));
    if (!best || (best.skipped === skipped ? w.run_number > best.w.run_number : best.skipped)) newest.set(key(c, w), { w, skipped });
  }
  return left.filter((c) => {
    const w = workflowOf(c);
    return !w || newest.get(key(c, w))!.w === w;
  });
}

/** Failed check runs whose annotations and job log are read, as on GitLab; the rest get their name and output. */
const MAX_LOGGED_RUNS = 5;

/** A GitHub Actions job log without the byte order mark, each line's timestamp and terminal colours. */
export function cleanLog(log: string): string {
  return log
    .replace(/^\uFEFF/, "")
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/gm, "");
}

/**
 * The last 2,500 characters of a job log, ending at its last `##[error]` line when it has one: what
 * follows that is post-job cleanup (caches, checkout), which would otherwise push the error out.
 */
export function logTail(log: string): string {
  const clean = cleanLog(log);
  const error = clean.lastIndexOf("##[error]");
  const end = error === -1 ? -1 : clean.indexOf("\n", error);
  return (end === -1 ? clean : clean.slice(0, end)).trim().slice(-2500);
}

/** Pages of check runs or statuses read per CI poll: 2,000 of each, far past any real commit. */
const MAX_CI_PAGES = 20;

/**
 * The `head` of a new pull request. From a fork it is `owner:branch`; when the fork has the same
 * owner as the repository (an organization's own fork) GitHub also needs `head_repo` to tell them apart.
 */
function forkHead(repo: string, head: string, headRepo?: string): { head: string; head_repo?: string } {
  if (!headRepo || headRepo.toLowerCase() === repo.toLowerCase()) return { head };
  const owner = headRepo.split("/")[0]!;
  return { head: `${owner}:${head}`, ...(owner.toLowerCase() === repo.split("/")[0]!.toLowerCase() ? { head_repo: headRepo } : {}) };
}

/** A failed GitHub response, with its HTTP status (postReview retries a refused REQUEST_CHANGES on 422). */
export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Enough for every open PR of a large install's recent stacks (two paths per PR). */
const MAX_CACHED_RESPONSES = 2000;

/**
 * GitHub's own rule: each reviewer's latest approval or change request counts
 * (comments don't change it, a dismissal clears it), and any change request wins.
 */
export function decisiveReview(reviews: { user: { login: string } | null; state: string }[]): PullRequestStatus["review"] {
  const latest = new Map<string, string>();
  for (const r of reviews) {
    const who = r.user?.login;
    if (!who) continue;
    if (r.state === "APPROVED" || r.state === "CHANGES_REQUESTED") latest.set(who, r.state);
    else if (r.state === "DISMISSED") latest.delete(who);
  }
  const by = (state: string) => [...latest].filter(([, s]) => s === state).map(([who]) => who);
  const blocking = by("CHANGES_REQUESTED");
  if (blocking.length) return { state: "changes_requested", by: blocking };
  const approvals = by("APPROVED");
  return approvals.length ? { state: "approved", by: approvals } : { state: "none", by: [] };
}
