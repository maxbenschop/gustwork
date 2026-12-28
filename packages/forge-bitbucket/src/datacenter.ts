import {
  cutText,
  judgeCi,
  PullRequestExists,
  RepoUnreachable,
  reviewerNames,
  type ReviewersRequested,
  READ_FILES_LIMITS,
  type CiStatus,
  type CodeHost,
  type CodeRepo,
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
  type SourceFile,
} from "@gustwork/core";
import { encodePath, tarGzFiles, type Conclusion } from "./archive";
import { BitbucketDataCenterClient, BitbucketError, type BitbucketDataCenterOptions } from "./client";
import { gitPrefixes, parseUnifiedDiff, placeComments } from "./diff";

interface DcUser {
  name: string;
  slug?: string;
  displayName?: string;
  /** "NORMAL" for people, "SERVICE" for the accounts behind project and repository access tokens. */
  type?: string;
}

interface DcRef {
  id: string;
  displayId: string;
  latestCommit: string;
  repository?: { slug: string; project: { key: string } };
}

interface DcPullRequest {
  id: number;
  version: number;
  title: string;
  description?: string;
  state: "OPEN" | "MERGED" | "DECLINED" | string;
  draft?: boolean;
  fromRef: DcRef;
  toRef: DcRef;
  author?: { user: DcUser };
  reviewers?: { user: DcUser; status: "APPROVED" | "NEEDS_WORK" | "UNAPPROVED" | string; lastReviewedCommit?: string | null }[];
  closedDate?: number | null;
  updatedDate?: number;
  links?: { self?: { href: string }[] };
  /** `mergeCommit` once merged with a merge commit. */
  properties?: { mergeCommit?: { id: string } };
}

/** Where a comment on the diff sits. `line` counts in the new file unless `fileType` is "FROM" (a removed line, or a context line anchored on the old side). */
interface DcAnchor {
  path?: string | null;
  line?: number | null;
  lineType?: "ADDED" | "REMOVED" | "CONTEXT" | string | null;
  fileType?: "FROM" | "TO" | string | null;
}

interface DcComment {
  id: number;
  version: number;
  text: string;
  author?: DcUser;
  createdDate?: number;
  /** "RESOLVED" on a comment somebody resolved; "PENDING" on a draft. */
  state?: string;
  /** On a thread's first comment (Data Center 8.9 and later). */
  threadResolved?: boolean;
  anchor?: DcAnchor | null;
  /** The replies, each with its own replies. */
  comments?: DcComment[];
}

interface DcActivity {
  action: string;
  createdDate: number;
  user: DcUser;
  comment?: DcComment;
  /** The anchor of `comment`, on servers that don't put it on the comment itself. */
  commentAnchor?: DcAnchor | null;
}

interface DcBuildStatus {
  state: "SUCCESSFUL" | "FAILED" | "INPROGRESS" | "UNKNOWN" | string;
  key: string;
  /** The build plan the key belongs to, where the CI server sends one; required builds are set by it. */
  parent?: string | null;
  name?: string | null;
  description?: string | null;
  url?: string | null;
  dateAdded?: number;
}

/** A required builds condition (Data Center 7.14 and later): builds that must pass before a merge into the branches `refMatcher` covers. */
interface DcRequiredBuild {
  buildParentKeys?: string[];
  refMatcher?: DcRefMatcher | null;
  /** Source branches the condition doesn't apply to. */
  exemptRefMatcher?: DcRefMatcher | null;
}
interface DcRefMatcher {
  id?: string;
  type?: { id?: "ANY_REF" | "BRANCH" | "PATTERN" | "MODEL_BRANCH" | "MODEL_CATEGORY" | string };
}

/**
 * Whether a ref matcher covers `branch`. Yes, no, or undefined for the matchers that go by the
 * repository's branching model ("any release branch"), which isn't read here.
 */
