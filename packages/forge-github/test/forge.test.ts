import { describe, expect, it } from "vitest";
import { RepoUnreachable } from "@gustwork/core";
import { cleanLog, decisiveReview, GitHubForge, logTail, TokenAuth } from "../src/index";

function forge(routes: Record<string, unknown>) {
  const fetchImpl = (async (url: string) => {
    const path = url.replace("https://api.github.com", "");
    return path in routes ? new Response(JSON.stringify(routes[path]), { status: 200 }) : new Response("{}", { status: 404 });
  }) as typeof fetch;
  return new GitHubForge(new TokenAuth("t"), { fetch: fetchImpl });
}

describe("pull request status", () => {
  it("reports merges, line counts and the deciding review", async () => {
    const f = forge({
      "/repos/acme/api/pulls/7": {
        state: "closed",
        merged: true,
        merged_at: "2026-11-11T10:00:00Z",
        closed_at: "2026-11-11T10:00:00Z",
        merge_commit_sha: "DEF456",
        additions: 212,
        deletions: 40,
        base: { ref: "main" },
        head: { sha: "abc123" },
      },
      "/repos/acme/api/pulls/7/reviews?per_page=100": [{ user: { login: "priya" }, state: "APPROVED" }],
    });
    expect(await f.pullRequestStatus({ repo: "acme/api", pr: 7 })).toEqual({
      state: "merged",
      review: { state: "approved", by: ["priya"] },
      additions: 212,
      deletions: 40,
      base: "main",
      mergeable: "unknown",
      headSha: "abc123",
      approvedSha: null,
      firstReviewedAt: null,
      mergedAt: new Date("2026-11-11T10:00:00Z"),
      mergeSha: "def456",
      closedAt: new Date("2026-11-11T10:00:00Z"),
      draft: false,
    });
  });

  it("reports the commit the approval was given on and when a person first reviewed, ignoring bots", async () => {
    const review = (login: string, state: string, commit: string, at: string, type = "User") => ({ user: { login, type }, state, commit_id: commit, submitted_at: at });
    const f = forge({
      "/repos/acme/api/pulls/7": { state: "open", merged: false, additions: 1, deletions: 0, base: { ref: "main" }, head: { sha: "h2" } },
      "/repos/acme/api/pulls/7/reviews?per_page=100": [
        review("gustwork[bot]", "COMMENTED", "h1", "2026-12-01T09:00:00Z", "Bot"),
        review("priya", "COMMENTED", "h1", "2026-12-01T10:00:00Z"),
        review("priya", "APPROVED", "h1", "2026-12-01T11:00:00Z"),
      ],
    });
    expect(await f.pullRequestStatus({ repo: "acme/api", pr: 7 })).toMatchObject({
      review: { state: "approved", by: ["priya"] },
      headSha: "h2",
      approvedSha: "h1",
      firstReviewedAt: new Date("2026-12-01T10:00:00Z"),
    });
  });

  it("reports whether the pull request merges into its base, and nothing while GitHub is still working it out", async () => {
    const status = (pull: Record<string, unknown>) =>
      forge({
        "/repos/acme/api/pulls/7": { state: "open", merged: false, additions: 1, deletions: 0, base: { ref: "main" }, head: { sha: "h" }, ...pull },
        "/repos/acme/api/pulls/7/reviews?per_page=100": [],
      }).pullRequestStatus({ repo: "acme/api", pr: 7 });
    expect((await status({ mergeable: false, mergeable_state: "dirty" })).mergeable).toBe("conflicting");
    expect((await status({ mergeable: true, mergeable_state: "clean" })).mergeable).toBe("clean");
    // Missing approvals, a branch behind its base or failing checks block the merge button, not the merge.
    for (const state of ["blocked", "behind", "unstable", "draft"]) expect((await status({ mergeable: true, mergeable_state: state })).mergeable).toBe("clean");
    expect((await status({ mergeable: null, mergeable_state: "unknown" })).mergeable).toBe("unknown");
    expect((await status({})).mergeable).toBe("unknown");
    expect((await status({ state: "closed", mergeable: false, mergeable_state: "dirty" })).mergeable).toBe("unknown");
  });

  it("finds the open PR for a branch, so a continued stack reuses it", async () => {
    const f = forge({
      "/repos/acme/api/pulls?head=acme%3Agustwork%2Fx%2Fpr-2&state=open&per_page=30": [{ number: 9, html_url: "https://github.com/acme/api/pull/9", base: { ref: "gustwork/x/pr-1" } }],
      "/repos/acme/api/pulls?head=acme%3Agustwork%2Fx%2Fpr-3&state=open&per_page=30": [],
    });
    expect(await f.findPullRequest({ repo: "acme/api", head: "gustwork/x/pr-2" })).toEqual({ number: 9, url: "https://github.com/acme/api/pull/9", base: "gustwork/x/pr-1" });
    expect(await f.findPullRequest({ repo: "acme/api", head: "gustwork/x/pr-3" })).toBeUndefined();
  });

  it("finds a pull request from a fork by the fork's owner, and tells a same-owner fork from the repository itself (gustwork#213)", async () => {
    const pr = (number: number, from: string) => ({ number, html_url: `https://github.com/acme/api/pull/${number}`, base: { ref: "main" }, head: { repo: { full_name: from } } });
    const f = forge({
      "/repos/acme/api/pulls?head=gustwork-bot%3Agustwork%2Fx&state=open&per_page=30": [pr(4, "gustwork-bot/api")],
      // An organization's own fork shares the owner: both pull requests match the filter.
      "/repos/acme/api/pulls?head=acme%3Agustwork%2Fy&state=open&per_page=30": [pr(5, "acme/api"), pr(6, "acme/api-fork")],
    });
    expect((await f.findPullRequest({ repo: "acme/api", head: "gustwork/x", headRepo: "gustwork-bot/api" }))?.number).toBe(4);
    expect((await f.findPullRequest({ repo: "acme/api", head: "gustwork/y", headRepo: "acme/api-fork" }))?.number).toBe(6);
    expect((await f.findPullRequest({ repo: "acme/api", head: "gustwork/y" }))?.number).toBe(5);
  });

  it("opens a pull request from a fork as owner:branch, naming the fork when it shares the repository's owner", async () => {
    const sent: Record<string, unknown>[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ number: 1, html_url: "https://github.com/acme/api/pull/1" }), { status: 201 });
    }) as typeof fetch;
    const f = new GitHubForge(new TokenAuth("t"), { fetch: fetchImpl });
    await f.openPullRequest({ repo: "acme/api", head: "gustwork/x", headRepo: "gustwork-bot/api", base: "main", title: "T", body: "" });
    await f.openPullRequest({ repo: "acme/api", head: "gustwork/x", headRepo: "acme/api-fork", base: "main", title: "T", body: "" });
    await f.openPullRequest({ repo: "acme/api", head: "gustwork/x", base: "main", title: "T", body: "" });
    expect(sent.map((b) => [b.head, b.head_repo])).toEqual([["gustwork-bot:gustwork/x", undefined], ["acme:gustwork/x", "acme/api-fork"], ["gustwork/x", undefined]]);
  });

  it("counts each reviewer's latest decisive review, and a change request wins", () => {
    const r = (login: string, state: string) => ({ user: { login }, state });
    expect(decisiveReview([r("a", "APPROVED"), r("a", "COMMENTED")])).toEqual({ state: "approved", by: ["a"] });
    expect(decisiveReview([r("a", "CHANGES_REQUESTED"), r("a", "APPROVED"), r("b", "APPROVED")])).toEqual({ state: "approved", by: ["a", "b"] });
    expect(decisiveReview([r("a", "APPROVED"), r("b", "CHANGES_REQUESTED")])).toEqual({ state: "changes_requested", by: ["b"] });
    expect(decisiveReview([r("a", "APPROVED"), r("a", "DISMISSED")])).toEqual({ state: "none", by: [] });
  });
});

