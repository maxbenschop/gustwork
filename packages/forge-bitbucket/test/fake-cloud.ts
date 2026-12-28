import { tarGz, type FakeChange, type FakeHost, type FakeRepo } from "@gustwork/forge-conformance";

export const CLOUD_WEB = "https://bitbucket.test";
export const CLOUD_API = "https://api.bitbucket.test/2.0";
export const CLOUD_TOKEN = "bb-cloud-token";

/** What a repository, project or workspace access token made as the docs say can do. */
export const TOKEN_SCOPES = ["repository:write", "pullrequest:write", "webhook"] as const;

/**
 * Bitbucket Cloud's REST API 2.0 over the in-memory host, as far as the adapter uses it,
 * written from Atlassian's API reference. Like the real one it hands out 12-character commit
 * hashes on pull requests and their activity, answers 404 for a repository the token can't see,
 * accepts an inline comment at any path (checking the diff is the adapter's job), refuses a
 * change request on the token's own pull request, and serves no ref for a pull request's head.
 * Repositories are listed by workspace only, issues are gone, and an access token can never read
 * who has which permission. `scopes` are the token's; with `account` it may read who it is.
 */
export function fakeBitbucketCloud(host: FakeHost, { scopes = [...TOKEN_SCOPES, "account"] }: { scopes?: readonly string[] } = {}): typeof fetch {
  const me = { uuid: "{0000-bot}", account_id: "bot", nickname: host.me, display_name: "Gustwork", type: "app_user" };
  const person = (name: string) => ({ uuid: `{${name}}`, account_id: name, nickname: name, display_name: name, type: "user" });
  const authorOf = (name: string) => (name === host.me ? me : person(name));
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  const error = (status: number, message: string, detail?: unknown) => json({ type: "error", error: { message, ...(detail ? { detail } : {}) } }, status);
  /** The answer when the token lacks one of the scopes `needed`, or undefined. Writing includes reading. */
  const denied = (...needed: string[]) => {
    const missing = needed.filter((s) => !scopes.some((have) => have === s || have === `${s}:write`));
    if (!missing.length) return undefined;
    const res = error(403, "Your credentials lack one or more required privilege scopes.", { granted: scopes, required: missing });
    res.headers.set("x-oauth-scopes", scopes.join(", "));
    return res;
  };
  const hooks = new Map<string, { uuid: string; url: string; events: string[] }[]>();
  const iso = (d: Date | undefined | null) => (d ? d.toISOString() : null);
  const short = (sha: string) => sha.slice(0, 12);
  const page = (values: unknown[]) => json({ values, pagelen: values.length, page: 1 });

  const prJson = (repo: FakeRepo, c: FakeChange) => {
    // Participants: each person's latest decisive review.
    const latest = new Map<string, FakeChange["reviews"][number]>();
    for (const r of c.reviews) if (r.state !== "commented") latest.set(r.by, r);
    return {
      id: c.number,
      title: c.title,
      description: c.body,
      state: c.state === "open" ? "OPEN" : c.state === "merged" ? "MERGED" : "DECLINED",
      draft: c.draft,
      links: { html: { href: `${CLOUD_WEB}/${repo.path}/pull-requests/${c.number}` } },
      author: me,
      source: { branch: { name: c.head }, commit: { hash: short(c.headSha) }, repository: { full_name: repo.path } },
      destination: { branch: { name: c.base }, commit: { hash: short(repo.branches.get(c.base) ?? "") }, repository: { full_name: repo.path } },
      merge_commit: c.mergeSha ? { hash: short(c.mergeSha) } : null,
      reviewers: c.reviewers.map(person),
      participants: [
        ...[...latest].map(([by, r]) => ({ user: person(by), role: "REVIEWER", approved: r.state === "approved", state: r.state === "approved" ? "approved" : "changes_requested", participated_on: iso(r.at) })),
        // Asked, and no verdict yet.
        ...c.reviewers.filter((by) => !latest.has(by)).map((by) => ({ user: person(by), role: "REVIEWER", approved: false, state: null, participated_on: null })),
      ],
      comment_count: c.comments.length,
      updated_on: iso(c.closedAt ?? repo.commits.get(c.headSha)!.at),
    };
  };

  const statuses = (repo: FakeRepo, sha: string) =>
    (repo.checks.get(sha) ?? []).map((c) => ({
      key: c.name,
      name: c.name,
      state: c.state === "passed" ? "SUCCESSFUL" : c.state === "failed" ? "FAILED" : "INPROGRESS",
      description: c.log || null,
      created_on: iso(c.startedAt),
      updated_on: iso(c.finishedAt ?? c.startedAt),
    }));

  /** The pull request's history, newest first: pushes, reviews and other people's comments. */
  const activity = (repo: FakeRepo, c: FakeChange) => {
    const base = repo.mergeBase(c)?.sha;
    const pushes = [];
    for (const commit of repo.history(c.headSha)) {
      if (commit.sha === base) break;
      pushes.push({ at: commit.at, entry: { update: { date: iso(commit.at), state: "OPEN", source: { commit: { hash: short(commit.sha) } } } } });
    }
    const reviews = c.reviews
      .filter((r) => r.state !== "commented")
      .map((r) => ({ at: r.at, entry: r.state === "approved" ? { approval: { date: iso(r.at), user: person(r.by) } } : { changes_requested: { date: iso(r.at), user: person(r.by) } } }));
    const comments = c.comments
      .filter((n) => n.by !== host.me)
      .map((n) => ({ at: new Date(n.id * 1000), entry: { comment: { created_on: new Date(n.id * 1000).toISOString(), user: person(n.by), deleted: false } } }));
    return [...pushes, ...reviews, ...comments].sort((a, b) => b.at.getTime() - a.at.getTime()).map((x) => x.entry);
  };

  /** The first comment of the thread comment `id` is in. */
  const threadOf = (c: FakeChange, id: number) => c.comments.find((n) => n.id === id)?.replyTo ?? id;

  /** A comment as the flat listing gives it: a reply names its `parent` and repeats the thread's place in the diff. */
  const commentJson = (c: FakeChange, n: FakeChange["comments"][number]) => {
    const first = n.replyTo === undefined ? n : (c.comments.find((x) => x.id === n.replyTo) ?? n);
    return {
      id: n.id,
      content: { raw: n.body },
      user: authorOf(n.by),
      created_on: new Date(n.id * 1000).toISOString(),
      deleted: false,
      pending: false,
      ...(n.replyTo !== undefined ? { parent: { id: n.replyTo } } : {}),
      ...(first.path !== undefined ? { inline: { path: first.path, from: null, to: first.line ?? null } } : {}),
      ...(n.replyTo === undefined && n.resolved ? { resolution: { type: "comment_resolution", user: person("someone"), created_on: new Date(n.id * 1000).toISOString() } } : {}),
    };
  };

  /** A path under `/src/<commit>/`: a directory listing (trailing slash, or a directory) or a file's text. */
  function src(repo: FakeRepo, commit: string, path: string, q: URLSearchParams): Response {
    const tree = repo.commits.get(commit);
    if (!tree) return error(404, "Commit not found");
    const dir = path.replace(/\/+$/, "");
    if (!path.endsWith("/") && tree.files.has(dir)) return new Response(tree.files.get(dir)!, { status: 200, headers: { "content-length": String(Buffer.byteLength(tree.files.get(dir)!)) } });
    const below = [...tree.files.keys()].filter((p) => !dir || p.startsWith(`${dir}/`));
    if (dir && below.length === 0) return error(404, "No such file or directory");
    const depth = dir ? dir.split("/").length : 0;
    const maxDepth = Number(q.get("max_depth") ?? 1);
    const entries = new Map<string, { type: string; path: string }>();
    for (const p of below) {
      const parts = p.split("/");
      for (let i = depth + 1; i <= Math.min(parts.length, depth + maxDepth); i++) {
        const sub = parts.slice(0, i).join("/");
        entries.set(sub, { type: i === parts.length ? "commit_file" : "commit_directory", path: sub });
      }
    }
    return page([...entries.values()]);
  }

  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const href = String(input);
    const url = new URL(href);
    const method = init.method ?? "GET";
    const headers = (init.headers ?? {}) as Record<string, string>;
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const q = url.searchParams;

    // The archive bitbucket.org serves, with git's credential.
    if (href.startsWith(`${CLOUD_WEB}/`)) {
      const m = /^\/([^/]+\/[^/]+)\/get\/([0-9a-f]+)\.tar\.gz$/.exec(url.pathname);
      if (headers.authorization !== `Basic ${Buffer.from(`x-token-auth:${CLOUD_TOKEN}`).toString("base64")}`) return error(401, "Unauthorized");
      const repo = m ? host.find(m[1]!) : undefined;
      const commit = repo?.commits.get(m![2]!);
      if (!repo || !commit) return error(404, "Not found");
      return new Response(tarGz(`${repo.path.replace("/", "-")}-${short(commit.sha)}`, commit.files) as unknown as ConstructorParameters<typeof Response>[0], { status: 200 });
    }
    if (!href.startsWith(CLOUD_API)) return error(500, "wrong host");
    if (headers.authorization !== `Bearer ${CLOUD_TOKEN}`) return error(401, "Unauthorized");
    const api = url.pathname.slice(new URL(CLOUD_API).pathname.length);

    if (api === "/user") return denied("account") ?? json(me);
    if (/^\/workspaces\/[^/]+\/members$/.test(api)) return denied("account") ?? page(host.users.map((u) => ({ user: person(u) })));
    // The listing across workspaces is gone (CHANGE-2770): only a workspace's own is left.
    const workspace = /^\/repositories\/([^/]+)$/.exec(api);
    if (workspace) {
      const id = decodeURIComponent(workspace[1]!).toLowerCase();
      const repos = [...host.repos.values()].filter((r) => r.path.toLowerCase().startsWith(`${id}/`));
      if (!repos.length) return error(404, `No workspace with identifier '${id}'.`);
      const withCommit = (q.get("fields") ?? "").includes("+values.mainbranch.target.hash");
      const pagelen = Math.min(Number(q.get("pagelen") ?? 10), 100);
      const n = Number(q.get("page") ?? 1);
      const next = new URL(url);
      next.searchParams.set("page", String(n + 1));
      const values = repos.slice((n - 1) * pagelen, n * pagelen).map((r) => ({ full_name: r.path, mainbranch: { type: "branch", name: r.defaultBranch, ...(withCommit ? { target: { hash: r.branches.get(r.defaultBranch) } } : {}) } }));
      return json({ values, pagelen, page: n, size: repos.length, ...(n * pagelen < repos.length ? { next: next.href } : {}) });
    }
    if (/^\/workspaces\/[^/]+\/permissions\//.test(api)) return error(403, "Access denied. You must have admin permission for the repository.");

    const m = /^\/repositories\/([^/]+)\/([^/]+)(\/.*)?$/.exec(api);
    if (!m) return error(404, "Resource not found");
    const repo = host.find(`${decodeURIComponent(m[1]!)}/${decodeURIComponent(m[2]!)}`);
    if (!repo) return error(404, "Repository not found");
    const rest = m[3] ?? "";
    if (rest === "") return json({ full_name: repo.path, mainbranch: { type: "branch", name: repo.defaultBranch, ...((q.get("fields") ?? "").includes("+mainbranch.target.hash") ? { target: { hash: repo.branches.get(repo.defaultBranch) } } : {}) } });
    if (rest.startsWith("/permissions-config/")) return error(403, "Access denied. You must have admin permission for the repository.");
    if (/^\/issues(\/|$)/.test(rest)) return error(410, "CHANGE-3071 - Functionality has been deprecated");
    const hooked = /^\/hooks(?:\/(.+))?$/.exec(rest);
    if (hooked && method === "GET") return denied("webhook") ?? page(hooks.get(repo.path) ?? []);
    if (hooked) {
      // "This call requires the webhook scope, as well as any scope that applies to the events that the webhook subscribes to."
      const events = body.events as string[];
      const refused = denied("webhook", ...events.map((e) => (e.startsWith("issue:") ? "issue" : e.startsWith("pullrequest:") ? "pullrequest" : "repository")));
      if (refused) return refused;
      const others = (hooks.get(repo.path) ?? []).filter((h) => h.uuid !== decodeURIComponent(hooked[1] ?? ""));
      const hook = { uuid: hooked[1] ? decodeURIComponent(hooked[1]) : `{hook-${host.nextId()}}`, url: String(body.url), events };
      hooks.set(repo.path, [...others, hook]);
      return json(hook, hooked[1] ? 200 : 201);
    }

    let r: RegExpExecArray | null;
    if (rest === "/pullrequests" && method === "POST") {
      const head = String(obj(obj(body.source).branch).name);
      const base = String(obj(obj(body.destination).branch).name);
      if (!repo.branches.has(head)) return error(400, `Source branch "${head}" not found`);
      // The API reference doesn't say what a second pull request for the same branches gets. The stand-in
      // gives the answer least like a refusal, so the adapter can't lean on one: it edits the open one.
      const open = repo.duplicate(head, base);
      if (open) {
        open.title = String(body.title);
        open.body = String(body.description ?? "");
        return json(prJson(repo, open), 201);
      }
      return json(prJson(repo, repo.open({ title: String(body.title), body: String(body.description ?? ""), head, base, draft: body.draft === true })), 201);
    }
    if (rest === "/pullrequests") {
      const branch = /source\.branch\.name="((?:[^"\\]|\\.)*)"/.exec(q.get("q") ?? "")?.[1]?.replace(/\\(.)/g, "$1");
      const open = /state="OPEN"/.test(q.get("q") ?? "");
      return page(repo.changes.filter((c) => (!branch || c.head === branch) && (!open || c.state === "open")).map((c) => prJson(repo, c)));
    }
    if ((r = /^\/pullrequests\/(\d+)(\/.*)?$/.exec(rest))) {
      const c = repo.change(Number(r[1]));
      if (!c) return error(404, "Pull request not found");
      const sub = r[2] ?? "";
      if (sub === "" && method === "PUT") {
        const base = obj(obj(body.destination).branch).name;
        if (typeof base === "string") c.base = base;
        if (typeof body.draft === "boolean") c.draft = body.draft;
        // The reviewers given are the whole list.
        if (Array.isArray(body.reviewers)) {
          const uuids = (body.reviewers as { uuid?: string }[]).map((u) => u.uuid);
          if (uuids.some((u) => !host.users.some((name) => person(name).uuid === u))) return error(400, "reviewers: Malformed reviewers list");
          c.reviewers = host.users.filter((name) => uuids.includes(person(name).uuid));
        }
        return json(prJson(repo, c));
      }
      if (sub === "") return json(prJson(repo, c));
      if (sub === "/decline" && method === "POST") {
        repo.close(c);
        return json(prJson(repo, c));
      }
      if (sub === "/diff") return new Response(repo.diff(c).map((f) => f.unified).join(""), { status: 200 });
      if (sub === "/diffstat") return page(repo.diff(c).map((f) => ({ status: repo.conflicts(c).includes(f.path) ? "merge conflict" : f.status, lines_added: f.additions, lines_removed: f.deletions, new: { path: f.path } })));
      if (sub === "/activity") return page(activity(repo, c));
      if (sub === "/request-changes" && method === "POST") return error(400, "You can't request changes on your own pull request.");
      if (sub === "/comments" && method === "POST") {
        const inline = obj(body.inline);
        const parent = obj(body.parent).id;
        if (parent !== undefined && !c.comments.some((n) => n.id === parent)) return error(404, "Parent comment not found");
        // The model keeps a thread flat: an answer to a reply is filed under the thread's first comment.
        const first = typeof parent === "number" ? threadOf(c, parent) : undefined;
        const comment = { id: host.nextId(), by: host.me, body: String(obj(body.content).raw), path: typeof inline.path === "string" ? inline.path : undefined, line: typeof inline.to === "number" ? inline.to : undefined, ...(first !== undefined ? { replyTo: first } : {}) };
        c.comments.push(comment);
        return json(commentJson(c, comment), 201);
      }
      if ((r = /^\/comments\/(\d+)\/resolve$/.exec(sub)) && method === "POST") {
        const first = c.comments.find((n) => n.id === Number(r![1]) && n.replyTo === undefined);
        if (!first) return error(404, "Comment not found");
        if (first.resolved) return error(409, "This comment thread is already resolved");
        first.resolved = true;
        return json({ type: "comment_resolution" });
      }
      if (sub === "/comments") return page(c.comments.map((n) => commentJson(c, n)));
      if ((r = /^\/comments\/(\d+)$/.exec(sub)) && method === "DELETE") {
        const id = Number(r[1]);
        c.comments = c.comments.filter((n) => n.id !== id);
        return new Response(null, { status: 204 });
      }
      return error(404, "Resource not found");
    }
    if ((r = /^\/commit\/([0-9a-f]+)\/statuses$/.exec(rest))) {
      // Paged like Bitbucket Cloud: `pagelen` at a time (10 unless asked, 100 at most), the next page's address in `next`.
      const all = statuses(repo, r[1]!);
      const pagelen = Math.min(Number(q.get("pagelen") ?? 10), 100);
      const n = Number(q.get("page") ?? 1);
      const next = new URL(url);
      next.searchParams.set("page", String(n + 1));
      return json({ values: all.slice((n - 1) * pagelen, n * pagelen), pagelen, page: n, size: all.length, ...(n * pagelen < all.length ? { next: next.href } : {}) });
    }
    if ((r = /^\/commit\/([^/]+)$/.exec(rest))) {
      const ref = decodeURIComponent(r[1]!);
      const commit = repo.resolve(ref) ?? [...repo.commits.values()].find((x) => ref.length >= 7 && x.sha.startsWith(ref));
      return commit ? json({ hash: commit.sha }) : error(404, "Commit not found");
    }
    if ((r = /^\/commits\/(.+)$/.exec(rest))) {
      const n = Number(q.get("pagelen") ?? 30);
      return page(repo.history(decodeURIComponent(r[1]!)).slice(0, n).map((x) => ({ hash: x.sha })));
    }
    if (rest === "/refs/branches") {
      // `name ~ "text"`: contains, ignoring case.
      const text = (/^name ~ "(.*)"$/.exec(q.get("q") ?? "")?.[1] ?? "").toLowerCase();
      return page([...repo.branches].filter(([name]) => name.toLowerCase().includes(text)).slice(0, Number(q.get("pagelen") ?? 10)).map(([name, sha]) => ({ name, target: { hash: sha } })));
    }
    if ((r = /^\/refs\/branches\/(.+)$/.exec(rest))) {
      const name = decodeURIComponent(r[1]!);
      if (method === "DELETE") return repo.branches.delete(name) ? new Response(null, { status: 204 }) : error(404, `Branch "${name}" not found`);
      const sha = repo.branches.get(name);
      return sha ? json({ name, target: { hash: sha } }) : error(404, `Branch "${name}" not found`);
    }
    if ((r = /^\/src\/([0-9a-f]{40})\/(.*)$/.exec(rest))) return src(repo, r[1]!, decodeURIComponent(r[2]!), q);
    return error(404, "Resource not found");
  }) as typeof fetch;
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
