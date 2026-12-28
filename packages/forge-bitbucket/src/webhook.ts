import { createHmac, timingSafeEqual } from "node:crypto";
import { AGENT_BRANCH_PREFIXES, isRepoPath, parseFixCommand, safeUrl, type CodeIndexJob, type FixTrigger, type PullRequestEvent } from "@gustwork/core";
import { BitbucketCloudClient, type BitbucketClient } from "./client";

/*
 * Bitbucket webhooks, turned into the same host-neutral events GitHub's are
 * (docs/code-hosts.md). Cloud and Data Center send different events and payloads, but both
 * sign a delivery the same way: `X-Hub-Signature: sha256=<HMAC of the body with the secret>`.
 * The event's name is in `X-Event-Key`.
 */

/** Checks `X-Hub-Signature` against the body without leaking how much of it matched. */
export function verifySignature(secret: string, body: Buffer | string, header: string | null | undefined): boolean {
  if (!secret || !header) return false;
  const m = /^sha256=([0-9a-f]{64})$/i.exec(header.trim());
  if (!m) return false;
  const expected = createHmac("sha256", secret).update(body).digest();
  const given = Buffer.from(m[1]!, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export type BitbucketKind = "bitbucket" | "bitbucket-dc";

const SHA = /^[0-9a-f]{40,64}$/i;
/** Bitbucket Cloud's payloads carry 12-character hashes: `expandCommit` makes them full. */
const SHORT_SHA = /^[0-9a-f]{7,64}$/i;
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
const str = (v: unknown) => (typeof v === "string" && v ? v : null);
const positive = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;

/** "workspace/repo" from a Cloud repository object, when it is safe to use. */
function cloudRepo(repository: unknown): string | null {
  const name = obj(repository).full_name;
  return typeof name === "string" && isRepoPath("bitbucket", name) ? name : null;
}

/** "PROJECT/repo" from a Data Center repository object, when it is safe to use. */
function dcRepo(repository: unknown): string | null {
  const r = obj(repository);
  const path = `${String(obj(r.project).key ?? "")}/${String(r.slug ?? "")}`;
  return isRepoPath("bitbucket-dc", path) ? path : null;
}

/** People are "user" on Cloud and "NORMAL" on Data Center; access tokens act as app or service accounts. */
const cloudBot = (u: unknown) => {
  const type = obj(u).type;
  return typeof type === "string" && type !== "user";
};
const dcBot = (u: unknown) => obj(u).type === "SERVICE";

/**
 * A pull request event that may call for a review: opened, or pushed to (Data Center also says
 * the commit before the push). Bitbucket Cloud's "updated" covers edits as well as pushes; it
 * is read as a push, and a commit already reviewed is not reviewed again (lib/auto-review.ts).
 * On Cloud `headSha` may be short: expand it with `expandCommit` before using it.
 */
export function parsePullRequestEvent(kind: BitbucketKind, event: string | null | undefined, payload: unknown): PullRequestEvent | null {
  const p = obj(payload);
  if (kind === "bitbucket") {
    if (event !== "pullrequest:created" && event !== "pullrequest:updated") return null;
    const pr = obj(p.pullrequest);
    const source = obj(pr.source);
    const destination = obj(pr.destination);
    const repo = cloudRepo(p.repository) ?? cloudRepo(destination.repository);
    const headSha = str(obj(source.commit).hash);
    const headRef = str(obj(source.branch).name);
    const baseRef = str(obj(destination.branch).name);
    if (!repo || !positive(pr.id) || pr.state !== "OPEN" || !headSha || !SHORT_SHA.test(headSha) || !headRef || !baseRef) return null;
    const from = str(obj(source.repository).full_name);
    return {
      action: event === "pullrequest:created" ? "opened" : "synchronize",
      repo,
      number: pr.id,
      draft: pr.draft === true,
      baseRef,
      headRef,
      headSha: headSha.toLowerCase(),
      fromFork: Boolean(from && from.toLowerCase() !== repo.toLowerCase()),
      authorIsBot: cloudBot(pr.author),
    };
  }
  if (event !== "pr:opened" && event !== "pr:from_ref_updated") return null;
  const pr = obj(p.pullRequest);
  const fromRef = obj(pr.fromRef);
  const toRef = obj(pr.toRef);
  const repo = dcRepo(toRef.repository);
  const headSha = str(fromRef.latestCommit);
  const headRef = str(fromRef.displayId);
  const baseRef = str(toRef.displayId);
  if (!repo || !positive(pr.id) || pr.state !== "OPEN" || !headSha || !SHA.test(headSha) || !headRef || !baseRef) return null;
  const before = str(p.previousFromHash);
  const from = dcRepo(fromRef.repository);
  return {
    action: event === "pr:opened" ? "opened" : "synchronize",
    repo,
    number: pr.id,
    draft: pr.draft === true,
    baseRef,
    headRef,
    headSha: headSha.toLowerCase(),
    before: event === "pr:from_ref_updated" && before && SHA.test(before) ? before.toLowerCase() : undefined,
    fromFork: Boolean(from && from.toLowerCase() !== repo.toLowerCase()),
    authorIsBot: dcBot(obj(pr.author).user),
  };
}

export interface MergedPullRequest {
  /** The repository, lower case. */
  repo: string;
  number: number;
  url: string;
  /** On Cloud possibly short: expand it with `expandCommit`. */
  mergeSha: string;
  mergedAt: Date;
}

/** A merge, or null. A fast-forward merge has no merge commit: the head commit is what landed. */
export function parseMergedPullRequest(kind: BitbucketKind, event: string | null | undefined, payload: unknown): MergedPullRequest | null {
  const p = obj(payload);
  if (kind === "bitbucket") {
    if (event !== "pullrequest:fulfilled") return null;
    const pr = obj(p.pullrequest);
    const repo = cloudRepo(p.repository) ?? cloudRepo(obj(pr.destination).repository);
    const url = safeUrl(obj(obj(pr.links).html).href);
    const sha = str(obj(pr.merge_commit).hash) ?? str(obj(obj(pr.source).commit).hash);
    if (!repo || !url || !positive(pr.id) || pr.state !== "MERGED" || !sha || !SHORT_SHA.test(sha)) return null;
    const at = Date.parse(str(pr.updated_on) ?? "");
    return { repo: repo.toLowerCase(), number: pr.id, url, mergeSha: sha.toLowerCase(), mergedAt: new Date(Number.isNaN(at) ? Date.now() : at) };
  }
  if (event !== "pr:merged") return null;
  const pr = obj(p.pullRequest);
  const repo = dcRepo(obj(pr.toRef).repository);
  const links = obj(pr.links).self;
  const url = safeUrl(Array.isArray(links) ? obj(links[0]).href : null);
  const sha = str(obj(obj(pr.properties).mergeCommit).id) ?? str(obj(pr.fromRef).latestCommit);
  if (!repo || !url || !positive(pr.id) || !sha || !SHA.test(sha)) return null;
  const at = typeof pr.closedDate === "number" ? pr.closedDate : Date.parse(str(p.date) ?? "");
  return { repo: repo.toLowerCase(), number: pr.id, url, mergeSha: sha.toLowerCase(), mergedAt: new Date(Number.isNaN(at) ? Date.now() : at) };
}

/**
 * A push that may have moved the default branch re-indexes the repository for code search.
 * Neither edition's push payload says which branch is the default, so every push to a branch
 * that isn't an agent's work branch counts; the indexer does nothing when the default branch
 * hasn't moved. Deletions don't count.
 */
export function parseCodeIndexEvent(kind: BitbucketKind, event: string | null | undefined, payload: unknown): CodeIndexJob | null {
  const p = obj(payload);
  const counts = (branch: unknown) => typeof branch === "string" && branch !== "" && !AGENT_BRANCH_PREFIXES.some((prefix) => branch.startsWith(prefix));
  if (kind === "bitbucket") {
    if (event !== "repo:push") return null;
    const repo = cloudRepo(p.repository);
    const changes = Array.isArray(obj(p.push).changes) ? (obj(p.push).changes as unknown[]) : [];
    const moved = changes.some((c) => {
      const next = obj(obj(c).new);
      return next.type === "branch" && counts(next.name);
    });
    return repo && moved ? { repo } : null;
  }
  if (event !== "repo:refs_changed") return null;
  const repo = dcRepo(p.repository);
  const changes = Array.isArray(p.changes) ? p.changes : [];
  const moved = changes.some((c) => {
    const change = obj(c);
    const ref = obj(change.ref);
    return ref.type === "BRANCH" && change.type !== "DELETE" && counts(ref.displayId);
  });
  return repo && moved ? { repo } : null;
}

export type BitbucketFixTrigger =
  | {
      trigger: FixTrigger;
      /**
       * The person to check before anything starts (`mayFix`): a delivery never proves that they
       * may push to the repository. On Cloud their uuid (or account id), on Data Center their username.
       */
      check: { user: string };
    }
  | { ignored: string };

/** Only a comment that starts a thread is a command, so the comment is its own thread. */
const rootComment = (comment: Record<string, unknown>) => (positive(comment.id) ? { comment: { id: String(comment.id), thread: String(comment.id) } } : {});

/**
 * A `/gustwork fix` comment on a pull request (#180): `pullrequest:comment_created` on Cloud,
 * `pr:comment:added` on Data Center. Only a comment that starts a thread counts: a reply belongs
 * to the thread it answers, and an edited comment is another event. The route asks `mayFix`
 * about `check` before anything starts.
 */
export function parseFixTrigger(kind: BitbucketKind, event: string | null | undefined, payload: unknown): BitbucketFixTrigger {
  const p = obj(payload);
  const comment = obj(p.comment);
  const actor = obj(p.actor);
  if (kind === "bitbucket") {
    if (event !== "pullrequest:comment_created") return { ignored: `event ${String(event ?? "")}` };
    const pr = obj(p.pullrequest);
    const repo = cloudRepo(p.repository) ?? cloudRepo(obj(pr.destination).repository);
    if (!repo) return { ignored: "no repository" };
    if (!positive(pr.id)) return { ignored: "not a pull request comment" };
    // Bots include Gustwork itself: its own comments must never start work.
    if (cloudBot(actor) || cloudBot(comment.user)) return { ignored: "comment by a bot" };
    if (comment.parent != null) return { ignored: "a reply in a thread" };
    const parsed = parseFixCommand(str(obj(comment.content).raw) ?? "");
    if (!parsed) return { ignored: "no /gustwork fix command" };
    if (pr.state !== "OPEN") return { ignored: "the pull request is closed" };
    const user = str(actor.uuid) ?? str(actor.account_id);
    if (!user) return { ignored: "the comment names no user" };
    const sender = (str(actor.nickname) ?? str(actor.display_name) ?? "").slice(0, 100);
    return { trigger: { repo, pr: pr.id, sender, instructions: parsed.instructions, ...rootComment(comment) }, check: { user } };
  }
  if (event !== "pr:comment:added") return { ignored: `event ${String(event ?? "")}` };
  const pr = obj(p.pullRequest);
  const repo = dcRepo(obj(pr.toRef).repository);
  if (!repo) return { ignored: "no repository" };
  if (!positive(pr.id)) return { ignored: "not a pull request comment" };
  if (dcBot(actor) || dcBot(comment.author)) return { ignored: "comment by a bot" };
  if (p.commentParentId != null) return { ignored: "a reply in a thread" };
  const parsed = parseFixCommand(str(comment.text) ?? "");
  if (!parsed) return { ignored: "no /gustwork fix command" };
  if (pr.state !== "OPEN") return { ignored: "the pull request is closed" };
  const user = str(actor.name);
  if (!user) return { ignored: "the comment names no user" };
  return { trigger: { repo, pr: pr.id, sender: user.slice(0, 100), instructions: parsed.instructions, ...rootComment(comment) }, check: { user } };
}

/**
 * Bitbucket Cloud: write or admin on the repository. The workspace's permission listing gives the
 * access a person has by any route (directly, through a group, the project or the workspace);
 * `permissions-config` only knows a grant made to them directly.
 *
 * Null when neither gets an answer, as with every access token: whatever its scopes, "you can't use
 * an access token to manipulate or query repository, project, or workspace permissions"
 * (https://developer.atlassian.com/cloud/bitbucket/oauth-2/). What such a token can read, like who
 * merged or pushed before, only proves access a person once had.
 */
async function mayPushOnCloud(client: BitbucketCloudClient, repo: string, user: string): Promise<boolean | null> {
  const allowed = (permission: unknown) => permission === "write" || permission === "admin";
  const [workspace = "", slug = ""] = repo.split("/");
  const field = user.startsWith("{") ? "user.uuid" : "user.account_id";
  const q = encodeURIComponent(`${field}="${user.replace(/["\\]/g, "")}"`);
  const effective = await client.request("GET", `/workspaces/${encodeURIComponent(workspace)}/permissions/repositories/${encodeURIComponent(slug)}?q=${q}`);
  if (effective.ok) {
    const body = (await effective.json()) as { values?: { permission?: string }[] };
    if ((body.values ?? []).some((v) => allowed(v.permission))) return true;
  }
  const direct = await client.request("GET", `${client.repoPath(repo)}/permissions-config/users/${encodeURIComponent(user)}`);
  if (direct.ok) return allowed(((await direct.json()) as { permission?: string }).permission);
  return effective.ok ? false : null;
}

/**
 * Whether the person behind a `/gustwork fix` comment (`parseFixTrigger`'s `check.user`) may push
 * to the repository: the bar for having an agent push commits to a pull request. Null when
 * Bitbucket Cloud won't say (`mayPushOnCloud`): that starts nothing either, and the reply says what
 * to do instead.
 *
 * Data Center is asked for the users whose permission on the repository is `REPO_WRITE` or more by
 * any route (directly, through a group, the project or a global permission); when that listing
 * can't be read, a grant made to them on the repository itself still counts. Both listings need the
 * token to administer the repository; when the server won't say, the answer is no.
 */
export async function mayFix(client: BitbucketClient, repo: string, user: string): Promise<boolean | null> {
  if (!user) return false;
  try {
    if (client instanceof BitbucketCloudClient) return await mayPushOnCloud(client, repo, user);
    const [project = "", slug = ""] = repo.split("/");
    const named = (u: unknown) => {
      const found = obj(u);
      return found.name === user && found.active !== false;
    };
    const filter = encodeURIComponent(user);
    const effective = await client.request("GET", `/users?filter=${filter}&permission=REPO_WRITE&permission.projectKey=${encodeURIComponent(project)}&permission.repositorySlug=${encodeURIComponent(slug)}&limit=100`);
    if (effective.ok) {
      const body = (await effective.json()) as { values?: unknown[] };
      if ((body.values ?? []).some(named)) return true;
    } else await effective.body?.cancel().catch(() => {});
    const direct = await client.request("GET", `${client.repoPath(repo)}/permissions/users?filter=${filter}&limit=100`);
    if (!direct.ok) return false;
    const body = (await direct.json()) as { values?: { user?: unknown; permission?: string }[] };
    return (body.values ?? []).some((v) => named(v.user) && (v.permission === "REPO_WRITE" || v.permission === "REPO_ADMIN"));
  } catch {
    return false;
  }
}

/** The full hash of a commit Bitbucket Cloud named by a short one. Unchanged when it is already full or can't be read. */
export async function expandCommit(client: BitbucketClient, repo: string, hash: string): Promise<string> {
  if (SHA.test(hash) || !(client instanceof BitbucketCloudClient)) return hash;
  const commit = (await client.json(repo, "GET", `${client.repoPath(repo)}/commit/${encodeURIComponent(hash)}`).catch(() => null)) as { hash?: string } | null;
  return commit?.hash && SHA.test(commit.hash) ? commit.hash.toLowerCase() : hash;
}

/**
 * What Gustwork needs a repository's webhook to send, per edition. Bitbucket Cloud refuses the whole
 * webhook when the token lacks the scope of one of its events: stay within the scopes an access
 * token can have, which leave out issues.
 */
export const HOOK_EVENTS: Record<BitbucketKind, readonly string[]> = {
  bitbucket: ["repo:push", "pullrequest:created", "pullrequest:updated", "pullrequest:fulfilled", "pullrequest:comment_created"],
  "bitbucket-dc": ["repo:refs_changed", "pr:opened", "pr:from_ref_updated", "pr:merged", "pr:comment:added"],
};

/**
 * Makes sure `repo` has a webhook to `url` with `secret` and the events Gustwork reads. Needs
 * the repository's admin permission (Cloud: the `webhook` scope). Returns whether it added or
 * updated it.
 */
export async function ensureWebhook(client: BitbucketClient, repo: string, url: string, secret: string): Promise<"created" | "updated"> {
  if (client instanceof BitbucketCloudClient) {
    const base = `${client.repoPath(repo)}/hooks`;
    const hooks = await client.all<{ uuid: string; url: string }>(repo, `${base}?pagelen=100`, 3);
    const existing = hooks.find((h) => h.url === url);
    const body = { description: "Gustwork", url, active: true, secret, events: HOOK_EVENTS.bitbucket };
    // Bitbucket never returns a hook's secret, so there is no telling whether it still matches: write it again.
    if (existing) await client.json(repo, "PUT", `${base}/${encodeURIComponent(existing.uuid)}`, body);
    else await client.json(repo, "POST", base, body);
    return existing ? "updated" : "created";
  }
  const base = `${client.repoPath(repo)}/webhooks`;
  const hooks = await client.all<{ id: number; url: string }>(repo, base, 3);
  const existing = hooks.find((h) => h.url === url);
  const body = { name: "Gustwork", url, active: true, events: HOOK_EVENTS["bitbucket-dc"], configuration: { secret } };
  if (existing) await client.json(repo, "PUT", `${base}/${existing.id}`, body);
  else await client.json(repo, "POST", base, body);
  return existing ? "updated" : "created";
}