describe("a repository Gustwork can't reach", () => {
  const answering = (status: number, headers: Record<string, string> = {}, body = "{}") =>
    new GitHubForge(new TokenAuth("t"), { fetch: (async () => new Response(body, { status, headers })) as typeof fetch, retry: { sleep: async () => {} } });

  it("reports a 404 or a 403 as the repository being unreachable", async () => {
    await expect(answering(404).pullRequestStatus({ repo: "acme/api", pr: 7 })).rejects.toBeInstanceOf(RepoUnreachable);
    await expect(answering(403, {}, '{"message":"Resource not accessible by integration"}').pullRequestStatus({ repo: "acme/api", pr: 7 })).rejects.toBeInstanceOf(RepoUnreachable);
  });

  it("says which organization's IP allow list refused this server, and what to add (gustwork#388)", async () => {
    const message = "Although you appear to have the correct authorization credentials, the `acme` organization has an IP allow list enabled, and your IP address is not permitted to access this resource.";
    const rest = answering(403, {}, JSON.stringify({ message, documentation_url: "https://docs.github.com/rest" }));
    // GraphQL answers 200 and puts the refusal in `errors`.
    const graphql = answering(200, {}, JSON.stringify({ data: { repository: null }, errors: [{ type: "FORBIDDEN", extensions: { saml_failure: false, ip_allow_list_failure: true }, message }] }));
    for (const refused of [rest.pullRequestStatus({ repo: "acme/api", pr: 7 }), rest.ciStatus({ repo: "acme/api", ref: "abc", base: "main" }), graphql.reviewThreads({ repo: "acme/api", pr: 7 })]) {
      const err = await refused.then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(RepoUnreachable);
      expect((err as Error).message).toMatch(/^GitHub turned Gustwork away: the acme organization has an IP allow list.*adds the public IP address/);
    }
  });

  it("doesn't mistake a rate limit or a server error for lost access", async () => {
    const limited = answering(403, { "x-ratelimit-remaining": "0" }, '{"message":"API rate limit exceeded"}').pullRequestStatus({ repo: "acme/api", pr: 7 });
    await expect(limited).rejects.toThrow(/403/);
    await expect(limited).rejects.not.toBeInstanceOf(RepoUnreachable);
    await expect(answering(502).pullRequestStatus({ repo: "acme/api", pr: 7 })).rejects.not.toBeInstanceOf(RepoUnreachable);
  });

  it("closes a pull request without merging it", async () => {
    const sent: { url: string; method?: string; body?: unknown }[] = [];
    const f = new GitHubForge(new TokenAuth("t"), {
      fetch: (async (url: string, init: RequestInit) => {
        sent.push({ url, method: init.method, body: JSON.parse(String(init.body)) });
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });
    await f.closePullRequest({ repo: "acme/api", pr: 9 });
    expect(sent).toEqual([{ url: "https://api.github.com/repos/acme/api/pulls/9", method: "PATCH", body: { state: "closed" } }]);
  });
});

describe("conditional requests", () => {
  it("sends the last ETag and reuses the cached body on 304, which GitHub doesn't count against the rate limit", async () => {
    const sent: (string | null)[] = [];
    let merged = false;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const path = url.replace("https://api.github.com", "");
      const tag = (init.headers as Record<string, string>)["if-none-match"] ?? null;
      sent.push(tag);
      const etag = `"${path}-${merged}"`;
      if (tag === etag) return new Response(null, { status: 304 });
      const data = path.endsWith("/reviews?per_page=100") ? [] : { state: merged ? "closed" : "open", merged, mergeable: merged ? null : true, additions: 1, deletions: 0 };
      return new Response(JSON.stringify(data), { status: 200, headers: { etag } });
    }) as typeof fetch;
    const f = new GitHubForge(new TokenAuth("t"), { fetch: fetchImpl });
    expect((await f.pullRequestStatus({ repo: "acme/api", pr: 7 })).state).toBe("open");
    expect((await f.pullRequestStatus({ repo: "acme/api", pr: 7 })).state).toBe("open");
    expect(sent).toEqual([null, null, '"/repos/acme/api/pulls/7-false"', '"/repos/acme/api/pulls/7/reviews?per_page=100-false"']);
    merged = true;
    expect((await f.pullRequestStatus({ repo: "acme/api", pr: 7 })).state).toBe("merged");
  });

  it("asks afresh while GitHub hasn't worked out whether an open pull request merges", async () => {
    const sent: (string | null)[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const path = url.replace("https://api.github.com", "");
      if (path.endsWith("/reviews?per_page=100")) return new Response("[]", { status: 200 });
      sent.push((init.headers as Record<string, string>)["if-none-match"] ?? null);
      return new Response(JSON.stringify({ state: "open", merged: false, mergeable: null, additions: 1, deletions: 0 }), { status: 200, headers: { etag: '"same"' } });
    }) as typeof fetch;
    const f = new GitHubForge(new TokenAuth("t"), { fetch: fetchImpl });
    expect((await f.pullRequestStatus({ repo: "acme/api", pr: 7 })).mergeable).toBe("unknown");
    expect((await f.pullRequestStatus({ repo: "acme/api", pr: 7 })).mergeable).toBe("unknown");
    // No If-None-Match: a 304 would repeat "not worked out yet" for as long as the ETag stands.
    expect(sent).toEqual([null, null]);
  });
});

