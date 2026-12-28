import { createHash } from "node:crypto";
import type { FakeChange, FakeHost, FakeRepo, ForgeWorld } from "@gustwork/forge-conformance";
import { writeZip } from "../src/zip";

/** The personal access token the stand-in accepts. */
export const FAKE_PAT = "pat-fake";

/** An identity's id in the stand-in: derived from the name, as Azure DevOps' are GUIDs. */
export const idOf = (name: string) => `id-${name}`;

const notFound = (code: string, what: string) => json({ $id: "1", message: `${code}: ${what}`, typeKey: "GitItemNotFoundException" }, 404);
const json = (data: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });
const iso = (d: Date | undefined | null) => (d ? d.toISOString() : null);
const list = (value: unknown[]) => json({ count: value.length, value });
/** Thread statuses as Azure DevOps answers them, by the number it also takes. */
const STATUS = ["unknown", "active", "fixed", "wontFix", "closed", "byDesign", "pending"];

/**
 * Azure DevOps' REST API (7.1) over the in-memory host, as far as the adapter uses it:
 * repositories, pull requests with their iterations, threads (with their replies and statuses) and reviewer votes, commit
 * statuses, items (folders, raw files and zips) and refs. Repositories are
 * "organization/project/repository". Like Azure DevOps, it answers 404 TF401019 for a
 * repository the credential can't see, accepts a comment thread on any file path, and serves
 * a pull request's `refs/pull/<n>/merge` only while it is active (see `azureRefs`).
 */
