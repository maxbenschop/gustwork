import { tarGz, type FakeChange, type FakeHost, type FakeRepo } from "@gustwork/forge-conformance";

/**
 * One run of a GitHub Actions workflow, for a test that needs more than the stand-in's own: a check
 * that no run here has among its `jobs` is the only job of a workflow by the same name.
 */
export interface FakeWorkflowRun {
  name: string;
  status: "queued" | "in_progress" | "completed";
  /** Names of the commit's checks (`FakeRepo.setCheck`). GitHub lists a job once those it `needs` are done. */
  jobs?: string[];
  /** Jobs whose `if:` said no: GitHub lists each as a check run that was skipped. */
  skipped?: string[];
}

/**
 * GitHub's REST API over the in-memory host, as far as the adapter uses it: the
 * stand-in the forge conformance suite runs GitHubForge against. `workflowRuns` are by commit.
 */
export function fakeGitHub(host: FakeHost, opts: { api?: string; web?: string; workflowRuns?: Map<string, FakeWorkflowRun[]> } = {}): typeof fetch {
  const api = opts.api ?? "https://api.github.com";
  const web = opts.web ?? "https://github.com";
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  const notFound = () => json({ message: "Not Found" }, 404);
  const iso = (d: Date | undefined | null) => (d ? d.toISOString() : null);
  const user = (login: string, bot: boolean) => ({ login, type: bot ? "Bot" : "User" });

  const prJson = (repo: FakeRepo, c: FakeChange) => {
    const files = repo.diff(c);
    const conflicted = repo.conflicts(c).length > 0;
    return {
      number: c.number,
      node_id: `PR_${repo.path}#${c.number}`,
      title: c.title,
      html_url: `${web}/${repo.path}/pull/${c.number}`,
      state: c.state === "open" ? "open" : "closed",
      draft: c.draft,
      merged: c.state === "merged",
      merged_at: iso(c.mergedAt),
      // An open pull request names its trial merge here.
      merge_commit_sha: c.mergeSha ?? (c.state === "open" ? "e".repeat(40) : null),
      closed_at: iso(c.closedAt),
      additions: files.reduce((n, f) => n + f.additions, 0),
      deletions: files.reduce((n, f) => n + f.deletions, 0),
      base: { ref: c.base },
      head: { ref: c.head, sha: c.headSha, repo: { full_name: c.headRepo ?? repo.path } },
      // GitHub stops working mergeability out once a pull request is closed.
      mergeable: c.state === "open" ? !conflicted : null,
      mergeable_state: c.state !== "open" ? "unknown" : conflicted ? "dirty" : c.draft ? "draft" : "clean",
      user: user(host.me, true),
      labels: c.labels.map((name) => ({ name })),
      requested_reviewers: c.reviewers.filter((n) => !n.includes("/")).map((n) => user(n, false)),
      requested_teams: c.reviewers.filter((n) => n.includes("/")).map((n) => ({ slug: n.split("/")[1] })),
    };
  };

  /** Every workflow run on a commit, numbered: that number is its check suite's id too. */
  const workflowRuns = (repo: FakeRepo, sha: string) => {
    const own = opts.workflowRuns?.get(sha) ?? [];
    const others = (repo.checks.get(sha) ?? [])
      .filter((c) => !own.some((w) => w.jobs?.includes(c.name)))
      .map((c): FakeWorkflowRun => ({ name: c.name, status: c.state === "running" ? "in_progress" : "completed", jobs: [c.name] }));
    return [...own, ...others].map((w, i) => ({ ...w, id: i + 1 }));
  };

  /** The new-side lines a file's diff shows: GitHub accepts review comments nowhere else. */
  const shown = (hunks: string) => {
    const lines = new Set<number>();
    let n = 0;
    for (const line of hunks.split("\n")) {
      const h = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line);
      if (h) n = Number(h[1]);
      else if (line.startsWith("+") || line.startsWith(" ")) lines.add(n++);
    }
    return lines;
  };

  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (!String(input).startsWith(api)) return json({ message: "wrong host" }, 500);
    const headers = (init.headers ?? {}) as Record<string, string>;
    if (!/^Bearer \S+/.test(headers.authorization ?? "")) return json({ message: "Bad credentials" }, 401);
    const method = init.method ?? "GET";
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const path = url.pathname;
    const q = url.searchParams;
    if (path === "/user") return json(user(host.me, true));
    // Review threads, the one thing the adapter reads over GraphQL: comments on lines, grouped by the comment that started each.
    if (path === "/graphql" && method === "POST") {
      // The two mutations that change a pull request's draft state, by node id.
      const mutation = /\b(markPullRequestReadyForReview|convertPullRequestToDraft)\b/.exec(String(body.query ?? ""))?.[1];
      if (mutation) {
        const id = /^PR_(.+)#(\d+)$/.exec(String((body.variables as { id?: string } | undefined)?.id ?? ""));
        const target = id ? host.find(id[1]!)?.change(Number(id[2])) : undefined;
        if (!target) return json({ data: { [mutation]: null }, errors: [{ type: "NOT_FOUND", message: "Could not resolve to a node with the global id" }] });
        if (target.state !== "open") return json({ data: { [mutation]: null }, errors: [{ type: "UNPROCESSABLE", message: "Pull request is closed" }] });
        target.draft = mutation === "convertPullRequestToDraft";
        return json({ data: { [mutation]: { pullRequest: { isDraft: target.draft } } } });
      }
      // Resolving a review thread, by the node id the threads query gave it.
      if (/\bresolveReviewThread\b/.test(String(body.query ?? ""))) {
        const id = /^PRRT_(.+)#(\d+)#(\d+)$/.exec(String((body.variables as { id?: string } | undefined)?.id ?? ""));
        const first = id ? host.find(id[1]!)?.change(Number(id[2]))?.comments.find((k) => k.id === Number(id[3]) && k.replyTo === undefined) : undefined;
        if (!first) return json({ data: { resolveReviewThread: null }, errors: [{ type: "NOT_FOUND", message: "Could not resolve to a node with the global id" }] });
        first.resolved = true;
        return json({ data: { resolveReviewThread: { thread: { isResolved: true } } } });
      }
      const v = (body.variables ?? {}) as { owner?: string; name?: string; pr?: number };
      const c = host.find(`${v.owner}/${v.name}`)?.change(Number(v.pr));
      if (!c) return json({ data: { repository: null }, errors: [{ type: "NOT_FOUND", message: "Could not resolve to a Repository" }] });
      const node = (k: FakeChange["comments"][number]) => ({ databaseId: k.id, body: k.body, createdAt: new Date(k.id * 1000).toISOString(), author: { login: k.by, __typename: k.by === host.me ? "Bot" : "User" } });
      const nodes = c.comments
        .filter((k) => k.path !== undefined && k.replyTo === undefined)
        .map((k) => ({ id: `PRRT_${v.owner}/${v.name}#${c.number}#${k.id}`, isResolved: k.resolved === true, path: k.path, line: k.outdated ? null : (k.line ?? null), originalLine: k.line ?? null, comments: { nodes: [k, ...c.comments.filter((x) => x.replyTo === k.id)].map(node) } }));
      return json({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } } });
    }

    const m = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(path);
    if (!m) return notFound();
    const repo = host.find(m[1]!);
    if (!repo) return notFound();
    const rest = m[2] ?? "";
    if (rest === "") return json({ full_name: repo.path, default_branch: repo.defaultBranch });

    let r: RegExpExecArray | null;
    if (rest === "/pulls" && method === "POST") {
      // "branch" is one of the repository's own; "owner:branch" a branch of that owner's fork (or the repository itself).
      const named = /^([^:]+):(.+)$/.exec(String(body.head));
      const head = named ? named[2]! : String(body.head);
      const mine = !named || (named[1]!.toLowerCase() === repo.path.split("/")[0]!.toLowerCase() && typeof body.head_repo !== "string");
      const from = mine ? repo : [...host.repos.values()].find((f) => f.forkOf === repo && (typeof body.head_repo === "string" ? f.path.toLowerCase() === body.head_repo.toLowerCase() : f.path.split("/")[0]!.toLowerCase() === named![1]!.toLowerCase()));
      if (!from?.branches.has(head)) return json({ message: "Validation Failed", errors: [{ resource: "PullRequest", field: "head", code: "invalid" }] }, 422);
      const headRepo = from === repo ? undefined : from.path;
      if (repo.duplicate(head, String(body.base), headRepo)) {
        return json({ message: "Validation Failed", errors: [{ resource: "PullRequest", code: "custom", message: `A pull request already exists for ${from.path.split("/")[0]}:${head}.` }] }, 422);
      }
      return json(prJson(repo, repo.open({ title: String(body.title), body: String(body.body ?? ""), head, headRepo, base: String(body.base), draft: body.draft === true })), 201);
    }
    if (rest === "/pulls") {
      const [owner, head] = (q.get("head") ?? "").split(":");
      return json(repo.changes.filter((c) => c.state === "open" && c.head === head && (c.headRepo ?? repo.path).split("/")[0]!.toLowerCase() === owner!.toLowerCase()).map((c) => prJson(repo, c)));
    }
    if ((r = /^\/issues\/(\d+)\/labels$/.exec(rest)) && method === "POST") {
      const c = repo.change(Number(r[1]));
      if (!c) return notFound();
      for (const l of (body.labels ?? []) as string[]) if (!c.labels.includes(l)) c.labels.push(l);
      return json(c.labels.map((name) => ({ name })));
    }
    if ((r = /^\/pulls\/(\d+)(\/.*)?$/.exec(rest))) {
      const c = repo.change(Number(r[1]));
      if (!c) return notFound();
      const sub = r[2] ?? "";
      if (sub === "" && method === "PATCH") {
        if (typeof body.base === "string") c.base = body.base;
        if (body.state === "closed") repo.close(c);
        return json(prJson(repo, c));
      }
      if (sub === "" && headers.accept === "application/vnd.github.diff") return new Response(repo.diff(c).map((f) => f.unified).join(""), { status: 200 });
      if (sub === "") return json(prJson(repo, c));
      if (sub === "/requested_reviewers" && method === "POST") {
        const owner = repo.path.split("/")[0];
        const people = (body.reviewers ?? []) as string[];
        const teams = ((body.team_reviewers ?? []) as string[]).map((slug) => `${owner}/${slug}`);
        // One name GitHub can't ask refuses the whole request.
        if (people.some((n) => !host.users.includes(n)) || teams.some((t) => !host.teams.includes(t))) {
          return json({ message: `Reviews may only be requested from collaborators. One or more of the users or teams you specified is not a collaborator of the ${repo.path} repository.` }, 422);
        }
        for (const n of [...people, ...teams]) if (!c.reviewers.includes(n)) c.reviewers.push(n);
        return json(prJson(repo, c), 201);
      }
      if (sub === "/reviews" && method === "POST") {
        // Nobody can request changes on their own pull request.
        if (body.event === "REQUEST_CHANGES") return json({ message: "Unprocessable Entity", errors: ["Can not request changes on your own pull request"] }, 422);
        const files = repo.diff(c);
        const comments = (body.comments ?? []) as { path: string; line: number; start_line?: number; body: string }[];
        for (const k of comments) {
          const file = files.find((f) => f.path === k.path);
          if (!file || !shown(file.hunks).has(k.line)) return json({ message: "Unprocessable Entity", errors: ["Path could not be resolved"] }, 422);
        }
        c.reviews.push({ by: host.me, bot: true, state: "commented", sha: String(body.commit_id ?? c.headSha), at: host.tick(), body: String(body.body ?? "") });
        for (const k of comments) c.comments.push({ id: host.nextId(), by: host.me, body: k.body, path: k.path, line: k.line, startLine: k.start_line });
        return json({ id: host.nextId() });
      }
      if (sub === "/reviews") {
        return json(c.reviews.map((x, i) => ({ id: 9000 + i, user: user(x.by, x.bot), state: x.state === "approved" ? "APPROVED" : x.state === "changes_requested" ? "CHANGES_REQUESTED" : "COMMENTED", commit_id: x.sha, submitted_at: iso(x.at), body: x.body })));
      }
      // Review comments only: the conversation's comments are the issue's (below).
      if (sub === "/comments") return json(c.comments.filter((k) => k.path !== undefined).map((k) => ({ id: k.id, body: k.body, user: user(k.by, k.by === host.me) })));
      if ((r = /^\/comments\/(\d+)\/replies$/.exec(sub)) && method === "POST") {
        const first = c.comments.find((k) => k.id === Number(r![1]) && k.path !== undefined && k.replyTo === undefined);
        if (!first) return notFound();
        const reply = { id: host.nextId(), by: host.me, body: String(body.body ?? ""), path: first.path, line: first.line, replyTo: first.id };
        c.comments.push(reply);
        return json({ id: reply.id }, 201);
      }
      return notFound();
    }
    // A pull request's conversation: GitHub serves it as the comments of the issue with the same number.
    if ((r = /^\/issues\/(\d+)\/comments$/.exec(rest))) {
      const c = repo.change(Number(r[1]));
      if (!c) return notFound();
      if (method === "POST") {
        const added = { id: host.nextId(), by: host.me, body: String(body.body ?? "") };
        c.comments.push(added);
        return json({ id: added.id }, 201);
      }
      return json(c.comments.filter((k) => k.path === undefined).map((k) => ({ id: k.id, body: k.body, user: user(k.by, k.by === host.me), created_at: new Date(k.id * 1000).toISOString() })));
    }
    if ((r = /^\/commits\/([^/]+)\/status$/.exec(rest))) {
      const statuses = repo.statuses.get(repo.resolve(decodeURIComponent(r[1]!))?.sha ?? "") ?? [];
      const states = statuses.map((s) => s.state);
      const state = states.some((s) => s === "failure" || s === "error") ? "failure" : states.length && states.every((s) => s === "success") ? "success" : "pending";
      return json({ state, total_count: statuses.length, statuses: statuses.map((s) => ({ context: s.context, state: s.state, description: s.description || null, target_url: null })) });
    }
    if ((r = /^\/commits\/([^/]+)\/check-runs$/.exec(rest))) {
      const sha = repo.resolve(decodeURIComponent(r[1]!))?.sha ?? "";
      const workflows = workflowRuns(repo, sha);
      const all = [
        ...(repo.checks.get(sha) ?? []).map((c) => ({
          name: c.name,
          status: c.state === "running" ? "in_progress" : "completed",
          conclusion: c.state === "running" ? null : c.state === "passed" ? "success" : "failure",
          check_suite: { id: workflows.find((w) => w.jobs?.includes(c.name))!.id },
          output: { summary: c.log, text: null },
          started_at: iso(c.startedAt),
          completed_at: iso(c.finishedAt),
        })),
        ...workflows.flatMap((w) => (w.skipped ?? []).map((name) => ({ name, status: "completed", conclusion: "skipped", check_suite: { id: w.id }, output: { summary: null, text: null } }))),
      ];
      const perPage = Number(q.get("per_page") ?? 30);
      const page = Number(q.get("page") ?? 1);
      return json({ total_count: all.length, check_runs: all.slice((page - 1) * perPage, page * perPage) });
    }
    if (rest === "/actions/runs") {
      const sha = q.get("head_sha") ?? "";
      const all = workflowRuns(repo, sha);
      const perPage = Number(q.get("per_page") ?? 30);
      const page = Number(q.get("page") ?? 1);
      return json({
        total_count: all.length,
        workflow_runs: all.slice((page - 1) * perPage, page * perPage).map((w) => ({
          id: w.id,
          name: w.name,
          path: `.github/workflows/${w.name}.yml`,
          event: "pull_request",
          status: w.status,
          conclusion: w.status === "completed" ? "success" : null,
          run_number: 1,
          workflow_id: w.id,
          check_suite_id: w.id,
          head_sha: sha,
        })),
      });
    }
    if ((r = /^\/commits\/([^/]+)$/.exec(rest))) {
      const commit = repo.resolve(decodeURIComponent(r[1]!));
      return commit ? new Response(commit.sha, { status: 200 }) : notFound();
    }
    if (rest === "/commits") return json(repo.history(q.get("sha") ?? repo.defaultBranch).slice(0, Number(q.get("per_page") ?? 30)).map((c) => ({ sha: c.sha })));
    if ((r = /^\/git\/refs\/heads\/(.+)$/.exec(rest)) && method === "DELETE") {
      return repo.branches.delete(decodeURIComponent(r[1]!)) ? new Response(null, { status: 204 }) : json({ message: "Reference does not exist" }, 422);
    }
    if ((r = /^\/git\/matching-refs\/heads\/(.*)$/.exec(rest))) {
      const prefix = decodeURIComponent(r[1]!);
      return json([...repo.branches].filter(([name]) => name.startsWith(prefix)).slice(0, Number(q.get("per_page") ?? 30)).map(([name, sha]) => ({ ref: `refs/heads/${name}`, object: { sha } })));
    }
    if ((r = /^\/rules\/branches\/(.+)$/.exec(rest))) {
      // A ruleset's required status checks; a repository without rulesets answers with an empty list.
      const required = repo.required.get(decodeURIComponent(r[1]!)) ?? [];
      return json(required.length ? [{ type: "required_status_checks", ruleset_id: 1, parameters: { strict_required_status_checks_policy: false, required_status_checks: required.map((context) => ({ context })) } }] : []);
    }
    if ((r = /^\/branches\/(.+)$/.exec(rest))) {
      const sha = repo.branches.get(decodeURIComponent(r[1]!));
      return sha ? json({ name: decodeURIComponent(r[1]!), commit: { sha }, protected: false, protection: { enabled: false, required_status_checks: { enforcement_level: "off", contexts: [], checks: [] } } }) : notFound();
    }
    if ((r = /^\/git\/trees\/(.+)$/.exec(rest))) {
      const commit = repo.resolve(decodeURIComponent(r[1]!));
      if (!commit) return notFound();
      const dirs = new Set<string>();
      for (const p of commit.files.keys()) for (let i = p.indexOf("/"); i !== -1; i = p.indexOf("/", i + 1)) dirs.add(p.slice(0, i));
      return json({ tree: [...[...dirs].map((path) => ({ path, type: "tree" })), ...[...commit.files.keys()].map((path) => ({ path, type: "blob" }))] });
    }
    if ((r = /^\/contents\/(.+)$/.exec(rest))) {
      const commit = repo.resolve(q.get("ref") ?? repo.defaultBranch);
      const target = decodeURIComponent(r[1]!);
      if (!commit) return notFound();
      const file = commit.files.get(target);
      if (file !== undefined) return json({ type: "file", path: target, content: Buffer.from(file).toString("base64"), encoding: "base64" });
      const inside = [...commit.files].filter(([p]) => p.startsWith(`${target}/`));
      if (inside.length === 0) return notFound();
      const entries = new Map<string, unknown>();
      for (const [p, content] of inside) {
        const name = p.slice(target.length + 1).split("/")[0]!;
        const direct = p === `${target}/${name}`;
        entries.set(name, { type: direct ? "file" : "dir", name, path: `${target}/${name}`, size: direct ? Buffer.byteLength(content) : 0 });
      }
      return json([...entries.values()]);
    }
    if ((r = /^\/tarball\/(.+)$/.exec(rest))) {
      const commit = repo.resolve(r[1]!);
      return commit ? new Response(tarGz(`${repo.path.replace("/", "-")}-${commit.sha.slice(0, 7)}`, commit.files) as unknown as ConstructorParameters<typeof Response>[0], { status: 200 }) : notFound();
    }
    return notFound();
  }) as typeof fetch;
}