describe("CI status", () => {
  const runs = (n: number, extra: Record<string, unknown> = {}) =>
    Array.from({ length: n }, (_, i) => ({ name: `job-${i}`, status: "completed", conclusion: "success", ...extra }));
  const noStatuses = { state: "pending", total_count: 0, statuses: [] };

  it("counts passed checks", async () => {
    const f = forge({
      "/repos/acme/api/commits/abc/check-runs?per_page=100&page=1": {
        total_count: 3,
        check_runs: [
          { name: "unit", status: "completed", conclusion: "success" },
          { name: "lint", status: "completed", conclusion: "failure", output: { summary: "2 errors" } },
          { name: "docs", status: "completed", conclusion: "skipped" },
        ],
      },
      "/repos/acme/api/commits/abc/status?per_page=100&page=1": noStatuses,
    });
    expect(await f.ciStatus({ repo: "acme/api", ref: "abc" })).toMatchObject({ state: "failure", checks: { passed: 2, total: 3 } });
  });

  it("fails on a failing commit status even when every check run passed", async () => {
    const f = forge({
      "/repos/acme/api/commits/abc/check-runs?per_page=100&page=1": { total_count: 1, check_runs: runs(1) },
      "/repos/acme/api/commits/abc/status?per_page=100&page=1": {
        state: "failure",
        total_count: 1,
        statuses: [{ context: "ci/jenkins", state: "failure", description: "Build #812 failed", target_url: "https://jenkins.example/812" }],
      },
    });
    const status = await f.ciStatus({ repo: "acme/api", ref: "abc" });
    expect(status).toMatchObject({ state: "failure", checks: { passed: 1, total: 2 } });
    expect(status.failures).toBe("- ci/jenkins: failure\nBuild #812 failed\nhttps://jenkins.example/812");
  });

  describe("required checks (gustwork#210)", () => {
    const commit = {
      "/repos/acme/api/commits/abc/check-runs?per_page=100&page=1": {
        total_count: 3,
        check_runs: [
          { name: "build", status: "completed", conclusion: "success" },
          { name: "coverage", status: "completed", conclusion: "failure", output: { summary: "71% < 80%" } },
          { name: "preview", status: "in_progress", conclusion: null },
        ],
      },
      "/repos/acme/api/commits/abc/status?per_page=100&page=1": { state: "success", total_count: 1, statuses: [{ context: "ci/jenkins", state: "success" }] },
    };
    const classic = (contexts: string[], level = "non_admins") => ({ name: "main", protected: true, protection: { enabled: true, required_status_checks: { enforcement_level: level, contexts, checks: contexts.map((context) => ({ context, app_id: null })) } } });
    const ruleset = (contexts: string[]) => [{ type: "pull_request" }, { type: "required_status_checks", parameters: { required_status_checks: contexts.map((context) => ({ context, integration_id: 15368 })) } }];

    it("goes by classic branch protection and rulesets together", async () => {
      const f = forge({ ...commit, "/repos/acme/api/branches/main": classic(["build"]), "/repos/acme/api/rules/branches/main?per_page=100&page=1": ruleset(["ci/jenkins"]) });
      const status = await f.ciStatus({ repo: "acme/api", ref: "abc", base: "main" });
      expect(status).toMatchObject({ state: "success", failures: "", checks: { passed: 2, total: 2 } });
      expect(status.list).toEqual([
        { name: "build", state: "passed", required: true },
        { name: "coverage", state: "failed", required: false },
        { name: "preview", state: "pending", required: false },
        { name: "ci/jenkins", state: "passed", required: true },
      ]);
      expect(status.ignored).toEqual([
        { name: "coverage", state: "failed", why: "optional" },
        { name: "preview", state: "pending", why: "optional" },
      ]);
    });

    it("reads every page of a branch's rules", async () => {
      const filler = Array.from({ length: 100 }, () => ({ type: "pull_request" }));
      const f = forge({ ...commit, "/repos/acme/api/rules/branches/main?per_page=100&page=1": filler, "/repos/acme/api/rules/branches/main?per_page=100&page=2": ruleset(["build"]) });
      const status = await f.ciStatus({ repo: "acme/api", ref: "abc", base: "main" });
      // The rule on the second page makes "build" the one required check: failing coverage and running preview don't count.
      expect(status).toMatchObject({ state: "success", checks: { passed: 1, total: 1 } });
      expect(status.list).toContainEqual({ name: "build", state: "passed", required: true });
    });

    it("waits for a required check when only optional ones have reported, then counts those once it is given up on", async () => {
      const f = forge({ ...commit, "/repos/acme/api/branches/main": classic(["e2e"]) });
      const status = await f.ciStatus({ repo: "acme/api", ref: "abc", base: "main" });
      expect(status).toMatchObject({ state: "pending", awaiting: ["e2e"] });
      expect(status.none).toBeUndefined();
      // No required check reported: every check that did counts, so the failing coverage is a failure again.
      const after = await f.ciStatus({ repo: "acme/api", ref: "abc", base: "main", expectMissing: false });
      expect(after).toMatchObject({ state: "pending" });
      expect(after.awaiting).toBeUndefined();
      expect(after.ignored).toBeUndefined();
    });

    it("waits for a required check nothing has reported for yet", async () => {
      const f = forge({ ...commit, "/repos/acme/api/branches/release/1.x": classic(["build", "e2e"]) });
      const status = await f.ciStatus({ repo: "acme/api", ref: "abc", base: "release/1.x" });
      expect(status).toMatchObject({ state: "pending", failures: "" });
      expect(status.none).toBeUndefined();
      expect(status.list).toContainEqual({ name: "e2e", state: "pending", required: true });
      // "preview" is optional, so only the missing check is in the way, and the caller can stop expecting it.
      expect(status.awaiting).toEqual(["e2e"]);
      expect(await f.ciStatus({ repo: "acme/api", ref: "abc", base: "release/1.x", expectMissing: false })).toMatchObject({ state: "success", checks: { passed: 1, total: 1 } });
      // Not reported isn't the same as left out: only what failed or runs and doesn't count is listed.
      expect(status.ignored?.map((c) => c.name)).toEqual(["coverage", "preview"]);
    });

    it("counts every check when the branch requires none, protection is off, or nobody says which branch", async () => {
      for (const routes of [commit, { ...commit, "/repos/acme/api/branches/main": classic([]) }, { ...commit, "/repos/acme/api/branches/main": classic(["build"], "off") }]) {
        const status = await forge(routes).ciStatus({ repo: "acme/api", ref: "abc", base: "main" });
        expect(status).toMatchObject({ state: "pending" });
        expect(status.list?.some((c) => "required" in c)).toBe(false);
        expect(status.ignored).toBeUndefined();
      }
      const f = forge({ ...commit, "/repos/acme/api/branches/main": classic(["build"]) });
      expect((await f.ciStatus({ repo: "acme/api", ref: "abc" })).list?.some((c) => "required" in c)).toBe(false);
    });

    it("lets the ignore list leave out a required check too", async () => {
      const f = forge({ ...commit, "/repos/acme/api/branches/main": classic(["build", "preview"]) });
      expect(await f.ciStatus({ repo: "acme/api", ref: "abc", base: "main" })).toMatchObject({ state: "pending" });
      const status = await f.ciStatus({ repo: "acme/api", ref: "abc", base: "main", ignore: ["prev*"] });
      expect(status).toMatchObject({ state: "success", checks: { passed: 1, total: 1 } });
      expect(status.ignored).toContainEqual({ name: "preview", state: "pending", why: "ignored" });
    });

    it("fails the poll when the rules can't be read just now, instead of counting every check", async () => {
      const fetchImpl = (async (url: string) => {
        const path = url.replace("https://api.github.com", "");
        if (path.startsWith("/repos/acme/api/rules/")) return new Response("bad gateway", { status: 502 });
        return path in commit ? new Response(JSON.stringify(commit[path as keyof typeof commit]), { status: 200 }) : new Response("{}", { status: 404 });
      }) as typeof fetch;
      const f = new GitHubForge(new TokenAuth("t"), { fetch: fetchImpl, retry: { retries: 0 } });
      await expect(f.ciStatus({ repo: "acme/api", ref: "abc", base: "main" })).rejects.toThrow(/502/);
    });
  });

  describe("what GitHub Actions' workflow runs add to the check runs", () => {
    const sha = "569fdf8793a8cb8c289be95ed8748c7e6f52fa06";
    const runsPath = `/repos/acme/api/actions/runs?head_sha=${sha}&per_page=100&page=1`;
    type Job = [name: string, conclusion: string | null];
    /** One run of a workflow and the jobs GitHub lists for it, each with its conclusion: null while it isn't finished. */
    interface Run {
      workflow: string;
      number?: number;
      event?: string;
      status?: string;
      conclusion?: string | null;
      jobs?: Job[];
    }
    const jobs = (conclusion: string | null, ...names: string[]): Job[] => names.map((name) => [name, conclusion]);
    /** A commit with these workflow runs, their jobs, and the check runs of `others`. */
    const commit = (all: Run[], others: Record<string, unknown>[] = []): Record<string, unknown> => {
      const workflows = [...new Set(all.map((r) => r.workflow))];
      const checks = [...all.flatMap((r, i) => (r.jobs ?? []).map(([name, conclusion]) => ({ name, status: conclusion === null ? "in_progress" : "completed", conclusion, app: { slug: "github-actions" }, check_suite: { id: 100 + i } }))), ...others];
      return {
        [runsPath]: {
          total_count: all.length,
          workflow_runs: all.map((r, i) => ({ id: 900 + i, name: r.workflow, path: `.github/workflows/${r.workflow}.yml`, event: r.event ?? "pull_request", status: r.status ?? "completed", conclusion: r.conclusion ?? null, run_number: r.number ?? i + 1, workflow_id: workflows.indexOf(r.workflow), check_suite_id: 100 + i, head_sha: sha })),
        },
        [`/repos/acme/api/commits/${sha}/check-runs?per_page=100&page=1`]: { total_count: checks.length, check_runs: checks },
        [`/repos/acme/api/commits/${sha}/status?per_page=100&page=1`]: noStatuses,
      };
    };
    const verdict = (all: Run[], others?: Record<string, unknown>[], more: { ignore?: string[] } = {}) => forge(commit(all, others)).ciStatus({ repo: "acme/api", ref: sha, ...more });

    describe("a workflow that ran again on the same commit (gustwork#384)", () => {
      it("passes a real commit on which a label started every workflow a second time", async () => {
        // coder/coder 569fdf8, as GitHub's API gave it: two of the first runs were cancelled, the others ran twice.
        const contrib = [...jobs("skipped", "cla", "community-label"), ...jobs("success", "release-labels", "title")];
        const preview = jobs("skipped", "build", "comment", "deploy", "engine");
        const status = await verdict([
          { workflow: "docs-pr-preview-deploy", number: 2421, conclusion: "skipped", jobs: preview },
          { workflow: "flake-go", number: 39479, conclusion: "success", jobs: [["Flake Check", "success"]] },
          {
            workflow: "ci",
            number: 134638,
            conclusion: "success",
            jobs: [
              ...jobs("success", "Storybook", "changes", "check-build", "fmt", "gen", "lint", "lint-docs", "offlinedocs", "required", "sqlc-vet", "test-e2e", "test-go-pg (ubuntu-latest)", "test-go-pg (windows-2022)", "test-go-pg-17", "test-go-pg-macos", "test-go-race-pg", "test-go-race-pg-coderd", "test-js"),
              ...jobs("skipped", "Storybook (main)", "lint-actions", "test-go-tailnet-integration"),
            ],
          },
          { workflow: "contrib", number: 284154, event: "pull_request_target", conclusion: "success", jobs: contrib },
          { workflow: "docs-pr-preview-deploy", number: 2420, conclusion: "skipped", jobs: preview },
          { workflow: "flake-go", number: 39475, conclusion: "cancelled", jobs: [["Flake Check", "cancelled"]] },
          { workflow: "ci", number: 134634, conclusion: "cancelled" },
          { workflow: "contrib", number: 284147, event: "pull_request_target", conclusion: "success", jobs: contrib },
        ]);
        expect(status).toMatchObject({ state: "success", failures: "", checks: { passed: 30, total: 30 } });
        expect(status.list?.filter((c) => c.name === "Flake Check")).toEqual([{ name: "Flake Check", state: "passed" }]);
      });

      it("goes by the newest run of each job", async () => {
        const again = (first: string, second: string | null) => verdict([{ workflow: "ci", conclusion: first, jobs: [["test", first]] }, { workflow: "ci", conclusion: second, status: second ? "completed" : "in_progress", jobs: [["test", second]] }]);
        expect(await again("failure", "success")).toMatchObject({ state: "success", checks: { passed: 1, total: 1 } });
        expect(await again("success", "failure")).toMatchObject({ state: "failure", checks: { passed: 0, total: 1 } });
        expect(await again("failure", null)).toMatchObject({ state: "pending" });
      });

      it("keeps a job's result when the label's run skipped that job", async () => {
        const labelled = (test: string) => verdict([{ workflow: "ci", conclusion: test, jobs: [["test", test]] }, { workflow: "ci", conclusion: "success", jobs: [["test", "skipped"], ["size-label", "success"]] }]);
        expect(await labelled("failure")).toMatchObject({ state: "failure", checks: { passed: 1, total: 2 } });
        expect(await labelled("success")).toMatchObject({ state: "success", checks: { passed: 2, total: 2 } });
      });

      it("doesn't call it passed when the label's run cancelled the tests and then skipped them", async () => {
        expect(await verdict([{ workflow: "ci", conclusion: "cancelled", jobs: [["test", "cancelled"]] }, { workflow: "ci", conclusion: "skipped", jobs: [["test", "skipped"]] }])).toMatchObject({ state: "pending", unchecked: "skipped" });
      });

      it("still counts a job that somebody cancelled, and one cancelled when another failed", async () => {
        expect(await verdict([{ workflow: "ci", conclusion: "cancelled", jobs: [["test", "cancelled"]] }])).toMatchObject({ state: "failure", failures: expect.stringContaining("test: cancelled") });
        expect(await verdict([{ workflow: "ci", conclusion: "cancelled", jobs: [["test", "cancelled"]] }, { workflow: "docs", conclusion: "success", jobs: [["links", "success"]] }])).toMatchObject({ state: "failure" });
        const matrix = await verdict([{ workflow: "ci", conclusion: "failure", jobs: [["test (18)", "failure"], ["test (20)", "cancelled"]] }]);
        expect(matrix.failures).toContain("test (18): failure");
      });

      it("counts a workflow's runs for a push and for the pull request both, unless one cancelled the other", async () => {
        const both = (push: string) => verdict([{ workflow: "ci", event: "push", conclusion: push, jobs: [["test", push]] }, { workflow: "ci", conclusion: "success", jobs: [["test", "success"]] }]);
        expect(await both("success")).toMatchObject({ state: "success", checks: { passed: 2, total: 2 } });
        expect(await both("failure")).toMatchObject({ state: "failure", checks: { passed: 1, total: 2 } });
        expect(await both("cancelled")).toMatchObject({ state: "success", checks: { passed: 1, total: 1 } });
      });

      it("leaves apart what only shares a name: jobs of one run, of another workflow and of another app", async () => {
        const ci: Run = { workflow: "ci", conclusion: "failure", jobs: [["build", "failure"], ["build", "success"]] };
        expect(await verdict([ci])).toMatchObject({ state: "failure", checks: { passed: 1, total: 2 } });
        expect(await verdict([{ ...ci, jobs: [["build", "failure"]] }, { workflow: "release", conclusion: "success", jobs: [["build", "success"]] }])).toMatchObject({ state: "failure", checks: { passed: 1, total: 2 } });
        const elsewhere = { name: "build", status: "completed", conclusion: "cancelled", app: { slug: "circleci-checks" }, check_suite: { id: 7 } };
        expect(await verdict([{ ...ci, conclusion: "success", jobs: [["build", "success"]] }], [elsewhere])).toMatchObject({ state: "failure", checks: { passed: 1, total: 2 } });
      });
    });

    describe("a workflow that isn't finished (gustwork#386)", () => {
      it("waits between two linked jobs, when the first has passed and GitHub hasn't listed the second", async () => {
        const between = await verdict([{ workflow: "ci", status: "in_progress", jobs: [["build", "success"]] }]);
        expect(between).toMatchObject({ state: "pending" });
        expect(between.list).toEqual([
          { name: "build", state: "passed" },
          { name: "ci", state: "pending" },
        ]);
        // Listed and running, the job speaks for itself.
        expect((await verdict([{ workflow: "ci", status: "in_progress", jobs: [["build", "success"], ["test", null]] }])).list?.map((c) => c.name)).toEqual(["build", "test"]);
        expect(await verdict([{ workflow: "ci", conclusion: "failure", jobs: [["build", "success"], ["test", "failure"]] }])).toMatchObject({ state: "failure", checks: { passed: 1, total: 2 } });
      });

      it("waits for a workflow that is queued or held back, whose jobs aren't listed yet, unless its name is on the ignore list", async () => {
        const docs: Run = { workflow: "docs", conclusion: "success", jobs: [["links", "success"]] };
        for (const status of ["queued", "pending"]) {
          expect(await verdict([docs, { workflow: "ci", status }])).toMatchObject({ state: "pending" });
          expect(await verdict([docs, { workflow: "ci", status }], [], { ignore: ["ci"] })).toMatchObject({ state: "success", ignored: [{ name: "ci", state: "pending", why: "ignored" }] });
          const alone = await verdict([{ workflow: "ci", status }]);
          expect(alone).toMatchObject({ state: "pending" });
          expect(alone.none).toBeUndefined();
        }
      });

      it("says that a required check may still come while a workflow is running, and not when it waits for a person", async () => {
        const gate = async (run: Run) => {
          const f = forge({ ...commit([run]), "/repos/acme/api/branches/main": { protection: { enabled: true, required_status_checks: { enforcement_level: "everyone", contexts: ["all-green"] } } } });
          return f.ciStatus({ repo: "acme/api", ref: sha, base: "main" });
        };
        expect(await gate({ workflow: "ci", status: "in_progress", jobs: [["test", null]] })).toMatchObject({ state: "pending", awaiting: ["all-green"], mayStillCome: true });
        expect(await gate({ workflow: "ci", status: "in_progress", jobs: [["test", "success"]] })).toMatchObject({ state: "pending", awaiting: ["all-green"], mayStillCome: true });
        for (const run of [{ workflow: "ci", conclusion: "success", jobs: jobs("success", "test") }, { workflow: "ci", status: "waiting", jobs: jobs("success", "test") }]) {
          const status = await gate(run);
          expect(status).toMatchObject({ state: "pending", awaiting: ["all-green"] });
          expect(status.mayStillCome).toBeUndefined();
        }
        expect(await gate({ workflow: "ci", conclusion: "success", jobs: jobs("success", "test", "all-green") })).toMatchObject({ state: "success", checks: { passed: 1, total: 1 } });
      });
    });

    describe("a commit that no workflow tested", () => {
      it("says so when GitHub started none (gustwork#381)", async () => {
        expect(await verdict([])).toEqual({ state: "pending", failures: "", none: true, unchecked: "not_run" });
        // CI from elsewhere still decides.
        expect(await verdict([], [{ name: "buildkite", status: "completed", conclusion: "success", app: { slug: "buildkite" }, check_suite: { id: 7 } }])).toMatchObject({ state: "success", checks: { passed: 1, total: 1 } });
      });

      it("says that a maintainer has to approve the runs, which are started but have no job", async () => {
        const held = await verdict([{ workflow: "ci", conclusion: "action_required" }]);
        expect(held).toMatchObject({ state: "pending", none: true, stalled: expect.stringContaining("approve") });
        expect(held.unchecked).toBeUndefined();
        expect((await verdict([{ workflow: "ci", conclusion: "action_required" }, { workflow: "docs", conclusion: "success", jobs: jobs("success", "links") }])).stalled).toBeUndefined();
      });

      it("fails when GitHub couldn't start a workflow and nothing else reported", async () => {
        for (const conclusion of ["failure", "startup_failure"]) {
          const broken = await verdict([{ workflow: "ci", conclusion }]);
          expect(broken).toMatchObject({ state: "failure", checks: { passed: 0, total: 1 } });
          expect(broken.failures).toBe(`- ci: GitHub ended this workflow (${conclusion}) before it had a job. Its file, .github/workflows/ci.yml, is most likely invalid.`);
        }
        // A broken file fails on every push, so it doesn't outweigh checks that did run.
        expect(await verdict([{ workflow: "old", conclusion: "failure" }, { workflow: "ci", conclusion: "success", jobs: jobs("success", "test") }])).toMatchObject({ state: "success", checks: { passed: 1, total: 1 } });
      });

      it("says so when every job was skipped, as those that leave out drafts are (gustwork#383)", async () => {
        const drafts = await verdict([{ workflow: "ci", conclusion: "skipped", jobs: jobs("skipped", "test", "lint") }]);
        expect(drafts).toMatchObject({ state: "pending", unchecked: "skipped", list: [{ name: "test", state: "passed", skipped: true }, { name: "lint", state: "passed", skipped: true }] });
        expect(drafts.none).toBeUndefined();
        expect(await verdict([{ workflow: "ci", conclusion: "skipped", jobs: jobs("skipped", "test") }], [{ name: "coverage", status: "completed", conclusion: "neutral", app: { slug: "codecov" }, check_suite: { id: 7 } }])).toMatchObject({ state: "pending", unchecked: "skipped" });
        // One job that ran is a verdict.
        expect(await verdict([{ workflow: "ci", conclusion: "success", jobs: [["test", "skipped"], ["lint", "success"]] }])).toMatchObject({ state: "success", checks: { passed: 2, total: 2 } });
      });
    });

    describe("when GitHub doesn't say which workflows ran", () => {
      const answering = (answer: () => Response, routes: Record<string, unknown> = commit([])) => {
        const fetchImpl = (async (url: string) => {
          const path = url.replace("https://api.github.com", "");
          if (path === runsPath) return answer();
          return path in routes ? new Response(JSON.stringify(routes[path]), { status: 200 }) : new Response("{}", { status: 404 });
        }) as typeof fetch;
        return new GitHubForge(new TokenAuth("t"), { fetch: fetchImpl, retry: { retries: 0 } }).ciStatus({ repo: "acme/api", ref: sha });
      };

      it("goes by the check runs alone", async () => {
        const denied = () => new Response(JSON.stringify({ message: "Resource not accessible by integration" }), { status: 403 });
        const otherCommits = () => new Response(JSON.stringify({ total_count: 1, workflow_runs: [{ workflow_id: 1, check_suite_id: 100, head_sha: "f".repeat(40), status: "in_progress" }] }), { status: 200 });
        for (const answer of [denied, otherCommits, () => new Response("{}", { status: 404 }), () => new Response("{}", { status: 200 })]) {
          expect(await answering(answer)).toEqual({ state: "pending", failures: "", none: true });
          expect(await answering(answer, commit([{ workflow: "ci", conclusion: "success", jobs: [["test", "success"]] }]))).toMatchObject({ state: "success", checks: { passed: 1, total: 1 } });
        }
      });

      it("fails the poll on a rate limit or a server error, which is tried again", async () => {
        await expect(answering(() => new Response("bad gateway", { status: 502 }))).rejects.toThrow(/502/);
        await expect(answering(() => new Response(JSON.stringify({ message: "API rate limit exceeded" }), { status: 403, headers: { "x-ratelimit-remaining": "0" } }))).rejects.toThrow(/rate limit/);
      });
    });

    it("asks for the workflow runs with the last ETag: an answer that hasn't changed costs no rate limit", async () => {
      const routes = commit([{ workflow: "ci", status: "in_progress", jobs: [["build", "success"]] }]);
      const tags: (string | undefined)[] = [];
      const fetchImpl = (async (url: string, init: RequestInit) => {
        const path = url.replace("https://api.github.com", "");
        if (path !== runsPath) return new Response(JSON.stringify(routes[path] ?? {}), { status: path in routes ? 200 : 404 });
        const tag = (init.headers as Record<string, string>)["if-none-match"];
        tags.push(tag);
        return tag ? new Response(null, { status: 304 }) : new Response(JSON.stringify(routes[path]), { status: 200, headers: { etag: '"v1"' } });
      }) as typeof fetch;
      const f = new GitHubForge(new TokenAuth("t"), { fetch: fetchImpl });
      const first = await f.ciStatus({ repo: "acme/api", ref: sha });
      expect(first.list?.map((c) => c.name)).toEqual(["build", "ci"]);
      expect(await f.ciStatus({ repo: "acme/api", ref: sha })).toEqual(first);
      expect(tags).toEqual([undefined, '"v1"']);
    });
  });

  it("reaches a verdict from commit statuses alone", async () => {
    const routes: Record<string, unknown> = {
      "/repos/acme/api/commits/abc/check-runs?per_page=100&page=1": { total_count: 0, check_runs: [] },
      "/repos/acme/api/commits/abc/status?per_page=100&page=1": { state: "success", total_count: 1, statuses: [{ context: "buildkite", state: "success" }] },
    };
    expect(await forge(routes).ciStatus({ repo: "acme/api", ref: "abc" })).toMatchObject({ state: "success", failures: "", checks: { passed: 1, total: 1 } });
    routes["/repos/acme/api/commits/abc/status?per_page=100&page=1"] = { state: "pending", total_count: 1, statuses: [{ context: "buildkite", state: "pending" }] };
    expect(await forge(routes).ciStatus({ repo: "acme/api", ref: "abc" })).toMatchObject({ state: "pending" });
    routes["/repos/acme/api/commits/abc/status?per_page=100&page=1"] = { state: "error", total_count: 1, statuses: [{ context: "buildkite", state: "error", description: "agent lost" }] };
    expect(await forge(routes).ciStatus({ repo: "acme/api", ref: "abc" })).toMatchObject({ state: "failure", failures: "- buildkite: error\nagent lost" });
  });

  it("reads every page of check runs", async () => {
    const f = forge({
      "/repos/acme/api/commits/abc/check-runs?per_page=100&page=1": { total_count: 130, check_runs: runs(100) },
      "/repos/acme/api/commits/abc/check-runs?per_page=100&page=2": {
        total_count: 130,
        check_runs: [...runs(29), { name: "e2e", status: "completed", conclusion: "failure", output: { summary: "timeout" } }],
      },
      "/repos/acme/api/commits/abc/status?per_page=100&page=1": noStatuses,
    });
    const status = await f.ciStatus({ repo: "acme/api", ref: "abc" });
    expect(status).toMatchObject({ state: "failure", checks: { passed: 129, total: 130 } });
    expect(status.failures).toContain("e2e");
  });

  describe("a failed GitHub Actions job (#176)", () => {
    const job = { id: 501, name: "unit", status: "completed", conclusion: "failure", app: { slug: "github-actions" }, output: { summary: null, text: null, annotations_count: 2 } };
    const log = [
      "\uFEFF2026-12-07T10:00:00.1234567Z ##[group]Run pnpm test",
      "2026-12-07T10:00:01.0000000Z \u001b[31mAssertionError: expected 2 to be 3\u001b[0m",
      "2026-12-07T10:00:01.5000000Z  ❯ src/sum.test.ts:7:19",
      "2026-12-07T10:00:02.0000000Z ##[error]Process completed with exit code 1.",
      "2026-12-07T10:00:03.0000000Z Post job cleanup.",
      "2026-12-07T10:00:04.0000000Z Cleaning up orphan processes",
    ].join("\r\n");
    const annotations = [
      { path: "src/sum.test.ts", start_line: 7, annotation_level: "failure", title: "sum adds", message: "expected 2 to be 3" },
      { path: ".github", start_line: 1, annotation_level: "warning", message: "Node 20 is deprecated" },
    ];
    /** GitHub with one failed Actions job; `logs` is what the job log endpoint answers. */
    function github(logs: () => Response, runs: unknown[] = [job]) {
      const asked: string[] = [];
      const fetchImpl = (async (url: string) => {
        const path = url.replace("https://api.github.com", "");
        asked.push(path);
        const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
        if (path.includes("/check-runs?")) return json({ total_count: runs.length, check_runs: runs });
        if (path.includes("/status?")) return json(noStatuses);
        if (/\/check-runs\/\d+\/annotations/.test(path)) return json(annotations);
        if (/\/actions\/jobs\/\d+\/logs$/.test(path)) return logs();
        return new Response("{}", { status: 404 });
      }) as typeof fetch;
      return { asked, forge: new GitHubForge(new TokenAuth("t"), { fetch: fetchImpl, retry: { sleep: async () => {} } }) };
    }

    it("hands the agent the error annotations and the end of the job log", async () => {
      const gh = github(() => new Response(log, { status: 200 }));
      const status = await gh.forge.ciStatus({ repo: "acme/api", ref: "abc" });
      expect(status).toMatchObject({ state: "failure", checks: { passed: 0, total: 1 } });
      expect(status.failures).toBe(
        "- unit: failure\n\n\nsrc/sum.test.ts:7: sum adds: expected 2 to be 3\n##[group]Run pnpm test\nAssertionError: expected 2 to be 3\n ❯ src/sum.test.ts:7:19\n##[error]Process completed with exit code 1.",
      );
      expect(gh.asked).toContain("/repos/acme/api/actions/jobs/501/logs");
    });

    it("works from the summary and annotations when the installation hasn't accepted actions: read", async () => {
      const gh = github(() => new Response(JSON.stringify({ message: "Resource not accessible by integration" }), { status: 403 }), [{ ...job, output: { summary: "1 test failed", annotations_count: 2 } }]);
      const status = await gh.forge.ciStatus({ repo: "acme/api", ref: "abc" });
      expect(status).toMatchObject({ state: "failure", checks: { passed: 0, total: 1 } });
      expect(status.failures).toBe("- unit: failure\n1 test failed\n\nsrc/sum.test.ts:7: sum adds: expected 2 to be 3");
    });

    it("still gives a verdict when the log can't be read at all", async () => {
      for (const logs of [() => new Response("gone", { status: 410 }), () => { throw new TypeError("fetch failed"); }]) {
        const gh = github(logs, [{ ...job, output: { summary: "1 test failed" } }]);
        expect(await gh.forge.ciStatus({ repo: "acme/api", ref: "abc" })).toMatchObject({ state: "failure", failures: "- unit: failure\n1 test failed\n" });
      }
    });

    it("reads no job log for another app's check run, and no annotations when it has none", async () => {
      const gh = github(() => new Response(log, { status: 200 }), [{ ...job, app: { slug: "circleci-checks" }, output: { summary: "build failed", annotations_count: 0 } }]);
      expect((await gh.forge.ciStatus({ repo: "acme/api", ref: "abc" })).failures).toBe("- unit: failure\nbuild failed\n");
      expect(gh.asked.filter((p) => p.includes("/logs") || p.includes("/annotations"))).toEqual([]);
    });

    it("reads the logs of the first five failed jobs only", async () => {
      const gh = github(() => new Response(log, { status: 200 }), Array.from({ length: 7 }, (_, i) => ({ ...job, id: 500 + i, name: `job-${i}` })));
      const status = await gh.forge.ciStatus({ repo: "acme/api", ref: "abc" });
      expect(gh.asked.filter((p) => p.endsWith("/logs"))).toHaveLength(5);
      expect(status.failures).toContain("- job-6: failure");
    });

    it("cleans a log and keeps its last 2,500 characters up to the last error", () => {
      expect(cleanLog("\uFEFF2026-12-07T10:00:00.1234567Z a\u001b[32;1mok\u001b[0m\r\n2026-12-07T10:00:01Z b")).toBe("aok\nb");
      const long = `${"x".repeat(4000)}\n##[error]boom\n${"post job cleanup\n".repeat(400)}`;
      expect(logTail(long)).toHaveLength(2500);
      expect(logTail(long).endsWith("##[error]boom")).toBe(true);
      expect(logTail(`${"y".repeat(3000)}\nlast line\n`).endsWith("last line")).toBe(true);
    });
  });

  it("reads checks alone when the installation hasn't accepted the statuses permission", async () => {
    const fetchImpl = (async (url: string) => {
      const path = url.replace("https://api.github.com", "");
      if (path.includes("/status?")) return new Response(JSON.stringify({ message: "Resource not accessible by integration" }), { status: 403 });
      return new Response(JSON.stringify({ total_count: 1, check_runs: runs(1) }), { status: 200 });
    }) as typeof fetch;
    const f = new GitHubForge(new TokenAuth("t"), { fetch: fetchImpl });
    expect(await f.ciStatus({ repo: "acme/api", ref: "abc" })).toMatchObject({ state: "success", failures: "", checks: { passed: 1, total: 1 } });
  });

  it("still fails on a rate-limited status read", async () => {
    const fetchImpl = (async (url: string) => {
      if (url.includes("/status?")) return new Response(JSON.stringify({ message: "API rate limit exceeded" }), { status: 403, headers: { "x-ratelimit-remaining": "0" } });
      return new Response(JSON.stringify({ total_count: 1, check_runs: runs(1) }), { status: 200 });
    }) as typeof fetch;
    const f = new GitHubForge(new TokenAuth("t"), { fetch: fetchImpl, retry: { sleep: async () => {} } });
    await expect(f.ciStatus({ repo: "acme/api", ref: "abc" })).rejects.toThrow(/403/);
  });

  it("waits as long as Retry-After says and reads CI again after a secondary rate limit (#175)", async () => {
    let refused = 0;
    const fetchImpl = (async (url: string) => {
      if (url.includes("/check-runs") && refused++ === 0) {
        return new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit." }), { status: 403, headers: { "retry-after": "30" } });
      }
      if (url.includes("/status?")) return new Response(JSON.stringify(noStatuses), { status: 200 });
      return new Response(JSON.stringify({ total_count: 1, check_runs: runs(1) }), { status: 200 });
    }) as typeof fetch;
    const waits: number[] = [];
    const f = new GitHubForge(new TokenAuth("t"), { fetch: fetchImpl, retry: { sleep: async (ms) => void waits.push(ms) } });
    expect(await f.ciStatus({ repo: "acme/api", ref: "abc" })).toMatchObject({ state: "success" });
    expect(waits).toEqual([30_000]);
  });

  it("reads CI again after a 429, a 502 and a dropped connection (#175)", async () => {
    const bad: (() => Response)[] = [() => new Response("", { status: 429 }), () => new Response("bad gateway", { status: 502 }), () => { throw new TypeError("fetch failed"); }];
    const fetchImpl = (async (url: string) => {
      if (url.includes("/check-runs") && bad.length) return bad.shift()!();
      if (url.includes("/status?")) return new Response(JSON.stringify(noStatuses), { status: 200 });
      return new Response(JSON.stringify({ total_count: 1, check_runs: runs(1) }), { status: 200 });
    }) as typeof fetch;
    const f = new GitHubForge(new TokenAuth("t"), { fetch: fetchImpl, retry: { sleep: async () => {} } });
    expect(await f.ciStatus({ repo: "acme/api", ref: "abc" })).toMatchObject({ state: "success" });
    expect(bad).toHaveLength(0);
  });
});
