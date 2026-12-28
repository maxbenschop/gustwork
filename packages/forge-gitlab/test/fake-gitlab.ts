import { createHash } from "node:crypto";
import { tarGz, type FakeChange, type FakeComment, type FakeHost, type FakeRepo } from "@gustwork/forge-conformance";
import { diffLines } from "../src/diff";

/**
 * GitLab's REST v4 and GraphQL APIs over the in-memory host, as far as the adapter uses
 * them. It behaves as GitLab 19.6 was seen to (the same suite runs against a real one,
 * test/conformance.test.ts), including the parts that are easy to get wrong: a draft note
 * at a place the diff doesn't show is stored without a `line_code`, and a project the
 * token can't see is "404 Project Not Found".
 *
 * Discussions are GitLab's as documented, not as seen: every comment that answers nothing is
 * one (Gustwork's own review comments included), a plain comment is an `individual_note` that
 * can't be resolved until it is answered, and each approval or change request is a discussion
 * of one system note.
 */
export function fakeGitLab(host: FakeHost, web = "https://gitlab.test"): typeof fetch {
  const drafts = new Map<FakeChange, { id: number; note: string; path?: string; line?: number; startLine?: number; line_code: string | null }[]>();
  const json = (data: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });
  const notFound = (what: string) => json({ message: `404 ${what} Not Found` }, 404);
  const iso = (d: Date | undefined | null) => (d ? d.toISOString() : null);

  /** GitLab's numeric id of a user: their place in the host's list. */
  const userId = (username: string) => host.users.indexOf(username) + 100;

  /** GitLab's numeric id of a project: its place among the host's repositories. */
  const numericId = (repo: FakeRepo) => [...host.repos.values()].indexOf(repo) + 500;

  const mrJson = (repo: FakeRepo, c: FakeChange) => {
    const base = repo.mergeBase(c)?.sha ?? "";
    return {
      iid: c.number,
      source_project_id: numericId(repo.source(c) ?? repo),
      target_project_id: numericId(repo),
      title: c.draft ? `Draft: ${c.title}` : c.title,
      description: c.body,
      web_url: `${web}/${repo.path}/-/merge_requests/${c.number}`,
      state: c.state === "open" ? "opened" : c.state,
      draft: c.draft,
      sha: c.headSha,
      source_branch: c.head,
      target_branch: c.base,
      author: { username: host.me },
      labels: c.labels,
      reviewers: c.reviewers.map((username) => ({ id: userId(username), username })),
      diff_refs: { base_sha: base, start_sha: base, head_sha: c.headSha },
      merged_at: iso(c.mergedAt),
      merge_commit_sha: c.mergeSha ?? null,
      closed_at: c.state === "closed" ? iso(c.closedAt) : null,
    };
  };

  /** When each comment was first seen: the model keeps their order, not their time. */
  const written = new WeakMap<FakeComment, Date>();
  const discussionId = (first: FakeComment) => createHash("sha1").update(`discussion ${first.id}`).digest("hex");
  const noteJson = (c: FakeChange, n: FakeComment, first: FakeComment, threaded: boolean) => {
    if (!written.has(n)) written.set(n, host.tick());
    // A comment on the diff and a thread can be resolved; a comment on its own can't.
    const resolvable = first.path !== undefined || threaded;
    return {
      id: n.id,
      type: first.path !== undefined ? "DiffNote" : threaded ? "DiscussionNote" : null,
      body: n.body,
      author: { username: n.by },
      created_at: iso(written.get(n)),
      system: false,
      noteable_type: "MergeRequest",
      noteable_iid: c.number,
      resolvable,
      ...(resolvable ? { resolved: first.resolved === true } : {}),
      ...(first.path !== undefined ? { position: { position_type: "text", old_path: first.path, new_path: first.path, old_line: null, new_line: first.line ?? null } } : {}),
    };
  };
  const discussions = (c: FakeChange) => {
    for (const n of c.comments) if (!written.has(n)) written.set(n, host.tick());
    const threads = c.comments
      .filter((n) => n.replyTo === undefined)
      .map((first) => {
        const notes = [first, ...c.comments.filter((n) => n.replyTo === first.id)];
        return { at: written.get(first)!, id: discussionId(first), individual_note: first.path === undefined && notes.length === 1, notes: notes.map((n) => noteJson(c, n, first, notes.length > 1)) };
      });
    const system = c.reviews
      .filter((r) => r.state !== "commented")
      .map((r) => ({
        at: r.at,
        id: createHash("sha1").update(`review ${c.number} ${r.by} ${r.at.toISOString()}`).digest("hex"),
        individual_note: true,
        notes: [{ id: 0, type: null, body: r.state === "approved" ? "approved this merge request" : "requested changes", author: { username: r.by }, created_at: iso(r.at), system: true, noteable_type: "MergeRequest", noteable_iid: c.number, resolvable: false }],
      }));
    return [...threads, ...system].sort((a, b) => a.at.getTime() - b.at.getTime()).map(({ at: _at, ...d }) => d);
  };

  const statuses = (repo: FakeRepo, sha: string) =>
    (repo.checks.get(sha) ?? []).map((c) => ({
      id: c.id,
      name: c.name,
      status: c.state === "passed" ? "success" : c.state === "failed" ? "failed" : "running",
      allow_failure: false,
      description: c.log || null,
      started_at: iso(c.startedAt),
      finished_at: iso(c.finishedAt),
    }));

  function graphql(body: { query: string; variables: { project: string; iid: string } }): Response {
    const repo = host.find(body.variables.project);
    const c = repo?.change(Number(body.variables.iid));
    if (body.query.includes("mergeRequestRequestChanges")) return json({ data: { mergeRequestRequestChanges: { errors: ["Reviewer not found"] } } });
    if (!repo) return json({ data: { project: null } });
    if (!c) return json({ data: { project: { mergeRequest: null } } });
    // GitLab's own lists: an approval supersedes the same person's earlier change request, and the other way round.
    const latest = new Map<string, string>();
    for (const r of c.reviews) if (r.state !== "commented") latest.set(r.by, r.state);
    const files = repo.diff(c);
    const notes = [
      ...c.reviews.filter((r) => r.state !== "commented").map((r) => ({ system: true, at: r.at, body: r.state === "approved" ? "approved this merge request" : "requested changes", by: r.by, bot: r.bot })),
      ...c.comments.map((m) => ({ system: false, at: host.tick(), body: m.body, by: m.by, bot: m.by === host.me })),
    ];
    return json({
      data: {
        project: {
          mergeRequest: {
            state: c.state === "open" ? "opened" : c.state,
            draft: c.draft,
            targetBranch: c.base,
            diffHeadSha: c.headSha,
            conflicts: repo.conflicts(c).length > 0,
            mergeStatusEnum: repo.conflicts(c).length ? "CANNOT_BE_MERGED" : "CAN_BE_MERGED",
            mergedAt: iso(c.mergedAt),
            closedAt: c.state === "closed" ? iso(c.closedAt) : null,
            author: { username: host.me },
            diffStatsSummary: { additions: files.reduce((n, f) => n + f.additions, 0), deletions: files.reduce((n, f) => n + f.deletions, 0) },
            approvedBy: { nodes: [...latest].filter(([, s]) => s === "approved").map(([username]) => ({ username })) },
            reviewers: {
              nodes: [
                ...[...latest].map(([username, s]) => ({ username, mergeRequestInteraction: { reviewState: s === "approved" ? "APPROVED" : "REQUESTED_CHANGES" } })),
                // Asked, and not reviewed yet.
                ...c.reviewers.filter((u) => !latest.has(u)).map((username) => ({ username, mergeRequestInteraction: { reviewState: "UNREVIEWED" } })),
              ],
            },
            notes: { nodes: notes.map((n) => ({ system: n.system, createdAt: n.at.toISOString(), body: n.body, author: { username: n.by, bot: n.bot } })) },
          },
        },
      },
    });
  }

  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (!String(input).startsWith(web)) return json({ message: "wrong host" }, 500);
    if ((init.headers as Record<string, string> | undefined)?.authorization !== "Bearer glpat-fake") return json({ message: "401 Unauthorized" }, 401);
    const path = url.pathname.slice(new URL(web).pathname.replace(/\/$/, "").length);
    if (path === "/api/graphql") return graphql(body as never);
    const api = path.replace(/^\/api\/v4/, "");
    const q = url.searchParams;

    if (api === "/user") return json({ username: host.me, bot: true });
    if (api === "/users") return json(host.users.filter((u) => u === q.get("username")).map((username) => ({ id: userId(username), username })));
    if (api === "/projects") return json([...host.repos.values()].map((r) => ({ path_with_namespace: r.path, default_branch: r.defaultBranch })));

    const m = /^\/projects\/([^/]+)(\/.*)?$/.exec(api);
    if (!m) return notFound("");
    const repo = host.find(decodeURIComponent(m[1]!));
    if (!repo) return notFound("Project");
    const rest = m[2] ?? "";
    if (rest === "") return json({ id: numericId(repo), path_with_namespace: repo.path, default_branch: repo.defaultBranch });

    let r: RegExpExecArray | null;
    if (rest === "/merge_requests" && method === "POST") {
      const title = String(body.title);
      if (!repo.branches.has(String(body.source_branch))) return json({ message: { source_branch: ["does not exist"] } }, 400);
      // Created through the source project. With `target_project_id` it lives in that project: the one this one was forked from.
      const target = typeof body.target_project_id === "number" && body.target_project_id !== numericId(repo) ? [...host.repos.values()].find((p) => numericId(p) === body.target_project_id) : repo;
      if (!target || (target !== repo && repo.forkOf !== target)) return json({ message: { target_project_id: ["is not a fork of the source project, or the other way round"] } }, 400);
      const headRepo = target === repo ? undefined : repo.path;
      const open = target.duplicate(String(body.source_branch), String(body.target_branch), headRepo);
      if (open) return json({ message: [`Another open merge request already exists for this source branch: !${open.number}`] }, 409);
      const draft = /^draft:/i.test(title);
      const opened = target.open({ title: title.replace(/^draft:\s*/i, ""), body: String(body.description ?? ""), head: String(body.source_branch), headRepo, base: String(body.target_branch), draft });
      if (typeof body.labels === "string") opened.labels = body.labels.split(",").filter(Boolean);
      return json(mrJson(target, opened), 201);
    }
    if (rest === "/merge_requests") {
      return json(repo.changes.filter((c) => c.state === "open" && c.head === q.get("source_branch")).map((c) => mrJson(repo, c)));
    }
    if ((r = /^\/merge_requests\/(\d+)(\/.*)?$/.exec(rest))) {
      const c = repo.change(Number(r[1]));
      if (!c) return notFound("");
      const sub = r[2] ?? "";
      const mine = drafts.get(c) ?? [];
      if (sub === "" && method === "PUT") {
        if (typeof body.target_branch === "string") c.base = body.target_branch;
        // The title is the draft state: "Draft:" in front makes it one, and taking it off makes it ready.
        if (typeof body.title === "string") {
          c.draft = /^draft:/i.test(body.title);
          c.title = body.title.replace(/^draft:\s*/i, "");
        }
        if (body.state_event === "close") repo.close(c);
        // `reviewer_ids` is the whole list, not an addition. An id GitLab doesn't know is dropped.
        if (Array.isArray(body.reviewer_ids)) c.reviewers = host.users.filter((u) => (body.reviewer_ids as number[]).includes(userId(u)));
        return json(mrJson(repo, c));
      }
      if (sub === "") return json(mrJson(repo, c));
      if (sub === "/raw_diffs") return new Response(repo.diff(c).map((f) => f.unified).join(""), { status: 200 });
      if (sub === "/diffs") return json(repo.diff(c).map((f) => ({ old_path: f.path, new_path: f.path, diff: f.hunks })));
      if (sub === "/versions") return json([{ id: 1, head_commit_sha: c.headSha, base_commit_sha: repo.mergeBase(c)?.sha, start_commit_sha: repo.mergeBase(c)?.sha, created_at: iso(repo.commits.get(c.headSha)!.at) }]);
      if (sub === "/approvals") return json({ approved_by: c.reviews.filter((x) => x.state === "approved").map((x) => ({ user: { username: x.by }, approved_at: iso(x.at) })) });
      if (sub === "/notes") return json(c.comments.map((n) => ({ id: n.id, body: n.body, system: false, author: { username: n.by } })));
      if (sub === "/discussions") return json(discussions(c));
      if ((r = /^\/discussions\/([^/]+)$/.exec(sub)) && method === "PUT") {
        const first = c.comments.find((n) => n.replyTo === undefined && discussionId(n) === r![1]);
        if (!first) return json({ message: "404 Discussion Not Found" }, 404);
        if (q.get("resolved") !== "true" && body.resolved !== true) return json({ message: "400 Bad request - resolved is missing" }, 400);
        first.resolved = true;
        return json(discussions(c).find((d) => d.id === r![1]));
      }
      if ((r = /^\/discussions\/([^/]+)\/notes$/.exec(sub)) && method === "POST") {
        const first = c.comments.find((n) => n.replyTo === undefined && discussionId(n) === r![1]);
        if (!first) return notFound("Discussion");
        const reply: FakeComment = { id: host.nextId(), by: host.me, body: String(body.body), replyTo: first.id };
        c.comments.push(reply);
        return json(noteJson(c, reply, first, true), 201);
      }
      if (sub === "/draft_notes" && method === "POST") {
        const p = body.position as { new_path: string; new_line: number; old_line?: number; line_range?: { start: { new_line: number } } } | undefined;
        let line_code: string | null = null;
        if (p) {
          const file = repo.diff(c).find((f) => f.path === p.new_path);
          const line = file && diffLines(file.path, file.hunks).get(p.new_line);
          // GitLab places an unchanged line only when its old line number is given too.
          if (line && (line.oldLine === null || p.old_line === line.oldLine)) line_code = line.lineCode;
        }
        const draft = { id: host.nextId(), note: String(body.note), path: p?.new_path, line: p?.new_line, startLine: p?.line_range?.start.new_line, line_code };
        drafts.set(c, [...mine, draft]);
        return json(draft, 201);
      }
      if (sub === "/draft_notes") return json(mine);
      if (sub === "/draft_notes/bulk_publish") {
        for (const d of mine) c.comments.push({ id: d.id, by: host.me, body: d.note, path: d.path, line: d.line, startLine: d.startLine });
        drafts.delete(c);
        return new Response(null, { status: 204 });
      }
      if ((r = /^\/draft_notes\/(\d+)$/.exec(sub)) && method === "DELETE") {
        const id = Number(r[1]);
        drafts.set(c, mine.filter((d) => d.id !== id));
        return new Response(null, { status: 204 });
      }
      return notFound("");
    }
    if ((r = /^\/repository\/commits\/([^/]+)\/statuses$/.exec(rest))) {
      // Paged like GitLab: `per_page` at a time (20 unless asked, 100 at most), the next page's address in `Link`.
      const all = statuses(repo, decodeURIComponent(r[1]!));
      const perPage = Math.min(Number(q.get("per_page") ?? 20), 100);
      const page = Number(q.get("page") ?? 1);
      const next = new URL(url);
      next.searchParams.set("page", String(page + 1));
      return json(all.slice((page - 1) * perPage, page * perPage), 200, page * perPage < all.length ? { link: `<${next.href}>; rel="next"` } : {});
    }
    if (rest === "/pipelines") return json([]); // no pipelines here either
    if ((r = /^\/jobs\/(\d+)\/trace$/.exec(rest))) return notFound(""); // statuses here are external ones: no job log
    if (rest === "/repository/commits") return json(repo.history(q.get("ref_name") ?? repo.defaultBranch).slice(0, Number(q.get("per_page") ?? 20)).map((c) => ({ id: c.sha })));
    if (rest === "/repository/branches") {
      const search = q.get("search") ?? "";
      return json([...repo.branches].filter(([name]) => name.includes(search)).slice(0, Number(q.get("per_page") ?? 20)).map(([name, sha]) => ({ name, commit: { id: sha } })));
    }
    if ((r = /^\/repository\/branches\/(.+)$/.exec(rest)) && method === "DELETE") {
      return repo.branches.delete(decodeURIComponent(r[1]!)) ? new Response(null, { status: 204 }) : notFound("Branch");
    }
    if ((r = /^\/repository\/branches\/(.+)$/.exec(rest))) {
      const sha = repo.branches.get(decodeURIComponent(r[1]!));
      return sha ? json({ name: decodeURIComponent(r[1]!), commit: { id: sha } }) : notFound("Branch");
    }
    if (rest === "/repository/tree") {
      const commit = repo.resolve(q.get("ref") ?? repo.defaultBranch);
      const dir = q.get("path") ?? "";
      const paths = commit ? [...commit.files.keys()].filter((p) => !dir || p.startsWith(`${dir}/`)) : [];
      if (!commit || (dir && paths.length === 0)) return json({ message: "404 invalid revision or path Not Found" }, 404);
      const entries = new Map<string, { name: string; path: string; type: string }>();
      for (const p of paths) {
        const parts = p.split("/");
        const depth = dir ? dir.split("/").length : 0;
        // Like GitLab: directories are listed too, and only a recursive listing goes below `path`.
        for (let i = depth + 1; i <= (q.get("recursive") === "true" ? parts.length : depth + 1); i++) {
          const sub = parts.slice(0, i).join("/");
          entries.set(sub, { name: parts[i - 1]!, path: sub, type: i === parts.length ? "blob" : "tree" });
        }
      }
      return json([...entries.values()]);
    }
    if ((r = /^\/repository\/files\/(.+)\/raw$/.exec(rest))) {
      const content = repo.resolve(q.get("ref") ?? repo.defaultBranch)?.files.get(decodeURIComponent(r[1]!));
      return content === undefined ? notFound("File") : new Response(content, { status: 200, headers: { "x-gitlab-size": String(Buffer.byteLength(content)) } });
    }
    if (rest === "/repository/archive.tar.gz") {
      const commit = repo.resolve(q.get("sha") ?? "");
      // Node's fetch says "cors" unless told otherwise, and GitLab refuses archives to anything that does.
      if (init.mode !== "same-origin") return json({ message: "406 Not Acceptable" }, 406);
      return commit ? new Response(tarGz(`${repo.path.split("/").pop()}-${commit.sha}-${commit.sha}`, commit.files) as unknown as ConstructorParameters<typeof Response>[0], { status: 200 }) : notFound("");
    }
    return notFound("");
  }) as typeof fetch;
}