function refMatches(m: DcRefMatcher, branch: string): boolean | undefined {
  const id = m.id ?? "";
  switch (m.type?.id) {
    case "ANY_REF":
      return true;
    case "BRANCH":
      return id === `refs/heads/${branch}` || id === branch;
    case "PATTERN": {
      // Bitbucket's branch patterns: `*` within a path segment, `**` across them, `?` one character.
      const source = id.replace(/^refs\/heads\//, "").replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\/?/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\u0000/g, ".*");
      // A pattern without a slash is matched against the branch's last segment too.
      return new RegExp(`^${source}$`).test(branch) || (!id.includes("/") && new RegExp(`^${source}$`).test(branch.split("/").pop()!));
    }
    default:
      return undefined;
  }
}

const isPerson = (u: DcUser | undefined) => Boolean(u) && u!.type !== "SERVICE";
/** A review thread's id: the id of its first comment. */
const THREAD_ID = /^[1-9]\d{0,15}$/;

/**
 * Bitbucket Data Center (self-managed; REST API 1.0) with one HTTP access token
 * (docs/code-hosts.md). A repository is "PROJECT/repo" or "~user/repo"; a "pull request"
 * is a pull request, numbered by its id within the repository. The token stays in the worker:
 * sandboxes reach git through the worker's git gateway (see @gustwork/egress).
 *
 * Data Center keeps no CI logs of its own: a failed build reports its name, description and
 * link. It has no issues either; work starts from Jira (docs/issue-trackers.md).
 */
/** The repository's default branch, or null when it has none yet (an empty repository). */
async function defaultBranchOf(bb: BitbucketDataCenterClient, repo: string): Promise<{ displayId: string; latestCommit?: string } | null> {
  // `/default-branch` since Data Center 7.5; `/branches/default` before.
  for (const path of ["/default-branch", "/branches/default"]) {
    const res = await bb.request("GET", `${bb.repoPath(repo)}${path}`);
    if (res.ok) return (await res.json()) as { displayId: string; latestCommit?: string };
    if (res.status !== 404) throw await bb.failure(repo, res, `Bitbucket GET ${path}`);
    const text = await res.text();
    if (/NoSuchRepositoryException|NoSuchProjectException/.test(text)) throw await bb.failure(repo, new Response(text, { status: 404 }), `Bitbucket GET ${repo}`);
  }
  return null;
}

export class BitbucketDataCenterForge implements Forge, IssueTracker, ForgeInsights {
  readonly kind = "bitbucket-dc";
  private bb: BitbucketDataCenterClient;
  private sleep: (ms: number) => Promise<void>;

  constructor(opts: BitbucketDataCenterOptions | BitbucketDataCenterClient, extra: { sleep?: (ms: number) => Promise<void> } = {}) {
    this.bb = opts instanceof BitbucketDataCenterClient ? opts : new BitbucketDataCenterClient(opts);
    this.sleep = extra.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private pr(repo: string, id: number) {
    return `${this.bb.repoPath(repo)}/pull-requests/${id}`;
  }

  private async get(repo: string, id: number): Promise<DcPullRequest> {
    return (await this.bb.json(repo, "GET", this.pr(repo, id))) as DcPullRequest;
  }

  private repository(repo: string) {
    const [owner = "", slug = ""] = repo.split("/");
    return { slug, project: { key: owner } };
  }

  private url(p: DcPullRequest): string {
    return p.links?.self?.[0]?.href ?? "";
  }

  async gitRemote(repo: string): Promise<GitRemote> {
    return { url: this.bb.cloneUrl(repo), headers: { authorization: this.bb.gitAuthorization() } };
  }

  async openPullRequest(input: { repo: string; head: string; base: string; title: string; body: string; draft?: boolean; labels?: string[]; reviewers?: string[] }) {
    const problems: string[] = [];
    const repository = this.repository(input.repo);
    const body: Record<string, unknown> = {
      title: cutText(input.title, 255) || "Gustwork change",
      description: input.body,
      fromRef: { id: `refs/heads/${input.head}`, repository },
      toRef: { id: `refs/heads/${input.base}`, repository },
      draft: input.draft ?? true,
    };
    for (let attempt = 1; ; attempt++) {
      try {
        const pr = (await this.bb.json(input.repo, "POST", `${this.bb.repoPath(input.repo)}/pull-requests`, body)) as DcPullRequest;
        // The pull request is open: a reviewer Bitbucket refuses must not make the run open it again.
        // Bitbucket has no labels on pull requests (docs/code-hosts.md).
        if (input.labels?.length) problems.push(`Bitbucket has no labels on pull requests, so ${input.labels.join(", ")} ${input.labels.length === 1 ? "was" : "were"} left out`);
        let requested: string[] | undefined;
        if (input.reviewers?.length) {
          const asked = await this.requestReviewers({ repo: input.repo, pr: pr.id, reviewers: input.reviewers }).catch((err: unknown) => ({ requested: [] as string[], problems: [`Bitbucket didn't take the review requests: ${(err instanceof Error ? err.message : String(err)).slice(0, 300)}`] }));
          problems.push(...asked.problems);
          requested = asked.requested;
        }
        return { number: pr.id, url: this.url(pr), ...(problems.length ? { problems } : {}), ...(requested ? { requested } : {}) };
      } catch (err) {
        // 409 DuplicatePullRequestException: "Only one pull request may be open for a given source and target branch".
        if (err instanceof BitbucketError && err.status === 409 && /DuplicatePullRequest|only one pull request may be open/i.test(err.message)) throw new PullRequestExists(input.repo, input.head, err.message);
        if (!(err instanceof BitbucketError) || attempt >= 4) throw err;
        // Draft pull requests arrived in Data Center 8.18; an older server refuses the field.
        if (err.status === 400 && "draft" in body && /draft/i.test(err.message)) {
          delete body.draft;
          continue;
        }
        if (err.status !== 404 && !/NoSuchRef|does not exist|not found/i.test(err.message)) throw err;
        await this.sleep(1000 * attempt);
      }
    }
  }

  /**
   * A reviewer is a user, by username: Data Center has no group reviewers on a pull request. Each
   * is added as a participant, which leaves the other reviewers and their verdicts alone.
   */
  async requestReviewers({ repo, pr, reviewers }: { repo: string; pr: number; reviewers: string[] }): Promise<ReviewersRequested> {
    const names = reviewerNames(reviewers);
    if (!names.length) return { requested: [], problems: [] };
    const has = new Set(((await this.get(repo, pr)).reviewers ?? []).map((r) => r.user.name.toLowerCase()));
    const requested: string[] = [];
    const problems: string[] = [];
    for (const name of names) {
      if (!has.has(name.toLowerCase())) {
        try {
          await this.bb.json(repo, "POST", `${this.pr(repo, pr)}/participants`, { user: { name }, role: "REVIEWER" });
        } catch (err) {
          // An unknown user, the author, or someone without access to the repository.
          if (!(err instanceof BitbucketError) || ![400, 404, 409].includes(err.status)) throw err;
          problems.push(`Bitbucket didn't request a review from ${name}: ${err.message.slice(0, 200)}`);
          continue;
        }
        has.add(name.toLowerCase());
      }
      requested.push(name);
    }
    return { requested, problems };
  }

  /** The newest status of each build key on the commit. */
  private async builds(repo: string, sha: string): Promise<DcBuildStatus[]> {
    const all = await this.bb.all<DcBuildStatus>(repo, `${this.bb.web}/rest/build-status/latest/commits/${encodeURIComponent(sha)}`, 5);
    const latest = new Map<string, DcBuildStatus>();
    for (const s of all) {
      const seen = latest.get(s.key);
      if (!seen || (s.dateAdded ?? 0) > (seen.dateAdded ?? 0)) latest.set(s.key, s);
    }
    return [...latest.values()];
  }

  /**
   * Pending while any build runs or none has reported. With `base`, each build is marked with
   * whether that branch's required builds name it, and a required build that hasn't reported yet
   * is waited for (gustwork#210).
   */
  async ciStatus({ repo, ref, branch, base, ignore, expectMissing }: { repo: string; ref: string; branch?: string; base?: string; ignore?: readonly string[]; expectMissing?: boolean }): Promise<CiStatus> {
    const [statuses, required] = await Promise.all([this.builds(repo, ref), base === undefined ? undefined : this.requiredBuilds(repo, base, branch)]);
    const keys = (s: DcBuildStatus) => [s.key, s.parent].filter((k): k is string => !!k);
    const checks: { name: string; state: "pending" | "passed" | "failed"; required?: boolean; expected?: boolean; status?: DcBuildStatus }[] = statuses.map((s) => ({
      name: s.name || s.key,
      state: s.state === "INPROGRESS" ? ("pending" as const) : s.state === "SUCCESSFUL" ? ("passed" as const) : ("failed" as const),
      ...(required ? { required: keys(s).some((k) => required.includes(k)) } : {}),
      status: s,
    }));
    for (const key of expectMissing === false ? [] : (required ?? [])) if (!statuses.some((s) => keys(s).includes(key))) checks.push({ name: key, state: "pending", required: true, expected: true });
    // Data Center stores no build output: the description and the link are all there is.
    return judgeCi(checks, { ignore }, ({ name, status: s }) => `- ${name}: ${s!.state.toLowerCase()}\n${(s!.description ?? "").slice(0, 2500)}${s!.url ? `\n${s!.url}` : ""}`);
  }

  /**
   * The keys of the builds that must pass before a merge into `base` (the repository's "required
   * builds" merge check), unless the conditions exempt the source `branch`. Undefined when there
   * are none, on a Data Center before 7.14, or when they can't be read: every build then counts.
   */
  private async requiredBuilds(repo: string, base: string, branch?: string): Promise<string[] | undefined> {
    let conditions: DcRequiredBuild[];
    try {
      conditions = await this.bb.all<DcRequiredBuild>(repo, `${this.bb.web}/rest/required-builds/latest${this.bb.repoPath(repo)}/conditions`, 2, 100);
    } catch (err) {
      // No such API (before 7.14) or not allowed to read it. Anything else fails the poll, which is tried again.
      if (err instanceof RepoUnreachable || (err instanceof BitbucketError && [401, 403, 404].includes(err.status))) return undefined;
      throw err;
    }
    const keys = new Set<string>();
    for (const c of conditions) {
      if (!c.refMatcher || refMatches(c.refMatcher, base) !== true) continue;
      // An exemption that can't be worked out might cover this branch: don't call its builds required.
      if (c.exemptRefMatcher && (branch === undefined || refMatches(c.exemptRefMatcher, branch) !== false)) continue;
      for (const k of c.buildParentKeys ?? []) if (k) keys.add(k);
    }
    return keys.size ? [...keys] : undefined;
  }

  /**
   * Line comments, then the summary, each checked against the diff before any is posted; if
   * posting fails halfway, the comments already posted are deleted again. A comment lands on
   * the last line of its range. "Request changes" marks the token's account as a reviewer who
   * says the pull request needs work, which Data Center refuses on the account's own pull request.
   */
  async postReview(input: { repo: string; pr: number; body: string; event?: ReviewEvent; commitId?: string; comments?: ReviewLineComment[] }) {
    const { repo, pr, body, event = "COMMENT", comments = [] } = input;
    const placed = comments.length ? placeComments(parseUnifiedDiff(await this.diff(repo, pr)), comments) : [];
    const posted: { id: number; version: number }[] = [];
    try {
      for (const c of placed) {
        const anchor = { path: c.path, ...(c.oldPath && c.oldPath !== c.path ? { srcPath: c.oldPath } : {}), line: c.line, lineType: c.kind === "added" ? "ADDED" : "CONTEXT", fileType: "TO", diffType: "EFFECTIVE" };
        const made = (await this.bb.json(repo, "POST", `${this.pr(repo, pr)}/comments`, { text: c.body, anchor })) as { id: number; version: number };
        posted.push(made);
      }
      if (body) await this.bb.json(repo, "POST", `${this.pr(repo, pr)}/comments`, { text: body });
    } catch (err) {
      for (const c of posted) await this.bb.request("DELETE", `${this.pr(repo, pr)}/comments/${c.id}?version=${c.version}`).catch(() => {});
      throw err;
    }
    if (event === "REQUEST_CHANGES") {
      const me = await this.bb.user().catch(() => null);
      if (me) await this.bb.json(repo, "PUT", `${this.pr(repo, pr)}/participants/${encodeURIComponent(me.slug)}`, { user: { name: me.name }, status: "NEEDS_WORK" }).catch(() => {});
    }
  }

  /** Bitbucket Data Center has no issues: work there starts from Jira. */
  async comment(issue: IssueRef): Promise<void> {
    throw new Error(`Bitbucket Data Center has no issues to comment on (${issue.tracker})`);
  }

  private activities(repo: string, pr: number) {
    return this.bb.all<DcActivity>(repo, `${this.pr(repo, pr)}/activities`, 10);
  }

  /** Bodies of the comments Gustwork itself posted; anyone else's could hide findings behind a marker. */
  async reviewHistory({ repo, pr }: { repo: string; pr: number }): Promise<string[]> {
    const me = await this.bb.user();
    const activities = await this.activities(repo, pr);
    return activities
      .filter((a) => a.action === "COMMENTED" && a.comment && (a.comment.author ?? a.user).name === me.name)
      .map((a) => a.comment!.text)
      .reverse();
  }

  /**
   * One thread for every comment a person started, from the activity log: a `COMMENTED` activity
   * carries a thread's first comment with its replies nested in it. Gustwork's own comments are
   * told apart as in `reviewHistory`. A line is given only for a comment on the new side of the diff.
   */
  async reviewThreads({ repo, pr, own: ownOnly = false }: { repo: string; pr: number; own?: boolean }): Promise<ReviewThread[]> {
    const me = await this.bb.user().catch(() => null);
    const own = (u: DcUser | undefined) => (me ? u?.name === me.name : Boolean(u) && !isPerson(u));
    const activities = await this.activities(repo, pr);
    const oldestFirst = (a: { at: number; id: number }, b: { at: number; id: number }) => a.at - b.at || a.id - b.id;
    const flatten = (c: DcComment, depth = 0): DcComment[] => (depth > 50 ? [] : (c.comments ?? []).flatMap((r) => [r, ...flatten(r, depth + 1)]));
    // A server that also logs a reply as an activity of its own must not turn it into a thread.
    const nested = new Set(activities.flatMap((a) => (a.action === "COMMENTED" && a.comment ? flatten(a.comment).map((r) => r.id) : [])));
    const found = new Map<number, { at: number; id: number; thread: ReviewThread }>();
    for (const a of activities) {
      const c = a.comment;
      if (a.action !== "COMMENTED" || !c || nested.has(c.id) || found.has(c.id) || c.state === "PENDING") continue;
      const author = c.author ?? a.user;
      const anchor = c.anchor ?? a.commentAnchor;
      const path = anchor?.path || null;
      // With `ownOnly`, Gustwork's own findings instead: its comments on a line, never a person's thread.
      if (ownOnly ? !author || !own(author) || !path : !isPerson(author) || own(author)) continue;
      const onNewSide = anchor?.lineType !== "REMOVED" && anchor?.fileType !== "FROM";
      const line = anchor?.line;
      found.set(c.id, {
        at: c.createdDate ?? a.createdDate ?? 0,
        id: c.id,
        thread: {
          id: String(c.id),
          path,
          line: path && onNewSide && typeof line === "number" && Number.isInteger(line) && line > 0 ? line : null,
          author: author.name,
          body: c.text,
          resolved: c.threadResolved === true || c.state === "RESOLVED",
          replies: flatten(c)
            .filter((r) => r.state !== "PENDING")
            .map((r) => ({ at: r.createdDate ?? 0, id: r.id, reply: { author: r.author?.name ?? "", body: r.text, own: own(r.author) } }))
            .sort(oldestFirst)
            .map((r) => r.reply),
        },
      });
    }
    return [...found.values()].sort(oldestFirst).map((f) => f.thread);
  }

  /** A reply is a comment whose `parent` is the thread's first comment. Resolving stays with the thread's author. */
  async replyToReviewThread({ repo, pr, thread, body }: { repo: string; pr: number; thread: string; body: string }): Promise<void> {
    const id = THREAD_ID.test(thread) ? Number(thread) : NaN;
    if (!Number.isSafeInteger(id)) throw new Error(`not a Bitbucket review thread: ${thread}`);
    await this.bb.json(repo, "POST", `${this.pr(repo, pr)}/comments`, { text: body, parent: { id } });
  }

  /**
   * The pull request with its reviewers. Data Center records the commit each reviewer last
   * reviewed, which is the commit an approval was given on. The diff gives its size, and the
   * activity log when a person first reviewed.
   */
  async pullRequestStatus({ repo, pr }: { repo: string; pr: number }): Promise<PullRequestStatus> {
    const p = await this.get(repo, pr);
    const me = await this.bb.user().catch(() => null);
    const people = (p.reviewers ?? []).filter((r) => isPerson(r.user) && r.user.name !== me?.name);
    const blocking = people.filter((r) => r.status === "NEEDS_WORK");
    const approvals = people.filter((r) => r.status === "APPROVED");
    const review: PullRequestStatus["review"] = blocking.length
      ? { state: "changes_requested", by: blocking.map((r) => r.user.name) }
      : approvals.length
        ? { state: "approved", by: approvals.map((r) => r.user.name) }
        : { state: "none", by: [] };
    const diff = parseUnifiedDiff(await this.diff(repo, pr).catch(() => ""));
    const author = p.author?.user.name;
    const reviewed = (await this.activities(repo, pr).catch(() => [] as DcActivity[]))
      .filter((a) => (a.action === "APPROVED" || a.action === "REVIEWED" || a.action === "COMMENTED") && isPerson(a.user) && a.user.name !== author && a.user.name !== me?.name)
      .map((a) => a.createdDate);
    const approvedSha = approvals.length ? (approvals.find((r) => r.lastReviewedCommit === p.fromRef.latestCommit)?.lastReviewedCommit ?? approvals[0]!.lastReviewedCommit ?? p.fromRef.latestCommit) : null;
    const closed = p.state === "OPEN" ? null : new Date(p.closedDate ?? p.updatedDate ?? Date.now());
    // Data Center's own "can this merge" check. Vetoes (missing approvals, failed builds) are not conflicts.
    const merge = p.state === "OPEN" ? ((await this.bb.json(repo, "GET", `${this.pr(repo, pr)}/merge`).catch(() => null)) as { conflicted?: boolean } | null) : null;
    return {
      state: p.state === "MERGED" ? "merged" : p.state === "OPEN" ? "open" : "closed",
      mergeable: typeof merge?.conflicted !== "boolean" ? "unknown" : merge.conflicted ? "conflicting" : "clean",
      review,
      additions: diff.reduce((n, f) => n + f.additions, 0),
      deletions: diff.reduce((n, f) => n + f.deletions, 0),
      base: p.toRef.displayId,
      headSha: p.fromRef.latestCommit,
      approvedSha,
      firstReviewedAt: reviewed.length ? new Date(Math.min(...reviewed)) : null,
      mergedAt: p.state === "MERGED" ? closed : null,
      // A fast-forward has no merge commit: the head commit is what landed.
      mergeSha: p.state === "MERGED" ? (p.properties?.mergeCommit?.id ?? p.fromRef.latestCommit).toLowerCase() : null,
      closedAt: closed,
      // Draft pull requests arrived in Data Center 8.18; before that every pull request is ready.
      draft: p.draft ?? false,
    };
  }

  async findPullRequest({ repo, head }: { repo: string; head: string }) {
    const at = `refs/heads/${head}`;
    const prs = await this.bb.all<DcPullRequest>(repo, `${this.bb.repoPath(repo)}/pull-requests?direction=OUTGOING&state=OPEN&at=${encodeURIComponent(at)}`, 2, 50);
    const { slug, project } = this.repository(repo);
    const pr = prs.find((p) => p.fromRef.id === at && (!p.fromRef.repository || (p.fromRef.repository.slug.toLowerCase() === slug.toLowerCase() && p.fromRef.repository.project.key.toLowerCase() === project.key.toLowerCase())));
    return pr ? { number: pr.id, url: this.url(pr), base: pr.toRef.displayId } : undefined;
  }

  /** A pull request's diff, with git's `a/` and `b/` where Data Center prints `src://` and `dst://`. */
  private async diff(repo: string, pr: number): Promise<string> {
    return gitPrefixes(await this.bb.text(repo, `${this.pr(repo, pr)}.diff`));
  }

  async updatePullRequestBase({ repo, pr, base }: { repo: string; pr: number; base: string }) {
    const p = await this.get(repo, pr);
    // An update replaces the description and reviewers with what it sends: send them back unchanged.
    const reviewers = (p.reviewers ?? []).map((r) => ({ user: { name: r.user.name } }));
    await this.bb.json(repo, "PUT", this.pr(repo, pr), { version: p.version, title: p.title, description: p.description ?? "", reviewers, toRef: { id: `refs/heads/${base}`, repository: this.repository(repo) } });
  }

  /**
   * Draft pull requests arrived in Data Center 8.18. An older server never says `draft`: every pull
   * request there is ready already, so there is nothing to mark ready and no way to make a draft.
   */
  async setDraft({ repo, pr, draft }: { repo: string; pr: number; draft: boolean }) {
    const p = await this.get(repo, pr);
    if ((p.draft ?? false) === draft) return;
    if (p.draft === undefined) throw new BitbucketError(400, `This Bitbucket Data Center has no draft pull requests (they arrived in 8.18), so pull request ${pr} of ${repo} can't be made a draft.`);
    // An update replaces the description and reviewers with what it sends: send them back unchanged.
    const reviewers = (p.reviewers ?? []).map((r) => ({ user: { name: r.user.name } }));
    await this.bb.json(repo, "PUT", this.pr(repo, pr), { version: p.version, title: p.title, description: p.description ?? "", reviewers, draft });
  }

  async closePullRequest({ repo, pr }: { repo: string; pr: number }) {
    const p = await this.get(repo, pr);
    await this.bb.json(repo, "POST", `${this.pr(repo, pr)}/decline?version=${p.version}`, { version: p.version });
  }

  async deleteBranch({ repo, branch }: { repo: string; branch: string }) {
    // Looked up first, so a branch that is already gone is an answer rather than an error.
    const there = await this.branchHead({ repo, branch }).then(
      () => true,
      (err: unknown) => {
        if (err instanceof BitbucketError && (err.status === 404 || /NoSuchRef|NoSuchBranch|does not exist|not found/i.test(err.message))) return false;
        throw err;
      },
    );
    if (!there) return false;
    // Branches are deleted through the branch utilities API, beside the core one.
    await this.bb.json(repo, "DELETE", `${this.bb.web}/rest/branch-utils/latest${this.bb.repoPath(repo)}/branches`, { name: `refs/heads/${branch}` });
    return true;
  }

  async branchHead({ repo, branch }: { repo: string; branch: string }) {
    const commits = (await this.bb.json(repo, "GET", `${this.bb.repoPath(repo)}/commits?until=${encodeURIComponent(`refs/heads/${branch}`)}&limit=1`)) as { values?: { id: string }[] };
    const sha = commits.values?.[0]?.id;
    if (!sha) throw new BitbucketError(404, `${repo} has no branch ${branch}`);
    return sha;
  }

  async branches({ repo, query = "", limit = 30 }: { repo: string; query?: string; limit?: number }): Promise<string[]> {
    const q = query ? `?filterText=${encodeURIComponent(query)}` : "";
    const found = await this.bb.all<{ displayId: string }>(repo, `${this.bb.repoPath(repo)}/branches${q}`, 1, Math.min(limit, 100));
    return found.map((b) => b.displayId).slice(0, limit);
  }

  async defaultBranch({ repo }: { repo: string }): Promise<string> {
    const branch = await defaultBranchOf(this.bb, repo);
    if (!branch) throw new Error(`${repo} has no default branch`);
    return branch.displayId;
  }

  async readFiles({ repo, ref, dir, match }: { repo: string; ref: string; dir: string; match: (name: string) => boolean }): Promise<RepoFile[]> {
    const path = `${this.bb.repoPath(repo)}/browse/${encodePath(dir.replace(/^\/+|\/+$/g, ""))}?at=${encodeURIComponent(ref)}&limit=1000`;
    const res = await this.bb.request("GET", path);
    if (!res.ok) {
      const err = await this.bb.failure(repo, res, `Bitbucket GET ${path.split("?")[0]}`);
      // A missing directory or branch inside a repository we can see: nothing to read.
      if (err instanceof BitbucketError && err.status === 404) return [];
      throw err;
    }
    const listing = (await res.json()) as { children?: { values?: { type: string; path: { name: string } }[] } };
    const prefix = dir.replace(/^\/+|\/+$/g, "");
    const files = (listing.children?.values ?? [])
      .filter((e) => e.type === "FILE" && match(e.path.name))
      .map((e) => ({ name: e.path.name, path: prefix ? `${prefix}/${e.path.name}` : e.path.name }))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (files.length > READ_FILES_LIMITS.files) throw new Error(`${dir} has ${files.length} matching files; the limit is ${READ_FILES_LIMITS.files}`);
    return Promise.all(files.map(async (e) => ({ path: e.path, content: await this.file(repo, ref, e.path, READ_FILES_LIMITS.bytes) })));
  }

  /** Every file path at `ref`, a thousand a page. Stops at 200,000. */
  async listFiles({ repo, ref }: { repo: string; ref: string }): Promise<string[]> {
    return this.bb.all<string>(repo, `${this.bb.repoPath(repo)}/files?at=${encodeURIComponent(ref)}`, 200, 1000);
  }

  readFile({ repo, ref, path }: { repo: string; ref: string; path: string }): Promise<string> {
    return this.file(repo, ref, path);
  }

  private async file(repo: string, ref: string, path: string, maxBytes?: number): Promise<string> {
    const url = `${this.bb.repoPath(repo)}/raw/${encodePath(path)}?at=${encodeURIComponent(ref)}`;
    const res = await this.bb.request("GET", url, undefined, { accept: "*/*" });
    if (!res.ok) throw await this.bb.failure(repo, res, `Bitbucket GET ${path}`);
    const size = Number(res.headers.get("content-length") ?? 0);
    if (maxBytes !== undefined && size > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`${path} is ${size} bytes; the limit is ${maxBytes}`);
    }
    const text = await res.text();
    if (maxBytes !== undefined && Buffer.byteLength(text) > maxBytes) throw new Error(`${path} is ${Buffer.byteLength(text)} bytes; the limit is ${maxBytes}`);
    return text;
  }

  async checkHistory({ repo, branch, limit }: { repo: string; branch: string; limit: number }): Promise<CommitChecks[]> {
    const commits = (await this.bb.json(repo, "GET", `${this.bb.repoPath(repo)}/commits?until=${encodeURIComponent(`refs/heads/${branch}`)}&limit=${Math.min(limit, 100)}`)) as { values?: { id: string }[] };
    const out: CommitChecks[] = [];
    for (const c of (commits.values ?? []).slice(0, limit)) {
      const statuses = await this.bb.all<DcBuildStatus>(repo, `${this.bb.web}/rest/build-status/latest/commits/${c.id}`, 3);
      out.push({
        sha: c.id,
        checks: statuses.map((s) => ({ name: s.name || s.key, conclusion: dcConclusion(s.state), startedAt: s.dateAdded ? new Date(s.dateAdded).toISOString() : null, completedAt: s.state === "INPROGRESS" || !s.dateAdded ? null : new Date(s.dateAdded).toISOString() })),
      });
    }
    return out;
  }

  async pullRequest({ repo, number }: { repo: string; number: number }): Promise<PullRequestSnapshot> {
    const p = await this.get(repo, number);
    return { number: p.id, title: p.title, url: this.url(p), headSha: p.fromRef.latestCommit, merged: p.state === "MERGED", diff: await this.diff(repo, number) };
  }
}

function dcConclusion(state: string): Conclusion {
  if (state === "INPROGRESS") return null;
  if (state === "SUCCESSFUL") return "success";
  if (state === "UNKNOWN") return "cancelled";
  return "failure";
}

/** Where the code search indexer reads code on Bitbucket Data Center: archives through the REST API, with the access token. */
export class BitbucketDataCenterCodeHost implements CodeHost {
  readonly kind = "bitbucket-dc";
  readonly web: string;
  private bb: BitbucketDataCenterClient;

  constructor(opts: BitbucketDataCenterOptions | BitbucketDataCenterClient) {
    this.bb = opts instanceof BitbucketDataCenterClient ? opts : new BitbucketDataCenterClient(opts);
    this.web = this.bb.web;
  }

  private defaultBranch(repo: string) {
    return defaultBranchOf(this.bb, repo);
  }

  /** Every repository the token can read, with its default branch. Empty ones are left out. */
  async repos(): Promise<CodeRepo[]> {
    const repos = await this.bb.all<{ slug: string; project: { key: string; type?: string; owner?: { slug?: string } }; archived?: boolean }>("", "/repos?permission=REPO_READ", 100, 100);
    const out: CodeRepo[] = [];
    for (const r of repos) {
      const repo = `${r.project.key}/${r.slug}`;
      const branch = await this.defaultBranch(repo).catch(() => null);
      if (branch) out.push({ repo, defaultBranch: branch.displayId, ...(r.archived ? { archived: true } : {}) });
    }
    return out;
  }

  async head(repo: string): Promise<{ defaultBranch: string; commit: string }> {
    const branch = await this.defaultBranch(repo);
    if (!branch) throw new Error(`${repo} is empty`);
    const commit = branch.latestCommit ?? (await new BitbucketDataCenterForge(this.bb).branchHead({ repo, branch: branch.displayId }));
    if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new Error(`Bitbucket returned no commit for ${repo}@${branch.displayId}`);
    return { defaultBranch: branch.displayId, commit };
  }

  async *files(repo: string, commit: string): AsyncIterable<SourceFile> {
    // A prefix of our own, so the entries look the same whatever the server does with paths.
    const res = await this.bb.request("GET", `${this.bb.repoPath(repo)}/archive?at=${encodeURIComponent(commit)}&format=tar.gz&prefix=gustwork%2F`, undefined, { accept: "*/*" });
    if (!res.ok || !res.body) throw await this.bb.failure(repo, res, `Bitbucket GET the archive of ${repo}@${commit.slice(0, 12)}`);
    yield* tarGzFiles(res.body, true);
  }
}
