import {
  cutText,
  judgeCi,
  PullRequestExists,
  reviewerNames,
  type ReviewersRequested,
  MAX_CODE_FILE_BYTES,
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
import { BitbucketCloudClient, BitbucketError, type BitbucketCloudOptions, type BitbucketCloudUser } from "./client";
import { parseUnifiedDiff, placeComments } from "./diff";

interface CloudStatus {
  key: string;
  name?: string | null;
  state: "INPROGRESS" | "SUCCESSFUL" | "FAILED" | "STOPPED" | string;
  description?: string | null;
  url?: string | null;
  created_on?: string | null;
  updated_on?: string | null;
}

interface CloudPullRequest {
  id: number;
  title: string;
  description?: string | null;
  state: "OPEN" | "MERGED" | "DECLINED" | "SUPERSEDED" | string;
  draft?: boolean;
  links?: { html?: { href?: string } };
  author?: BitbucketCloudUser | null;
  source: { branch: { name: string }; commit?: { hash: string } | null; repository?: { full_name?: string } | null };
  destination: { branch: { name: string }; commit?: { hash: string } | null };
  merge_commit?: { hash: string } | null;
  reviewers?: BitbucketCloudUser[] | null;
  participants?: { user?: BitbucketCloudUser | null; role?: string; approved?: boolean; state?: string | null; participated_on?: string | null }[];
  created_on?: string;
  updated_on?: string;
  closed_on?: string | null;
  comment_count?: number;
}

interface CloudActivity {
  approval?: { date: string; user?: BitbucketCloudUser | null };
  changes_requested?: { date: string; user?: BitbucketCloudUser | null };
  update?: { date: string; state?: string; source?: { commit?: { hash?: string } | null } | null; author?: BitbucketCloudUser | null };
  comment?: { created_on: string; user?: BitbucketCloudUser | null; deleted?: boolean };
}

/** A pull request comment. Comments are flat: a reply names the comment it answers in `parent`. */
interface CloudComment {
  id: number;
  content?: { raw?: string | null } | null;
  user?: BitbucketCloudUser | null;
  created_on?: string | null;
  deleted?: boolean;
  /** A draft of a review nobody submitted yet. */
  pending?: boolean;
  parent?: { id?: number } | null;
  /** On a comment on the diff: `to` is the line on the new side, `from` the one on the old side. Neither: the whole file. */
  inline?: { path?: string | null; from?: number | null; to?: number | null } | null;
  /** On a thread's first comment, once somebody resolved the thread. */
  resolution?: unknown;
}

/** A diffstat entry's `status` when the two sides don't merge: both changed the file, or one changed what the other deleted. */
const CONFLICT_STATUSES = new Set(["merge conflict", "local deleted", "remote deleted"]);
const FULL_SHA = /^[0-9a-f]{40,64}$/i;
/** A review thread's id: the id of its first comment. */
const THREAD_ID = /^[1-9]\d{0,15}$/;
const same = (a: BitbucketCloudUser | null | undefined, b: BitbucketCloudUser | null | undefined) => Boolean(a && b && ((a.uuid && a.uuid === b.uuid) || (a.account_id && a.account_id === b.account_id)));
/** People are "user"; access tokens post as an app user, which never counts as a review. */
const isPerson = (u: BitbucketCloudUser | null | undefined) => Boolean(u) && (u!.type === undefined || u!.type === "user");
const who = (u: BitbucketCloudUser | null | undefined) => u?.nickname || u?.username || u?.display_name || "";
const times = (dates: readonly (string | null | undefined)[]) => dates.map((d) => Date.parse(d ?? "")).filter((t) => !Number.isNaN(t));

/** What a pull request's status needs of its activity log: when people approved, asked for changes or commented, and which commit was pushed when. */
function history(log: readonly CloudActivity[]) {
  const done = log.flatMap((a) => [
    ...(a.approval ? [{ at: a.approval.date, user: a.approval.user, approval: true }] : []),
    ...(a.changes_requested ? [{ at: a.changes_requested.date, user: a.changes_requested.user, approval: false }] : []),
    ...(a.comment && !a.comment.deleted ? [{ at: a.comment.created_on, user: a.comment.user, approval: false }] : []),
  ]);
  return {
    acts: done.filter((x) => isPerson(x.user)).flatMap((x) => times([x.at]).map((at) => ({ at, by: { uuid: x.user!.uuid, account_id: x.user!.account_id }, approval: x.approval }))),
    pushes: log.flatMap((a) => (a.update?.source?.commit?.hash ? [{ at: Date.parse(a.update.date), hash: a.update.source.commit.hash }] : [])),
  };
}

/** Another value once a pull request's activity log has something new. Its own time alone would miss a second comment in the same moment. */
const revision = (p: CloudPullRequest) =>
  JSON.stringify([p.state, p.updated_on, p.comment_count, p.source.commit?.hash, (p.participants ?? []).map((x) => [x.user?.uuid, x.state, x.approved, x.participated_on])]);

/**
 * Bitbucket Cloud (bitbucket.org) over its REST API 2.0, with one workspace, project or
 * repository access token (docs/code-hosts.md). A "pull request" is a pull request here, and
 * its number is its id. The token stays in the worker: sandboxes reach git through the
 * worker's git gateway (see @gustwork/egress).
 *
 * Bitbucket Cloud has no ref for a pull request's head over git, so a review fetches its source
 * branch (`changeHead`), and a pull request from a fork can't be reviewed.
 */
export class BitbucketCloudForge implements Forge, IssueTracker, ForgeInsights {
  readonly kind = "bitbucket";
  private bb: BitbucketCloudClient;
  private sleep: (ms: number) => Promise<void>;

  constructor(opts: BitbucketCloudOptions | BitbucketCloudClient, extra: { sleep?: (ms: number) => Promise<void> } = {}) {
    this.bb = opts instanceof BitbucketCloudClient ? opts : new BitbucketCloudClient(opts);
    this.sleep = extra.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private pr(repo: string, id: number) {
    return `${this.bb.repoPath(repo)}/pullrequests/${id}`;
  }

  private async get(repo: string, id: number): Promise<CloudPullRequest> {
    return (await this.bb.json(repo, "GET", this.pr(repo, id))) as CloudPullRequest;
  }

  /** Pull requests and their activity carry 12-character hashes; the port speaks in full ones. */
  private async fullSha(repo: string, hash: string | undefined | null): Promise<string> {
    if (!hash) return "";
    if (FULL_SHA.test(hash)) return hash.toLowerCase();
    const full = this.bb.once(`commit ${repo} ${hash}`, async () => ((await this.bb.json(repo, "GET", `${this.bb.repoPath(repo)}/commit/${encodeURIComponent(hash)}`)) as { hash?: string }).hash);
    return (await full.catch(() => undefined)) ?? hash;
  }

  async gitRemote(repo: string): Promise<GitRemote> {
    return { url: `${this.bb.web}/${repo}.git`, headers: { authorization: this.bb.gitAuthorization() } };
  }

  async openPullRequest(input: { repo: string; head: string; base: string; title: string; body: string; draft?: boolean; labels?: string[]; reviewers?: string[] }) {
    const problems: string[] = [];
    const body = {
      title: cutText(input.title, 255) || "Gustwork change",
      description: input.body,
      source: { branch: { name: input.head } },
      destination: { branch: { name: input.base } },
      draft: input.draft ?? true,
      close_source_branch: false,
    };
    // Bitbucket Cloud's API reference doesn't promise to refuse a second pull request for the same
    // branches, as the other hosts do, so the open ones are asked for first.
    const open = (await this.openFrom(input.repo, input.head)).find((p) => p.destination.branch.name === input.base);
    if (open) throw new PullRequestExists(input.repo, input.head, `Bitbucket already has an open pull request from ${input.head} into ${input.base}: #${open.id}`);
    for (let attempt = 1; ; attempt++) {
      try {
        const pr = (await this.bb.json(input.repo, "POST", `${this.bb.repoPath(input.repo)}/pullrequests`, body)) as CloudPullRequest;
        // The pull request is open: a reviewer Bitbucket refuses must not make the run open it again.
        // Bitbucket has no labels on pull requests (docs/code-hosts.md).
        if (input.labels?.length) problems.push(`Bitbucket has no labels on pull requests, so ${input.labels.join(", ")} ${input.labels.length === 1 ? "was" : "were"} left out`);
        let requested: string[] | undefined;
        if (input.reviewers?.length) {
          const asked = await this.requestReviewers({ repo: input.repo, pr: pr.id, reviewers: input.reviewers }).catch((err: unknown) => ({ requested: [] as string[], problems: [`Bitbucket didn't take the review requests: ${(err instanceof Error ? err.message : String(err)).slice(0, 300)}`] }));
          problems.push(...asked.problems);
          requested = asked.requested;
        }
        return { number: pr.id, url: pr.links?.html?.href ?? "", ...(problems.length ? { problems } : {}), ...(requested ? { requested } : {}) };
      } catch (err) {
        // Opened by someone else since the look above, if Bitbucket does refuse it.
        if (err instanceof BitbucketError && (err.status === 400 || err.status === 409) && /already (exists|open)/i.test(err.message)) throw new PullRequestExists(input.repo, input.head, err.message);
        // For a moment after a push Bitbucket may not know the new branch yet.
        if (attempt >= 4 || !(err instanceof BitbucketError) || err.status !== 400 || !/branch.*(not found|does not exist)|not found.*branch/i.test(err.message)) throw err;
        await this.sleep(1000 * attempt);
      }
    }
  }

  /**
   * A reviewer is a member of the repository's workspace, by nickname, display name, account id or
   * UUID: Bitbucket Cloud has no group reviewers and looks nobody up by email address. They are
   * added to the reviewers the pull request already has. Its author can't review it.
   */
  async requestReviewers({ repo, pr, reviewers }: { repo: string; pr: number; reviewers: string[] }): Promise<ReviewersRequested> {
    const names = reviewerNames(reviewers);
    if (!names.length) return { requested: [], problems: [] };
    const workspace = encodeURIComponent(repo.split("/")[0] ?? "");
    const listed = await this.bb.all<{ user?: BitbucketCloudUser | null }>(repo, `/workspaces/${workspace}/members?pagelen=100`, 10).catch((err) => {
      if (err instanceof BitbucketError && err.status === 403) return null;
      throw err;
    });
    // The token lacks the `account` scope and always will: an answer, not a failure to try again every minute.
    if (!listed) return { requested: [], problems: [`Bitbucket doesn't show this access token who is in the workspace, so it can't request a review from ${names.join(", ")}. A workspace access token with the account scope can`] };
    const members = listed.map((m) => m.user).filter((u): u is BitbucketCloudUser => Boolean(u?.uuid));
    const p = await this.get(repo, pr);
    const requested: string[] = [];
    const problems: string[] = [];
    const add: BitbucketCloudUser[] = [];
    for (const name of names) {
      const n = name.toLowerCase();
      const user = members.find((u) => [u.nickname, u.username, u.account_id, u.uuid, u.display_name].some((v) => v?.toLowerCase() === n));
      if (!user) problems.push(`Bitbucket has no member of the workspace called ${name} to request a review from`);
      else if (same(user, p.author)) problems.push(`Bitbucket can't request a review from ${name}: they opened the pull request`);
      else {
        requested.push(name);
        if (![...(p.reviewers ?? []), ...add].some((r) => same(r, user))) add.push(user);
      }
    }
    if (add.length) {
      // An update is the whole pull request as far as these fields go: the title is required, and a description left out is cleared.
      await this.bb.json(repo, "PUT", this.pr(repo, pr), { title: p.title, description: p.description ?? "", reviewers: [...(p.reviewers ?? []), ...add].map((u) => ({ uuid: u.uuid })) });
    }
    return { requested, problems };
  }

  /**
   * Every build status on the commit (Bitbucket Pipelines reports there too), latest of each key.
   * Pending while any runs or none has reported. A stopped build counts as failed.
   */
  /**
   * Bitbucket Cloud's merge checks count builds ("at least 2 passed builds", "no failed builds")
   * without naming any, so no check is marked `required` here; the ignore list applies as on every host.
   */
  async ciStatus({ repo, ref, ignore }: { repo: string; ref: string; branch?: string; base?: string; ignore?: readonly string[] }): Promise<CiStatus> {
    const statuses = await this.statuses(repo, ref);
    const checks = statuses.map((s) => ({ name: s.name || s.key, state: s.state === "INPROGRESS" ? ("pending" as const) : s.state === "SUCCESSFUL" ? ("passed" as const) : ("failed" as const), status: s }));
    return judgeCi(checks, { ignore }, async ({ name, status: s }, i) => {
      const log = i < 5 ? await this.pipelineLog(repo, s.url ?? "") : "";
      return `- ${name}: ${s.state.toLowerCase()}\n${(s.description ?? "").slice(0, 1500)}\n${log}`;
    });
  }

  private statuses(repo: string, sha: string): Promise<CloudStatus[]> {
    return this.bb.all<CloudStatus>(repo, `${this.bb.repoPath(repo)}/commit/${encodeURIComponent(sha)}/statuses?pagelen=100`, 5);
  }

  /** The failed steps' log tails of the Bitbucket Pipelines run a status links to. Empty for other CI, or when it can't be read. */
  private async pipelineLog(repo: string, url: string): Promise<string> {
    const build = /\/pipelines\/results\/(\d+)|#!\/results\/(\d+)/.exec(url);
    if (!build) return "";
    try {
      const base = `${this.bb.repoPath(repo)}/pipelines/${build[1] ?? build[2]}`;
      const pipeline = (await this.bb.json(repo, "GET", base)) as { uuid?: string };
      if (!pipeline.uuid) return "";
      const steps = await this.bb.all<{ uuid: string; name?: string; state?: { result?: { name?: string } } }>(repo, `${this.bb.repoPath(repo)}/pipelines/${encodeURIComponent(pipeline.uuid)}/steps/?pagelen=100`, 2);
      const out: string[] = [];
      for (const step of steps.filter((s) => s.state?.result?.name === "FAILED").slice(0, 3)) {
        const res = await this.bb.request("GET", `${this.bb.repoPath(repo)}/pipelines/${encodeURIComponent(pipeline.uuid)}/steps/${encodeURIComponent(step.uuid)}/log`, undefined, { accept: "application/octet-stream" });
        if (res.ok) out.push(`${step.name ? `[${step.name}]\n` : ""}${cleanLog(await res.text()).slice(-2500)}`);
      }
      return out.join("\n");
    } catch {
      return "";
    }
  }

  /**
   * Line comments, then the summary. Bitbucket Cloud has no way to publish comments together, so
   * every one is checked against the diff first, and if posting fails halfway the comments already
   * posted are deleted again. A comment lands on the last line of its range.
   */
  async postReview(input: { repo: string; pr: number; body: string; event?: ReviewEvent; commitId?: string; comments?: ReviewLineComment[] }) {
    const { repo, pr, body, event = "COMMENT", comments = [] } = input;
    const placed = comments.length ? placeComments(parseUnifiedDiff(await this.bb.text(repo, `${this.pr(repo, pr)}/diff`)), comments) : [];
    const posted: number[] = [];
    try {
      for (const c of placed) {
        const made = (await this.bb.json(repo, "POST", `${this.pr(repo, pr)}/comments`, { content: { raw: c.body }, inline: { path: c.path, to: c.line } })) as { id: number };
        posted.push(made.id);
      }
      if (body) await this.bb.json(repo, "POST", `${this.pr(repo, pr)}/comments`, { content: { raw: body } });
    } catch (err) {
      for (const id of posted) await this.bb.request("DELETE", `${this.pr(repo, pr)}/comments/${id}`).catch(() => {});
      throw err;
    }
    // Bitbucket refuses a change request on the token's own pull request; then the review stays a comment.
    if (event === "REQUEST_CHANGES") await this.bb.json(repo, "POST", `${this.pr(repo, pr)}/request-changes`).catch(() => {});
  }

  /** Atlassian removed Bitbucket Cloud's issue tracker in August 2026 (gustwork#394). A session started from an issue before that still has its runs report here. */
  async comment(issue: IssueRef): Promise<void> {
    throw new Error(`Bitbucket Cloud no longer has issues to comment on (${issue.tracker})`);
  }

  /**
   * Bodies of the comments Gustwork itself posted; anyone else's could hide findings behind a
   * marker. A repository access token may not be allowed to read its own account: then its
   * comments are the ones by an app user rather than a person.
   */
  async reviewHistory({ repo, pr }: { repo: string; pr: number }): Promise<string[]> {
    const me = await this.bb.user().catch(() => null);
    const comments = await this.bb.all<{ content?: { raw?: string }; user?: BitbucketCloudUser; deleted?: boolean }>(repo, `${this.pr(repo, pr)}/comments?pagelen=100`, 10);
    return comments.filter((c) => !c.deleted && (me ? same(c.user, me) : Boolean(c.user) && !isPerson(c.user))).map((c) => c.content?.raw ?? "").filter(Boolean);
  }

  /**
   * One thread for every top-level comment a person wrote, with the comments whose `parent` chain
   * leads to it as its replies. Gustwork's own comments are told apart as in `reviewHistory`.
   * Deleted comments and unsubmitted drafts are left out, and so is a thread whose first comment
   * was deleted.
   */
  async reviewThreads({ repo, pr, own: ownOnly = false }: { repo: string; pr: number; own?: boolean }): Promise<ReviewThread[]> {
    const me = await this.bb.user().catch(() => null);
    const own = (u: BitbucketCloudUser | null | undefined) => (me ? same(u, me) : Boolean(u) && !isPerson(u));
    const comments = await this.bb.all<CloudComment>(repo, `${this.pr(repo, pr)}/comments?pagelen=100`, 10);
    const byId = new Map(comments.map((c) => [c.id, c]));
    const at = (c: CloudComment) => Date.parse(c.created_on ?? "") || 0;
    const oldestFirst = (a: CloudComment, b: CloudComment) => at(a) - at(b) || a.id - b.id;
    /** The comment that started the thread `c` is in, or undefined when the chain is broken. */
    const rootOf = (c: CloudComment): CloudComment | undefined => {
      let up: CloudComment | undefined = c;
      for (let depth = 0; up && typeof up.parent?.id === "number" && depth < 100; depth++) up = byId.get(up.parent.id);
      return up && typeof up.parent?.id !== "number" ? up : undefined;
    };
    const replies = new Map<number, CloudComment[]>();
    for (const c of comments) {
      if (c.deleted || c.pending || typeof c.parent?.id !== "number") continue;
      const root = rootOf(c);
      if (root && !root.deleted) replies.set(root.id, [...(replies.get(root.id) ?? []), c]);
    }
    return comments
      // With `ownOnly`, Gustwork's own findings instead: its comments on a line, never a person's thread.
      .filter((c) => typeof c.parent?.id !== "number" && !c.deleted && !c.pending && (ownOnly ? own(c.user) && Boolean(c.inline?.path) : isPerson(c.user) && !own(c.user)))
      .sort(oldestFirst)
      .map((c) => {
        const path = c.inline?.path || null;
        const line = c.inline?.to;
        return {
          id: String(c.id),
          path,
          line: path && typeof line === "number" && Number.isInteger(line) && line > 0 ? line : null,
          author: who(c.user),
          body: c.content?.raw ?? "",
          resolved: c.resolution != null,
          replies: (replies.get(c.id) ?? []).sort(oldestFirst).map((r) => ({ author: who(r.user), body: r.content?.raw ?? "", own: own(r.user) })),
        };
      });
  }

  /** A reply is a comment whose `parent` is the thread's first comment. Resolving stays with the thread's author. */
  async replyToReviewThread({ repo, pr, thread, body }: { repo: string; pr: number; thread: string; body: string }): Promise<void> {
    const id = THREAD_ID.test(thread) ? Number(thread) : NaN;
    if (!Number.isSafeInteger(id)) throw new Error(`not a Bitbucket review thread: ${thread}`);
    await this.bb.json(repo, "POST", `${this.pr(repo, pr)}/comments`, { content: { raw: body }, parent: { id } });
  }

  readonly resolvesThreads = true;

  /** Resolves the thread a comment started. Bitbucket answers 409 for one that is resolved already, which is what was asked for. */
  async resolveThread({ repo, pr, thread }: { repo: string; pr: number; thread: string }): Promise<void> {
    if (!THREAD_ID.test(thread)) throw new Error(`not a Bitbucket review thread: ${thread}`);
    try {
      await this.bb.json(repo, "POST", `${this.pr(repo, pr)}/comments/${thread}/resolve`);
    } catch (err) {
      if (!(err instanceof BitbucketError) || err.status !== 409) throw err;
    }
  }

  /** The pull request's size, and whether it conflicts: the diffstat is of the merge Bitbucket would make, so a file both sides changed is listed as a conflict. */
  private async diffstat(repo: string, pr: number) {
    const files = await this.bb.all<{ status?: string; lines_added?: number; lines_removed?: number }>(repo, `${this.pr(repo, pr)}/diffstat?pagelen=500`, 5);
    return {
      additions: files.reduce((n, s) => n + (s.lines_added ?? 0), 0),
      deletions: files.reduce((n, s) => n + (s.lines_removed ?? 0), 0),
      conflicting: files.some((s) => CONFLICT_STATUSES.has(s.status ?? "")),
    };
  }

  /**
   * The pull request, its size from the diffstat, and who approved or asked for changes from its
   * participants. The activity log says when people first reviewed and which commit the newest
   * approval was given on: the head of the newest push before it.
   *
   * The worker asks this about every open pull request, again and again. The diffstat only depends on
   * the two commits, and what adds to the log shows on the pull request too: while neither moved, this
   * is one request (gustwork#393).
   */
  async pullRequestStatus({ repo, pr }: { repo: string; pr: number }): Promise<PullRequestStatus> {
    const [p, me] = await Promise.all([this.get(repo, pr), this.bb.user().catch(() => null)]);
    const people = (p.participants ?? []).filter((x) => isPerson(x.user) && !same(x.user, me));
    const blocking = people.filter((x) => x.state === "changes_requested").map((x) => who(x.user));
    const approvals = people.filter((x) => x.approved || x.state === "approved").map((x) => who(x.user));
    const review: PullRequestStatus["review"] = blocking.length ? { state: "changes_requested", by: blocking } : approvals.length ? { state: "approved", by: approvals } : { state: "none", by: [] };
    const [from, to] = [p.source.commit?.hash, p.destination.commit?.hash];
    // Null: it couldn't be read.
    const size = await (from && to ? this.bb.once(`diffstat ${repo} ${pr} ${from} ${to}`, () => this.diffstat(repo, pr)) : this.diffstat(repo, pr)).catch(() => null);
    const { acts, pushes } = await this.bb
      .once(`activity ${repo} ${pr} ${revision(p)}`, async () => history(await this.bb.all<CloudActivity>(repo, `${this.pr(repo, pr)}/activity?pagelen=50`, 4)))
      .catch(() => history([]));
    const headSha = await this.fullSha(repo, from);

    const reviewTimes = acts.filter((x) => !same(x.by, p.author) && !same(x.by, me)).map((x) => x.at);
    let approvedSha: string | null = null;
    if (review.state === "approved") {
      const newest = Math.max(...acts.filter((x) => x.approval).map((x) => x.at));
      const before = pushes.filter((u) => u.at <= newest).sort((a, b) => b.at - a.at)[0];
      approvedSha = before ? await this.fullSha(repo, before.hash) : headSha;
    }
    // A fast-forward has no merge commit: the head commit is what landed. A hash that couldn't be expanded would match no deploy.
    const landed = p.state !== "MERGED" ? "" : p.merge_commit?.hash ? await this.fullSha(repo, p.merge_commit.hash) : headSha;
    const closed = p.state === "OPEN" ? null : new Date(p.closed_on ?? p.updated_on ?? Date.now());
    // The pull request's own time doesn't move for everything a participant does.
    const moves = times([p.updated_on, ...(p.participants ?? []).map((x) => x.participated_on)]);
    return {
      state: p.state === "MERGED" ? "merged" : p.state === "OPEN" ? "open" : "closed",
      review,
      additions: size?.additions ?? 0,
      deletions: size?.deletions ?? 0,
      base: p.destination.branch.name,
      mergeable: p.state !== "OPEN" || !size ? "unknown" : size.conflicting ? "conflicting" : "clean",
      headSha,
      approvedSha,
      firstReviewedAt: reviewTimes.length ? new Date(Math.min(...reviewTimes)) : null,
      mergedAt: p.state === "MERGED" ? closed : null,
      mergeSha: FULL_SHA.test(landed) ? landed : null,
      closedAt: closed,
      draft: p.draft ?? false,
      quietSince: moves.length ? new Date(Math.max(...moves)) : null,
    };
  }

  /** The open pull requests from the branch `head` of this repository (not of a fork). */
  private async openFrom(repo: string, head: string): Promise<CloudPullRequest[]> {
    const q = `source.branch.name="${head.replace(/["\\]/g, "\\$&")}" AND state="OPEN"`;
    const found = (await this.bb.json(repo, "GET", `${this.bb.repoPath(repo)}/pullrequests?q=${encodeURIComponent(q)}&pagelen=50`)) as { values?: CloudPullRequest[] };
    return (found.values ?? []).filter((p) => p.source.branch.name === head && (!p.source.repository?.full_name || p.source.repository.full_name.toLowerCase() === repo.toLowerCase()));
  }

  async findPullRequest({ repo, head }: { repo: string; head: string }) {
    const [pr] = await this.openFrom(repo, head);
    return pr ? { number: pr.id, url: pr.links?.html?.href ?? "", base: pr.destination.branch.name } : undefined;
  }

  async updatePullRequestBase({ repo, pr, base }: { repo: string; pr: number; base: string }) {
    const p = await this.get(repo, pr);
    // An update may drop the reviewers it doesn't name: send the description and reviewers back.
    const reviewers = (p.participants ?? []).filter((x) => x.role === "REVIEWER" && x.user?.uuid).map((x) => ({ uuid: x.user!.uuid }));
    await this.bb.json(repo, "PUT", this.pr(repo, pr), { title: p.title, description: p.description ?? "", reviewers, destination: { branch: { name: base } } });
  }

  async setDraft({ repo, pr, draft }: { repo: string; pr: number; draft: boolean }) {
    const p = await this.get(repo, pr);
    if ((p.draft ?? false) === draft) return;
    // An update may drop the reviewers it doesn't name: send the description and reviewers back.
    const reviewers = (p.participants ?? []).filter((x) => x.role === "REVIEWER" && x.user?.uuid).map((x) => ({ uuid: x.user!.uuid }));
    await this.bb.json(repo, "PUT", this.pr(repo, pr), { title: p.title, description: p.description ?? "", reviewers, draft });
  }

  async closePullRequest({ repo, pr }: { repo: string; pr: number }) {
    await this.bb.json(repo, "POST", `${this.pr(repo, pr)}/decline`);
  }

  async deleteBranch({ repo, branch }: { repo: string; branch: string }) {
    try {
      await this.bb.json(repo, "DELETE", `${this.bb.repoPath(repo)}/refs/branches/${encodePath(branch)}`);
      return true;
    } catch (err) {
      // No such branch: already gone. A repository that isn't there is `RepoUnreachable`, not this.
      if (err instanceof BitbucketError && err.status === 404) return false;
      throw err;
    }
  }

  async branchHead({ repo, branch }: { repo: string; branch: string }) {
    const ref = (await this.bb.json(repo, "GET", `${this.bb.repoPath(repo)}/refs/branches/${encodePath(branch)}`)) as { target: { hash: string } };
    return ref.target.hash;
  }

  async branches({ repo, query = "", limit = 30 }: { repo: string; query?: string; limit?: number }): Promise<string[]> {
    const q = new URLSearchParams({ pagelen: String(Math.min(limit, 100)), ...(query ? { q: `name ~ ${JSON.stringify(query)}` } : {}) });
    const found = await this.bb.all<{ name: string }>(repo, `${this.bb.repoPath(repo)}/refs/branches?${q}`, 1);
    return found.map((b) => b.name).slice(0, limit);
  }

  async defaultBranch({ repo }: { repo: string }): Promise<string> {
    const data = (await this.bb.json(repo, "GET", this.bb.repoPath(repo))) as { mainbranch?: { name?: string } | null };
    if (!data.mainbranch?.name) throw new Error(`${repo} has no main branch`);
    return data.mainbranch.name;
  }

  async changeHead({ repo, pr }: { repo: string; pr: number }): Promise<string> {
    const p = await this.get(repo, pr);
    const from = p.source.repository?.full_name;
    if (from && from.toLowerCase() !== repo.toLowerCase()) throw new Error(`Pull request #${pr} comes from the fork ${from}. Gustwork can only fetch branches of ${repo} on Bitbucket Cloud.`);
    return `refs/heads/${p.source.branch.name}`;
  }

  /** A branch name or commit as a commit hash, since `/src` reads a branch with a slash in its name as a path. */
  private async commitOf(repo: string, ref: string): Promise<string> {
    if (FULL_SHA.test(ref)) return ref;
    try {
      return await this.branchHead({ repo, branch: ref });
    } catch (err) {
      if (!(err instanceof BitbucketError) || err.status !== 404) throw err;
      return ((await this.bb.json(repo, "GET", `${this.bb.repoPath(repo)}/commit/${encodeURIComponent(ref)}`)) as { hash: string }).hash;
    }
  }

  async readFiles({ repo, ref, dir, match }: { repo: string; ref: string; dir: string; match: (name: string) => boolean }): Promise<RepoFile[]> {
    let commit: string;
    let entries: { type: string; path: string }[];
    try {
      commit = await this.commitOf(repo, ref);
      entries = await this.bb.all(repo, `${this.bb.repoPath(repo)}/src/${commit}/${encodePath(dir.replace(/^\/+|\/+$/g, ""))}/?pagelen=100`, 5);
    } catch (err) {
      // A missing directory or branch inside a repository we can see: nothing to read.
      if (err instanceof BitbucketError && err.status === 404) return [];
      throw err;
    }
    const files = entries
      .filter((e) => e.type === "commit_file")
      .map((e) => ({ path: e.path, name: e.path.split("/").pop()! }))
      .filter((e) => match(e.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (files.length > READ_FILES_LIMITS.files) throw new Error(`${dir} has ${files.length} matching files; the limit is ${READ_FILES_LIMITS.files}`);
    return Promise.all(files.map(async (e) => ({ path: e.path, content: await this.file(repo, commit, e.path, READ_FILES_LIMITS.bytes) })));
  }

  /** Every file path, listed recursively a hundred a page. Stops at 200,000 entries. */
  async listFiles({ repo, ref }: { repo: string; ref: string }): Promise<string[]> {
    const commit = await this.commitOf(repo, ref);
    const entries = await this.bb.all<{ type: string; path: string }>(repo, `${this.bb.repoPath(repo)}/src/${commit}/?max_depth=100&pagelen=100`, 2000);
    return entries.filter((e) => e.type === "commit_file").map((e) => e.path);
  }

  async readFile({ repo, ref, path }: { repo: string; ref: string; path: string }): Promise<string> {
    return this.file(repo, await this.commitOf(repo, ref), path);
  }

  private async file(repo: string, commit: string, path: string, maxBytes?: number): Promise<string> {
    const url = `${this.bb.repoPath(repo)}/src/${commit}/${encodePath(path)}`;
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
    const commits = (await this.bb.json(repo, "GET", `${this.bb.repoPath(repo)}/commits/${encodePath(branch)}?pagelen=${Math.min(limit, 100)}`)) as { values?: { hash: string }[] };
    const out: CommitChecks[] = [];
    for (const c of (commits.values ?? []).slice(0, limit)) {
      const statuses = await this.statuses(repo, c.hash);
      out.push({ sha: c.hash, checks: statuses.map((s) => ({ name: s.name || s.key, conclusion: cloudConclusion(s.state), startedAt: s.created_on ?? null, completedAt: s.state === "INPROGRESS" ? null : (s.updated_on ?? null) })) });
    }
    return out;
  }

  async pullRequest({ repo, number }: { repo: string; number: number }): Promise<PullRequestSnapshot> {
    const p = await this.get(repo, number);
    return { number: p.id, title: p.title, url: p.links?.html?.href ?? "", headSha: await this.fullSha(repo, p.source.commit?.hash), merged: p.state === "MERGED", diff: await this.bb.text(repo, `${this.pr(repo, number)}/diff`) };
  }
}

function cloudConclusion(state: string): Conclusion {
  if (state === "INPROGRESS") return null;
  if (state === "SUCCESSFUL") return "success";
  if (state === "STOPPED") return "cancelled";
  return "failure";
}

/** A Pipelines log without terminal colours. */
export function cleanLog(log: string): string {
  return log.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").replace(/\r(?!\n)/g, "\n");
}

/**
 * Where the code search indexer reads code on Bitbucket Cloud: the repository's archive at a
 * commit, read with the access token, so only repositories the token reaches.
 */
export class BitbucketCloudCodeHost implements CodeHost {
  readonly kind = "bitbucket";
  readonly web: string;
  /** Every repository Gustwork may read in its workspaces. Undefined when it knows none: Bitbucket Cloud lists repositories by workspace only. */
  readonly repos?: () => Promise<CodeRepo[]>;
  private bb: BitbucketCloudClient;

  constructor(opts: BitbucketCloudOptions | BitbucketCloudClient, workspaces: readonly string[] = []) {
    this.bb = opts instanceof BitbucketCloudClient ? opts : new BitbucketCloudClient(opts);
    this.web = this.bb.web;
    const known = [...new Set(workspaces.map((w) => w.toLowerCase()))];
    if (known.length) this.repos = () => this.list(known);
  }

  /**
   * The repositories of `workspaces`, each with its main branch and that branch's newest commit. A
   * workspace that is gone, or that the token can't see, is left out, unless that goes for all of them.
   */
  private async list(workspaces: readonly string[]): Promise<CodeRepo[]> {
    const found: { full_name: string; mainbranch?: { name?: string; target?: { hash?: string } | null } | null }[] = [];
    const refused: unknown[] = [];
    for (const workspace of workspaces) {
      try {
        found.push(...(await this.bb.all<(typeof found)[number]>("", `/repositories/${encodeURIComponent(workspace)}?pagelen=100&fields=${encodeURIComponent("+values.mainbranch.target.hash")}`, 200)));
      } catch (err) {
        if (!(err instanceof BitbucketError) || (err.status !== 403 && err.status !== 404)) throw err;
        refused.push(err);
      }
    }
    if (refused.length === workspaces.length) throw refused[0];
    return found
      .filter((r) => r.mainbranch?.name)
      .map((r) => {
        const commit = r.mainbranch!.target?.hash ?? "";
        return { repo: r.full_name, defaultBranch: r.mainbranch!.name!, ...(FULL_SHA.test(commit) ? { commit } : {}) };
      });
  }

  async head(repo: string): Promise<{ defaultBranch: string; commit: string }> {
    const r = (await this.bb.json(repo, "GET", `${this.bb.repoPath(repo)}?fields=${encodeURIComponent("+mainbranch.target.hash")}`)) as { mainbranch?: { name?: string; target?: { hash?: string } | null } | null };
    const branch = r.mainbranch?.name;
    if (!branch) throw new Error(`${repo} is empty`);
    const commit = r.mainbranch!.target?.hash ?? "";
    if (!FULL_SHA.test(commit)) throw new Error(`Bitbucket returned no commit for ${repo}@${branch}`);
    return { defaultBranch: branch, commit };
  }

  /**
   * The archive bitbucket.org serves for a commit, with the same credential git uses. If that is
   * refused, every file is read through the API instead: slower, but it needs nothing more.
   */
  async *files(repo: string, commit: string): AsyncIterable<SourceFile> {
    const res = await this.bb.request("GET", `${this.bb.web}/${repo}/get/${commit}.tar.gz`, undefined, { accept: "*/*", authorization: this.bb.gitAuthorization() });
    if (res.ok && res.body) {
      yield* tarGzFiles(res.body, true);
      return;
    }
    await res.body?.cancel().catch(() => {});
    const forge = new BitbucketCloudForge(this.bb);
    for (const path of await forge.listFiles({ repo, ref: commit })) {
      const file = await this.bb.request("GET", `${this.bb.repoPath(repo)}/src/${commit}/${encodePath(path)}`, undefined, { accept: "*/*" });
      if (!file.ok) throw await this.bb.failure(repo, file, `Bitbucket GET ${path}`);
      const bytes = new Uint8Array(await file.arrayBuffer());
      yield bytes.byteLength > MAX_CODE_FILE_BYTES ? { path, bytes: new Uint8Array(0), skipped: bytes.byteLength } : { path, bytes };
    }
  }
}
