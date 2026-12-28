import { tarGz, type FakeChange, type FakeHost, type FakeRepo } from "@gustwork/forge-conformance";

/** With a context path, as many Data Center installs have. */
export const DC_WEB = "https://git.acme.test/bitbucket";
export const DC_TOKEN = "bb-dc-token";

/**
 * Bitbucket Data Center's REST API 1.0 (and build-status API) over the in-memory host, as far
 * as the adapter uses it, written from Atlassian's API reference. Like the real one it pages
 * with `isLastPage`/`nextPageStart`, names a missing repository with
 * `NoSuchRepositoryException`, wants a pull request's `version` to change it, says who the
 * token is in `X-AUSERNAME`, and won't let the author review their own pull request.
 */
export function fakeBitbucketDataCenter(host: FakeHost): typeof fetch {
  const me = { name: host.me, slug: host.me, displayName: "Gustwork", type: "SERVICE" };
  const person = (name: string) => ({ name, slug: name, displayName: name, type: "NORMAL" });
  const userOf = (name: string) => (name === host.me ? me : person(name));
  const json = (data: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "x-ausername": host.me, ...headers } });
  const error = (status: number, exceptionName: string, message: string) => json({ errors: [{ context: null, message, exceptionName }] }, status);
  const versions = new Map<FakeChange, number>();
  const commentTimes = new Map<number, Date>();

  /** One page, as Data Center pages: `start` and `limit` in, `isLastPage` and `nextPageStart` out. */
  const paged = (values: unknown[], q: URLSearchParams) => {
    const start = Number(q.get("start") ?? 0);
    const limit = Number(q.get("limit") ?? 25);
    const slice = values.slice(start, start + limit);
    const last = start + limit >= values.length;
    return json({ values: slice, size: slice.length, start, limit, isLastPage: last, ...(last ? {} : { nextPageStart: start + limit }) });
  };

  const refJson = (repo: FakeRepo, branch: string, sha: string) => {
    const [key = "", slug = ""] = repo.path.split("/");
    return { id: `refs/heads/${branch}`, displayId: branch, latestCommit: sha, repository: { slug, project: { key } } };
  };

  const prJson = (repo: FakeRepo, c: FakeChange) => {
    const latest = new Map<string, { state: string; sha: string }>();
    for (const r of c.reviews) if (r.state !== "commented") latest.set(r.by, { state: r.state, sha: r.sha });
    const [key = "", slug = ""] = repo.path.split("/");
    return {
      id: c.number,
      version: versions.get(c) ?? 0,
      title: c.title,
      description: c.body,
      state: c.state === "open" ? "OPEN" : c.state === "merged" ? "MERGED" : "DECLINED",
      draft: c.draft,
      fromRef: refJson(repo, c.head, c.headSha),
      toRef: refJson(repo, c.base, repo.branches.get(c.base) ?? ""),
      author: { user: me, role: "AUTHOR" },
      reviewers: [
        ...[...latest].map(([by, r]) => ({ user: person(by), status: r.state === "approved" ? "APPROVED" : "NEEDS_WORK", lastReviewedCommit: r.sha })),
        // Asked, and no verdict yet.
        ...c.reviewers.filter((by) => !latest.has(by)).map((by) => ({ user: person(by), status: "UNAPPROVED", lastReviewedCommit: null })),
      ],
      closedDate: c.closedAt?.getTime(),
      ...(c.mergeSha ? { properties: { mergeCommit: { id: c.mergeSha } } } : {}),
      updatedDate: (c.closedAt ?? new Date()).getTime(),
      links: { self: [{ href: `${DC_WEB}/projects/${key}/repos/${slug}/pull-requests/${c.number}` }] },
    };
  };

  const builds = (repo: FakeRepo | undefined, sha: string) =>
    [...(repo ? [repo] : host.repos.values())].flatMap((r) =>
      (r.checks.get(sha) ?? []).map((c) => ({
        key: c.name,
        name: c.name,
        state: c.state === "passed" ? "SUCCESSFUL" : c.state === "failed" ? "FAILED" : "INPROGRESS",
        description: c.log || null,
        url: `https://ci.acme.test/builds/${c.id}`,
        dateAdded: (c.finishedAt ?? c.startedAt).getTime(),
      })),
    );

  const timeOf = (n: FakeChange["comments"][number]) => commentTimes.get(n.id) ?? new Date(0);
  const commentJson = (n: FakeChange["comments"][number]) => ({ id: n.id, version: 0, text: n.body, author: userOf(n.by), createdDate: timeOf(n).getTime(), state: "OPEN", severity: "NORMAL", threadResolved: false, comments: [] as unknown[] });

  /** Newest first, as Data Center lists a pull request's activity. */
  const activities = (c: FakeChange) => {
    const reviews = c.reviews.filter((r) => r.state !== "commented").map((r) => ({ action: r.state === "approved" ? "APPROVED" : "REVIEWED", createdDate: r.at.getTime(), user: person(r.by) }));
    // One activity for each thread: its first comment, with the replies nested in it.
    const comments = c.comments
      .filter((n) => n.replyTo === undefined)
      .map((n) => ({
        action: "COMMENTED",
        commentAction: "ADDED",
        createdDate: timeOf(n).getTime(),
        user: userOf(n.by),
        comment: { ...commentJson(n), ...(n.resolved ? { threadResolved: true } : {}), comments: c.comments.filter((x) => x.replyTo === n.id).map((x) => commentJson(x)) },
        ...(n.path !== undefined ? { commentAnchor: { path: n.path, line: n.line, lineType: "ADDED", fileType: "TO", diffType: "EFFECTIVE" } } : {}),
      }));
    return [...reviews, ...comments].sort((a, b) => b.createdDate - a.createdDate);
  };

  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const href = String(input);
    const url = new URL(href);
    const method = init.method ?? "GET";
    const headers = (init.headers ?? {}) as Record<string, string>;
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const q = url.searchParams;
    if (!href.startsWith(`${DC_WEB}/rest/`)) return error(500, "", "wrong host");
    if (headers.authorization !== `Bearer ${DC_TOKEN}`) return error(401, "com.atlassian.bitbucket.AuthorisationException", "Authentication failed");
    const path = url.pathname.slice(new URL(DC_WEB).pathname.length);

    let r: RegExpExecArray | null;
    if ((r = /^\/rest\/build-status\/latest\/commits\/([0-9a-f]+)$/.exec(path))) return paged(builds(undefined, r[1]!), q);
    if ((r = /^\/rest\/required-builds\/latest\/projects\/([^/]+)\/repos\/([^/]+)\/conditions$/.exec(path))) {
      const repo = host.find(`${decodeURIComponent(r[1]!)}/${decodeURIComponent(r[2]!)}`);
      if (!repo) return error(404, "com.atlassian.bitbucket.repository.NoSuchRepositoryException", `Repository ${r[2]} does not exist.`);
      return paged(
        [...repo.required].map(([branch, keys], i) => ({ id: i + 1, buildParentKeys: keys, refMatcher: { id: `refs/heads/${branch}`, displayId: branch, type: { id: "BRANCH", name: "Branch" } } })),
        q,
      );
    }
    if ((r = /^\/rest\/branch-utils\/latest\/projects\/([^/]+)\/repos\/([^/]+)\/branches$/.exec(path)) && method === "DELETE") {
      const repo = host.find(`${decodeURIComponent(r[1]!)}/${decodeURIComponent(r[2]!)}`);
      if (!repo) return error(404, "com.atlassian.bitbucket.repository.NoSuchRepositoryException", `Repository ${r[2]} does not exist.`);
      repo.branches.delete(String(body.name).replace(/^refs\/heads\//, ""));
      return new Response(null, { status: 204 });
    }
    const api = path.replace(/^\/rest\/api\/latest/, "");
    if (api === "/application-properties") return json({ version: "9.4.0", buildNumber: "9004000", displayName: "Bitbucket" });
    if ((r = /^\/users\/([^/]+)$/.exec(api))) return json(userOf(decodeURIComponent(r[1]!)));
    if (api === "/repos") return paged([...host.repos.values()].map((x) => ({ slug: x.path.split("/")[1], project: { key: x.path.split("/")[0] } })), q);

    const m = /^\/projects\/([^/]+)\/repos\/([^/]+)(\/.*)?$/.exec(api);
    if (!m) return error(404, "", "Not found");
    const repo = host.find(`${decodeURIComponent(m[1]!)}/${decodeURIComponent(m[2]!)}`);
    if (!repo) return error(404, "com.atlassian.bitbucket.repository.NoSuchRepositoryException", `Repository ${m[2]} does not exist.`);
    const rest = m[3] ?? "";

    if (rest === "/branches") {
      const text = (q.get("filterText") ?? "").toLowerCase();
      return paged([...repo.branches].filter(([name]) => name.toLowerCase().includes(text)).map(([name, sha]) => ({ id: `refs/heads/${name}`, displayId: name, latestCommit: sha })), q);
    }
    if (rest === "/default-branch") return json({ id: `refs/heads/${repo.defaultBranch}`, displayId: repo.defaultBranch, latestCommit: repo.branches.get(repo.defaultBranch) });
    if (rest === "/pull-requests" && method === "POST") {
      const head = String(obj(body.fromRef).id).replace(/^refs\/heads\//, "");
      const base = String(obj(body.toRef).id).replace(/^refs\/heads\//, "");
      if (!repo.branches.has(head)) return error(404, "com.atlassian.bitbucket.repository.NoSuchRefException", `Repository ${repo.path} does not contain ref ${head}.`);
      const open = repo.duplicate(head, base);
      if (open) {
        return json({ errors: [{ context: null, message: "Only one pull request may be open for a given source and target branch", exceptionName: "com.atlassian.bitbucket.pull.DuplicatePullRequestException", existingPullRequest: prJson(repo, open) }] }, 409);
      }
      return json(prJson(repo, repo.open({ title: String(body.title), body: String(body.description ?? ""), head, base, draft: body.draft === true })), 201);
    }
    if (rest === "/pull-requests") {
      const at = q.get("at");
      const list = repo.changes.filter((c) => (!at || `refs/heads/${c.head}` === at) && (q.get("state") !== "OPEN" || c.state === "open"));
      return paged(list.map((c) => prJson(repo, c)), q);
    }
    if ((r = /^\/pull-requests\/(\d+)(\.diff|\/.*)?$/.exec(rest))) {
      const c = repo.change(Number(r[1]));
      if (!c) return error(404, "com.atlassian.bitbucket.pull.NoSuchPullRequestException", "No such pull request");
      const sub = r[2] ?? "";
      const version = versions.get(c) ?? 0;
      const stale = () => error(409, "com.atlassian.bitbucket.pull.PullRequestOutOfDateException", "The pull request has been updated since you last saw it");
      if (sub === "" && method === "PUT") {
        if (body.version !== version) return stale();
        const base = obj(body.toRef).id;
        if (typeof base === "string") c.base = base.replace(/^refs\/heads\//, "");
        // Like Data Center, an update without a description clears it.
        c.body = typeof body.description === "string" ? body.description : "";
        if (typeof body.draft === "boolean") c.draft = body.draft;
        versions.set(c, version + 1);
        return json(prJson(repo, c));
      }
      if (sub === "") return json(prJson(repo, c));
      if (sub === "/merge") {
        const conflicted = repo.conflicts(c).length > 0;
        return json({ canMerge: !conflicted && !c.draft, conflicted, outcome: conflicted ? "CONFLICTED" : "CLEAN", vetoes: [] });
      }
      // Data Center writes git's `a/` and `b/` path prefixes as `src://` and `dst://`.
      if (sub === ".diff") return new Response(repo.diff(c).map((f) => dcPrefixes(f.unified)).join(""), { status: 200 });
      if (sub === "/decline" && method === "POST") {
        if (Number(q.get("version")) !== version) return stale();
        repo.close(c);
        versions.set(c, version + 1);
        return json(prJson(repo, c));
      }
      if (sub === "/activities") return paged(activities(c), q);
      if (sub === "/participants" && method === "POST") {
        const name = String(obj(body.user).name);
        if (!host.users.includes(name)) return error(404, "com.atlassian.bitbucket.user.NoSuchUserException", `No such user: ${name}`);
        if (!c.reviewers.includes(name)) c.reviewers.push(name);
        return json({ user: person(name), role: "REVIEWER", approved: false, status: "UNAPPROVED" });
      }
      if ((r = /^\/participants\/([^/]+)$/.exec(sub)) && method === "PUT") {
        if (decodeURIComponent(r[1]!) === host.me) return error(409, "com.atlassian.bitbucket.pull.InvalidPullRequestParticipantException", "The author of a pull request cannot be a reviewer");
        return json({});
      }
      if (sub === "/comments" && method === "POST") {
        const anchor = obj(body.anchor);
        const parent = obj(body.parent).id;
        const answered = c.comments.find((n) => n.id === parent);
        if (parent !== undefined && !answered) return error(404, "com.atlassian.bitbucket.comment.NoSuchCommentException", `Comment ${String(parent)} does not exist`);
        // The model keeps a thread flat: an answer to a reply is filed under the thread's first comment.
        const comment = { id: host.nextId(), by: host.me, body: String(body.text), path: typeof anchor.path === "string" ? anchor.path : undefined, line: typeof anchor.line === "number" ? anchor.line : undefined, ...(answered ? { replyTo: answered.replyTo ?? answered.id } : {}) };
        c.comments.push(comment);
        commentTimes.set(comment.id, host.tick());
        return json(commentJson(comment), 201);
      }
      if ((r = /^\/comments\/(\d+)$/.exec(sub)) && method === "DELETE") {
        const id = Number(r[1]);
        c.comments = c.comments.filter((n) => n.id !== id);
        return new Response(null, { status: 204 });
      }
      return error(404, "", "Not found");
    }
    if (rest === "/commits") {
      const until = (q.get("until") ?? repo.defaultBranch).replace(/^refs\/heads\//, "");
      if (!repo.resolve(until)) return error(404, "com.atlassian.bitbucket.commit.NoSuchCommitException", `Commit '${until}' does not exist in repository '${repo.path}'.`);
      return paged(repo.history(until).map((x) => ({ id: x.sha })), q);
    }
    if ((r = /^\/browse(?:\/(.*))?$/.exec(rest))) {
      const commit = repo.resolve((q.get("at") ?? repo.defaultBranch).replace(/^refs\/heads\//, ""));
      const dir = decodeURIComponent(r[1] ?? "");
      const below = commit ? [...commit.files.keys()].filter((p) => !dir || p.startsWith(`${dir}/`)) : [];
      if (!commit || (dir && below.length === 0)) return error(404, "com.atlassian.bitbucket.content.NoSuchPathException", `The path "${dir}" does not exist at revision "${q.get("at")}"`);
      const depth = dir ? dir.split("/").length : 0;
      const children = new Map<string, { type: string; path: { name: string; toString: string } }>();
      for (const p of below) {
        const parts = p.split("/");
        children.set(parts[depth]!, { type: parts.length === depth + 1 ? "FILE" : "DIRECTORY", path: { name: parts[depth]!, toString: parts[depth]! } });
      }
      return json({ path: { toString: dir }, children: { values: [...children.values()], isLastPage: true } });
    }
    if ((r = /^\/raw\/(.+)$/.exec(rest))) {
      const content = repo.resolve((q.get("at") ?? repo.defaultBranch).replace(/^refs\/heads\//, ""))?.files.get(decodeURIComponent(r[1]!));
      return content === undefined ? error(404, "com.atlassian.bitbucket.content.NoSuchPathException", "No such path") : new Response(content, { status: 200, headers: { "content-length": String(Buffer.byteLength(content)) } });
    }
    if (rest === "/files") {
      const commit = repo.resolve((q.get("at") ?? repo.defaultBranch).replace(/^refs\/heads\//, ""));
      return commit ? paged([...commit.files.keys()].sort(), q) : error(404, "com.atlassian.bitbucket.commit.NoSuchCommitException", "No such commit");
    }
    if (rest === "/archive") {
      const commit = repo.resolve(q.get("at") ?? "");
      if (!commit) return error(404, "com.atlassian.bitbucket.commit.NoSuchCommitException", "No such commit");
      // Data Center adds no directory of its own; the adapter asks for one with `prefix`.
      const prefix = (q.get("prefix") ?? "").replace(/\/$/, "");
      if (!prefix) return error(400, "", "the stand-in only serves archives with a prefix");
      return new Response(tarGz(prefix, commit.files) as unknown as ConstructorParameters<typeof Response>[0], { status: 200 });
    }
    return error(404, "", "Not found");
  }) as typeof fetch;
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});

/** A unified diff as Data Center prints it: `src://` and `dst://` where git prints `a/` and `b/`. */
export function dcPrefixes(unified: string): string {
  return unified
    .replace(/^diff --git a\/(.*) b\/(.*)$/gm, "diff --git src://$1 dst://$2")
    .replace(/^--- a\//gm, "--- src://")
    .replace(/^\+\+\+ b\//gm, "+++ dst://");
}