export function fakeAzureDevOps(host: FakeHost, web = "https://dev.azure.test"): typeof fetch {
  /** Gustwork's own votes, which `FakeChange.reviews` (other people's) doesn't hold. */
  const myVotes = new Map<FakeChange, { vote: number; at: Date }>();
  /** Threads' statuses, by comment id. */
  const threadStatus = new Map<number, number>();
  const me = idOf(host.me);

  const repoJson = (repo: FakeRepo) => {
    const [, project, name] = repo.path.split("/");
    return { id: `repo-${repo.path}`, name, project: { id: `project-${project}`, name: project }, defaultBranch: `refs/heads/${repo.defaultBranch}`, remoteUrl: `${web}/${repo.path.replace(/\/([^/]+)$/, "/_git/$1")}` };
  };

  const votes = (c: FakeChange) => {
    const latest = new Map<string, number>();
    for (const r of c.reviews) if (r.state !== "commented") latest.set(r.by, r.state === "approved" ? 10 : -10);
    return latest;
  };

  const prJson = (repo: FakeRepo, c: FakeChange) => ({
    pullRequestId: c.number,
    title: c.title,
    description: c.body,
    status: c.state === "open" ? "active" : c.state === "closed" ? "abandoned" : "completed",
    isDraft: c.draft,
    sourceRefName: `refs/heads/${c.head}`,
    targetRefName: `refs/heads/${c.base}`,
    createdBy: { id: me, uniqueName: host.me },
    creationDate: iso(repo.commits.get(c.headSha)?.at),
    closedDate: c.state === "open" ? null : iso(c.closedAt ?? c.mergedAt),
    lastMergeSourceCommit: { commitId: c.headSha },
    lastMergeTargetCommit: { commitId: repo.branches.get(c.base) ?? "" },
    lastMergeCommit: c.mergeSha ? { commitId: c.mergeSha } : null,
    mergeStatus: repo.conflicts(c).length ? "conflicts" : "succeeded",
    labels: c.labels.map((name) => ({ id: `tag-${name}`, name, active: true })),
    reviewers: [
      ...[...votes(c)].map(([name, vote]) => ({ id: idOf(name), uniqueName: name, displayName: name, vote })),
      // Asked, and no vote yet.
      ...c.reviewers.filter((name) => !votes(c).has(name)).map((name) => ({ id: idOf(name), uniqueName: name, displayName: name, vote: 0 })),
      ...(myVotes.has(c) ? [{ id: me, uniqueName: host.me, vote: myVotes.get(c)!.vote }] : []),
    ],
  });

  /** One iteration per commit pushed to the change, oldest first. */
  const iterations = (repo: FakeRepo, c: FakeChange) => {
    const base = repo.mergeBase(c);
    const commits = repo.history(c.headSha);
    const own = commits.slice(0, base ? commits.findIndex((x) => x.sha === base.sha) : commits.length).reverse();
    return own.map((commit, i) => ({ id: i + 1, createdDate: iso(commit.at), sourceRefCommit: { commitId: commit.sha }, commonRefCommit: { commitId: base?.sha ?? "" }, targetRefCommit: { commitId: base?.sha ?? "" } }));
  };

  const changes = (repo: FakeRepo, c: FakeChange, iteration: number) => {
    const it = iterations(repo, c)[iteration - 1];
    const before = repo.mergeBase(c)?.files ?? new Map<string, string>();
    const after = it ? repo.commits.get(it.sourceRefCommit.commitId)!.files : new Map<string, string>();
    const paths = [...new Set([...before.keys(), ...after.keys()])].sort().filter((p) => before.get(p) !== after.get(p));
    return paths.map((p, i) => ({ changeTrackingId: i + 1, changeType: !before.has(p) ? "add" : !after.has(p) ? "delete" : "edit", item: { path: `/${p}`, gitObjectType: "blob" } }));
  };

  const threads = (c: FakeChange) => [
    // A vote names who cast it by a key into the thread's own `identities`, not by their id (gustwork#396).
    ...[
      ...c.reviews.filter((r) => r.state !== "commented").map((r) => ({ by: r.by, vote: r.state === "approved" ? 10 : -10, at: r.at })),
      ...(myVotes.has(c) ? [{ by: host.me, ...myVotes.get(c)! }] : []),
    ].map((v, i) => ({
      id: 900_000 + i,
      publishedDate: iso(v.at),
      properties: { CodeReviewThreadType: { $value: "VoteUpdate" }, CodeReviewVotedByInitiatorIdentity: { $value: "1" }, CodeReviewVotedByIdentity: { $value: "1" }, CodeReviewVoteResult: { $value: String(v.vote) } },
      identities: { "1": { id: idOf(v.by), uniqueName: v.by, displayName: v.by } },
      comments: [{ id: 1, commentType: "system", content: `${v.by} voted ${v.vote}`, author: { id: idOf(v.by) }, publishedDate: iso(v.at) }],
    })),
    // A comment that answers none starts a thread; its answers follow it, numbered from 2 as Azure DevOps numbers them.
    ...c.comments
      .filter((m) => m.replyTo === undefined)
      .map((m) => ({
        id: m.id,
        status: STATUS[m.resolved ? 2 : (threadStatus.get(m.id) ?? 1)] ?? "active",
        publishedDate: iso(host.tick()),
        threadContext: m.path ? { filePath: `/${m.path}`, rightFileStart: { line: m.startLine ?? m.line, offset: 1 }, rightFileEnd: { line: m.line, offset: 1 } } : null,
        comments: [m, ...c.comments.filter((r) => r.replyTo === m.id)].map((k, i) => ({
          id: i + 1,
          parentCommentId: i ? 1 : 0,
          commentType: "text",
          content: k.body,
          author: { id: idOf(k.by), uniqueName: k.by },
          publishedDate: iso(host.tick()),
        })),
      })),
  ];

  const items = (repo: FakeRepo, q: URLSearchParams): Response => {
    const commit = repo.resolve(q.get("versionDescriptor.version") ?? repo.defaultBranch);
    if (!commit) return notFound("TF401175", `The version descriptor <Branch: ${q.get("versionDescriptor.version")}> could not be resolved to a version commit.`);
    if (q.get("$format") === "zip") return new Response(writeZip(commit.files) as unknown as ConstructorParameters<typeof Response>[0], { status: 200, headers: { "content-type": "application/zip" } });
    const path = q.get("path");
    if (path) {
      const content = commit.files.get(path.replace(/^\//, ""));
      return content === undefined ? notFound("TF401174", `The item '${path}' could not be found in the repository.`) : new Response(content, { status: 200, headers: { "content-type": "application/octet-stream", "content-length": String(Buffer.byteLength(content)) } });
    }
    const scope = (q.get("scopePath") ?? "/").replace(/\/+$/, "");
    const files = [...commit.files.keys()].filter((p) => !scope || p.startsWith(`${scope.slice(1)}/`));
    if (scope && files.length === 0) return notFound("TF401174", `The item '${scope}' could not be found in the repository.`);
    const depth = scope ? scope.split("/").length - 1 : 0;
    const full = q.get("recursionLevel") === "Full";
    const out = new Map<string, { path: string; isFolder: boolean; gitObjectType: string }>();
    out.set(scope || "/", { path: scope || "/", isFolder: true, gitObjectType: "tree" });
    for (const p of files) {
      const parts = p.split("/");
      for (let i = depth + 1; i <= (full ? parts.length : depth + 1); i++) {
        const sub = `/${parts.slice(0, i).join("/")}`;
        const folder = i < parts.length;
        out.set(sub, { path: sub, isFolder: folder, gitObjectType: folder ? "tree" : "blob" });
      }
    }
    return list([...out.values()]);
  };

  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (!String(input).startsWith(web)) return json({ message: "wrong host" }, 500);
    if ((init.headers as Record<string, string> | undefined)?.authorization !== `Basic ${Buffer.from(`:${FAKE_PAT}`).toString("base64")}`) return new Response("<html>Sign in</html>", { status: 203, headers: { "content-type": "text/html" } });
    if (!url.searchParams.get("api-version") && !url.pathname.endsWith("/_apis/connectionData")) return json({ message: "VS800006: No api-version was supplied" }, 400);
    const parts = url.pathname.slice(new URL(web).pathname.replace(/\/$/, "").length).split("/").filter(Boolean).map(decodeURIComponent);
    const q = url.searchParams;
    const [org] = parts;

    if (parts[1] === "_apis" && parts[2] === "connectionData") return json({ authenticatedUser: { id: me, providerDisplayName: host.me } });
    if (parts[1] === "_apis" && parts[2] === "identities") {
      const wanted = (q.get("filterValue") ?? "").toLowerCase();
      return list(host.users.filter((u) => u.toLowerCase() === wanted).map((u) => ({ id: idOf(u), providerDisplayName: u, properties: { Account: { $value: u } } })));
    }
    if (parts[1] === "_apis" && parts[2] === "git" && parts[3] === "repositories" && parts.length === 4) {
      return list([...host.repos.values()].filter((r) => r.path.split("/")[0]!.toLowerCase() === org!.toLowerCase()).map(repoJson));
    }
    if (parts[2] === "_apis" && parts[3] === "build") return list([]);
    if (parts[2] === "_apis" && parts[3] === "policy" && parts[4] === "configurations") {
      // Each required check is a status policy on its branch: "Require a status from a service", not optional.
      const inProject = [...host.repos.values()].filter((r) => r.path.toLowerCase().startsWith(`${org}/${parts[1]}/`.toLowerCase()));
      return list(
        inProject.flatMap((r) =>
          [...r.required].flatMap(([branch, names]) =>
            names.map((name, i) => ({
              id: i + 1,
              isEnabled: true,
              isBlocking: true,
              isDeleted: false,
              type: { id: "cbdc66da-9728-4af8-aada-9a5a32e4a226", displayName: "Status" },
              settings: { statusName: name, statusGenre: null, scope: [{ repositoryId: repoJson(r).id, refName: `refs/heads/${branch}`, matchKind: "Exact" }] },
            })),
          ),
        ),
      );
    }
    if (parts[2] !== "_apis" || parts[3] !== "git" || parts[4] !== "repositories" || !parts[5]) return json({ message: "not found" }, 404);
    const repo = host.find(`${org}/${parts[1]}/${parts[5]}`);
    if (!repo) return notFound("TF401019", `The Git repository with name or identifier ${parts[5]} does not exist or you do not have permissions for the operation you are attempting.`);
    const rest = parts.slice(6);

    if (rest.length === 0) return json(repoJson(repo));
    if (rest[0] === "items") return items(repo, q);
    if (rest[0] === "refs" && method === "POST") {
      const updates = body as unknown as { name: string; oldObjectId: string; newObjectId: string }[];
      return list(
        updates.map((u) => {
          const name = u.name.replace(/^refs\/heads\//, "");
          const ok = /^0+$/.test(u.newObjectId) && repo.branches.get(name) === u.oldObjectId && repo.branches.delete(name);
          return { name: u.name, success: ok, updateStatus: ok ? "succeeded" : "staleOldObjectId" };
        }),
      );
    }
    if (rest[0] === "refs") {
      const filter = q.get("filter") ?? "";
      return list([...repo.branches].filter(([name]) => `heads/${name}`.startsWith(filter)).map(([name, sha]) => ({ name: `refs/heads/${name}`, objectId: sha })));
    }
    if (rest[0] === "commits" && rest.length === 1) {
      const ref = q.get("searchCriteria.itemVersion.version") ?? repo.defaultBranch;
      return list(repo.history(ref).slice(0, Number(q.get("searchCriteria.$top") ?? 100)).map((c) => ({ commitId: c.sha })));
    }
    if (rest[0] === "commits" && rest[2] === "statuses") {
      // As many as asked for with `top`, from `skip` on.
      const skip = Number(q.get("skip") ?? 0);
      const checks = (repo.checks.get(rest[1]!) ?? []).slice(skip, skip + Number(q.get("top") ?? 1000));
      return list(checks.map((c) => ({ id: c.id, state: c.state === "passed" ? "succeeded" : c.state === "failed" ? "failed" : "pending", description: c.log || null, context: { name: c.name, genre: null }, creationDate: iso(c.startedAt), updatedDate: iso(c.finishedAt ?? c.startedAt) })));
    }
    if (rest[0] !== "pullrequests") return json({ message: "not found" }, 404);

    if (rest.length === 1 && method === "POST") {
      const head = String(body.sourceRefName).replace(/^refs\/heads\//, "");
      if (!repo.branches.has(head)) return json({ message: `TF401398: The pull request cannot be activated because the source and/or the target branch no longer exists` }, 400);
      if (String(body.description ?? "").length > 4000) return json({ message: "TF401402: description too long" }, 400);
      if (repo.duplicate(head, String(body.targetRefName).replace(/^refs\/heads\//, ""))) {
        return json({ $id: "1", message: "TF401179: An active pull request for the source and target branch already exists.", typeKey: "GitPullRequestExistsException" }, 409);
      }
      const c = repo.open({ title: String(body.title), body: String(body.description ?? ""), head, base: String(body.targetRefName).replace(/^refs\/heads\//, ""), draft: body.isDraft === true });
      c.labels = ((body.labels ?? []) as { name: string }[]).map((l) => l.name);
      return json(prJson(repo, c), 201);
    }
    if (rest.length === 1) {
      const source = q.get("searchCriteria.sourceRefName");
      const status = q.get("searchCriteria.status");
      return list(repo.changes.filter((c) => (!source || `refs/heads/${c.head}` === source) && (!status || (status === "active" && c.state === "open"))).map((c) => prJson(repo, c)));
    }
    const c = repo.change(Number(rest[1]));
    if (!c) return json({ message: `TF401180: The requested pull request was not found.` }, 404);
    const sub = rest.slice(2);
    if (sub.length === 0 && method === "PATCH") {
      if (typeof body.targetRefName === "string") c.base = body.targetRefName.replace(/^refs\/heads\//, "");
      if (body.status === "abandoned") repo.close(c);
      if (typeof body.isDraft === "boolean") c.draft = body.isDraft;
      return json(prJson(repo, c));
    }
    if (sub.length === 0) return json(prJson(repo, c));
    if (sub[0] === "iterations" && sub.length === 1) return list(iterations(repo, c));
    if (sub[0] === "iterations" && sub[2] === "changes") return json({ changeEntries: changes(repo, c, Number(sub[1])) });
    if (sub[0] === "statuses") return list([]);
    if (sub[0] === "reviewers" && method === "PUT") {
      if (sub[1] === me) myVotes.set(c, { vote: Number(body.vote), at: host.tick() });
      else {
        const who = host.users.find((u) => idOf(u) === sub[1]);
        if (!who) return json({ message: `VS403283: Could not add the reviewer ${sub[1]}: no such identity.` }, 400);
        if (!c.reviewers.includes(who)) c.reviewers.push(who);
      }
      return json({ id: sub[1], vote: body.vote });
    }
    if (sub[0] === "threads" && sub.length === 1 && method === "POST") {
      const comment = (body.comments as { content: string }[])[0]!;
      const ctx = body.threadContext as { filePath: string; rightFileStart: { line: number }; rightFileEnd: { line: number } } | undefined;
      const id = host.nextId();
      threadStatus.set(id, Number(body.status ?? 1));
      c.comments.push({ id, by: host.me, body: comment.content, path: ctx?.filePath.replace(/^\//, ""), line: ctx?.rightFileEnd.line, startLine: ctx && ctx.rightFileStart.line !== ctx.rightFileEnd.line ? ctx.rightFileStart.line : undefined });
      return json({ id, comments: [{ id: 1, content: comment.content }] });
    }
    if (sub[0] === "threads" && sub.length === 1) return list(threads(c));
    if (sub[0] === "threads" && sub.length === 2 && method === "GET") {
      const t = threads(c).find((x) => x.id === Number(sub[1]));
      return t ? json(t) : json({ message: `TF401398: The thread ${sub[1]} could not be found.` }, 404);
    }
    if (sub[0] === "threads" && sub.length === 2 && method === "PATCH") {
      const first = c.comments.find((m) => m.id === Number(sub[1]) && m.replyTo === undefined);
      if (!first) return json({ message: `TF401398: The thread ${sub[1]} could not be found.` }, 404);
      const status = STATUS.indexOf(String(body.status));
      if (status < 0) return json({ message: "The thread's status is not valid." }, 400);
      threadStatus.set(first.id, status);
      return json(threads(c).find((x) => x.id === first.id));
    }
    // A reply: it joins the thread and changes nothing else about it, its status least of all.
    if (sub[0] === "threads" && sub[2] === "comments" && sub.length === 3 && method === "POST") {
      const first = c.comments.find((m) => m.id === Number(sub[1]) && m.replyTo === undefined);
      if (!first) return json({ message: `TF401398: The thread ${sub[1]} could not be found.` }, 404);
      const count = 1 + c.comments.filter((m) => m.replyTo === first.id).length;
      const parent = Number(body.parentCommentId);
      if (!Number.isInteger(parent) || parent < 1 || parent > count || typeof body.content !== "string") return json({ message: "The comment's parent or content is not valid." }, 400);
      c.comments.push({ id: host.nextId(), by: host.me, body: body.content, replyTo: first.id });
      return json({ id: count + 1, parentCommentId: parent, content: body.content, commentType: "text", author: { id: me, uniqueName: host.me } });
    }
    if (sub[0] === "threads" && sub[2] === "comments" && method === "DELETE") {
      c.comments = c.comments.filter((m) => m.id !== Number(sub[1]) && m.replyTo !== Number(sub[1]));
      return new Response(null, { status: 200 });
    }
    return json({ message: "not found" }, 404);
  }) as typeof fetch;
}

/**
 * What the stand-in serves over git for a change: `refs/pull/<n>/merge`, a merge of its head
 * into its target, while it is active. Azure DevOps removes the ref when the change completes.
 */
export function azureRefs(host: FakeHost, path: string): Pick<ForgeWorld, "resolveRef" | "parents"> {
  const merges = new Map<string, string[]>();
  return {
    resolveRef: async (ref) => {
      const repo = host.find(path)!;
      const m = /^refs\/pull\/(\d+)\/merge$/.exec(ref);
      if (!m) return repo.resolve(ref.replace(/^refs\/heads\//, ""))?.sha;
      const c = repo.change(Number(m[1]));
      if (!c || c.state !== "open") return undefined;
      const target = repo.branches.get(c.base)!;
      const sha = createHash("sha1").update(`merge\0${target}\0${c.headSha}`).digest("hex");
      merges.set(sha, [target, c.headSha]);
      return sha;
    },
    parents: async (sha) => merges.get(sha) ?? (host.find(path)!.commits.get(sha)?.parent ? [host.find(path)!.commits.get(sha)!.parent!] : []),
  };
}
