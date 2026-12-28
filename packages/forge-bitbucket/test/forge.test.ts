import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { FakeHost } from "@gustwork/forge-conformance";
import { describe, expect, it } from "vitest";
import {
  bitbucketCodeHost,
  bitbucketWebUrl,
  bitbucketWorkspace,
  BitbucketCloudClient,
  BitbucketCloudForge,
  BitbucketDataCenterClient,
  BitbucketDataCenterForge,
  checkBitbucketToken,
  gitPrefixes,
  parseUnifiedDiff,
  placeComments,
  resolveBitbucket,
} from "../src/index";
import { tarGzFiles } from "../src/archive";
import { CLOUD_API, CLOUD_TOKEN, CLOUD_WEB, fakeBitbucketCloud, TOKEN_SCOPES } from "./fake-cloud";
import { DC_TOKEN, DC_WEB, fakeBitbucketDataCenter } from "./fake-datacenter";

function cloud(wrap?: (f: typeof fetch) => typeof fetch) {
  const host = new FakeHost();
  const repo = host.repo("acme/api", { "README.md": "# Demo\n" });
  const base = fakeBitbucketCloud(host);
  const client = new BitbucketCloudClient({ token: CLOUD_TOKEN, web: CLOUD_WEB, api: CLOUD_API, fetch: wrap ? wrap(base) : base });
  return { host, repo, forge: new BitbucketCloudForge(client, { sleep: async () => {} }) };
}

function dc(wrap?: (f: typeof fetch) => typeof fetch) {
  const host = new FakeHost();
  const repo = host.repo("PAY/api", { "README.md": "# Demo\n" });
  const base = fakeBitbucketDataCenter(host);
  const client = new BitbucketDataCenterClient({ token: DC_TOKEN, web: DC_WEB, fetch: wrap ? wrap(base) : base, retry: { sleep: async () => {} } });
  return { host, repo, forge: new BitbucketDataCenterForge(client, { sleep: async () => {} }) };
}

describe("git remotes", () => {
  it("Cloud: the repository's address, with the access token as x-token-auth's password", async () => {
    const remote = await cloud().forge.gitRemote("acme/api");
    expect(remote.url).toBe("https://bitbucket.test/acme/api.git");
    expect(Buffer.from(remote.headers.authorization!.replace("Basic ", ""), "base64").toString()).toBe(`x-token-auth:${CLOUD_TOKEN}`);
  });

  it("Data Center: /scm/ under the context path, with the token as a bearer token", async () => {
    const remote = await dc().forge.gitRemote("PAY/api");
    expect(remote).toEqual({ url: "https://git.acme.test/bitbucket/scm/pay/api.git", headers: { authorization: `Bearer ${DC_TOKEN}` } });
  });
});

describe("reviews", () => {
  it("deletes the line comments it posted when a later one fails, so nothing is left half posted", async () => {
    let posts = 0;
    const { repo, forge } = cloud((f) => (async (url: string, init: RequestInit = {}) => {
      if ((init.method ?? "GET") === "POST" && String(url).endsWith("/comments") && ++posts === 2) return new Response('{"type":"error","error":{"message":"boom"}}', { status: 500 });
      return f(url, init);
    }) as typeof fetch);
    repo.commit("gustwork/x", { "src/a.txt": "one\ntwo\n" });
    const pr = await forge.openPullRequest({ repo: "acme/api", head: "gustwork/x", base: "main", title: "t", body: "" });
    await expect(forge.postReview({ repo: "acme/api", pr: pr.number, body: "Summary", comments: [{ path: "src/a.txt", line: 1, body: "a" }, { path: "src/a.txt", line: 2, body: "b" }] })).rejects.toThrow(/500/);
    expect(repo.change(pr.number)!.comments).toEqual([]);
  });

  it("Data Center: anchors a comment as added or unchanged, on the new side", async () => {
    const anchors: unknown[] = [];
    const { repo, forge } = dc((f) => (async (url: string, init: RequestInit = {}) => {
      if ((init.method ?? "GET") === "POST" && String(url).endsWith("/comments")) anchors.push(JSON.parse(String(init.body)).anchor);
      return f(url, init);
    }) as typeof fetch);
    repo.commit("main", { "src/a.txt": "one\ntwo\n" });
    repo.commit("gustwork/x", { "src/a.txt": "one\ntwo\nthree\n" });
    const pr = await forge.openPullRequest({ repo: "PAY/api", head: "gustwork/x", base: "main", title: "t", body: "" });
    await forge.postReview({ repo: "PAY/api", pr: pr.number, body: "", comments: [{ path: "src/a.txt", line: 3, body: "added" }, { path: "src/a.txt", line: 1, body: "context" }] });
    expect(anchors).toEqual([
      { path: "src/a.txt", line: 3, lineType: "ADDED", fileType: "TO", diffType: "EFFECTIVE" },
      { path: "src/a.txt", line: 1, lineType: "CONTEXT", fileType: "TO", diffType: "EFFECTIVE" },
    ]);
  });
});

describe("Bitbucket Cloud specifics", () => {
  it("reports full commit hashes though Bitbucket hands out short ones", async () => {
    const { repo, forge } = cloud();
    const sha = repo.commit("gustwork/x", { "a.txt": "a\n" });
    const pr = await forge.openPullRequest({ repo: "acme/api", head: "gustwork/x", base: "main", title: "t", body: "" });
    expect((await forge.pullRequestStatus({ repo: "acme/api", pr: pr.number })).headSha).toBe(sha);
    expect((await forge.pullRequest({ repo: "acme/api", number: pr.number })).headSha).toBe(sha);
  });

  it("names the branch to fetch a pull request from, and refuses one from a fork", async () => {
    const { repo, forge } = cloud((f) => (async (url: string, init: RequestInit = {}) => {
      const res = await f(url, init);
      if (!String(url).endsWith("/pullrequests/2")) return res;
      const body = (await res.json()) as { source: { repository: { full_name: string } } };
      body.source.repository.full_name = "someone/api";
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch);
    repo.commit("feature/a", { "a.txt": "a\n" });
    repo.commit("feature/b", { "b.txt": "b\n" });
    await forge.openPullRequest({ repo: "acme/api", head: "feature/a", base: "main", title: "t", body: "" });
    await forge.openPullRequest({ repo: "acme/api", head: "feature/b", base: "main", title: "t", body: "" });
    expect(await forge.changeHead({ repo: "acme/api", pr: 1 })).toBe("refs/heads/feature/a");
    await expect(forge.changeHead({ repo: "acme/api", pr: 2 })).rejects.toThrow(/fork someone\/api/);
  });

  it("tries again while Bitbucket doesn't know a branch that was just pushed", async () => {
    let calls = 0;
    const { repo, forge } = cloud((f) => (async (url: string, init: RequestInit = {}) => {
      if ((init.method ?? "GET") === "POST" && String(url).endsWith("/pullrequests") && ++calls < 3) return new Response('{"type":"error","error":{"message":"Source branch \\"gustwork/x\\" not found"}}', { status: 400 });
      return f(url, init);
    }) as typeof fetch);
    repo.commit("gustwork/x", { "a.txt": "a\n" });
    expect((await forge.openPullRequest({ repo: "acme/api", head: "gustwork/x", base: "main", title: "t", body: "" })).number).toBe(1);
    expect(calls).toBe(3);
  });

  it("adds the failed Pipelines steps' logs to a failure", async () => {
    const { forge } = cloud((f) => (async (url: string, init: RequestInit = {}) => {
      const u = String(url).replace(CLOUD_API, "");
      if (u.startsWith("/repositories/acme/api/commit/abc/statuses")) return new Response(JSON.stringify({ values: [{ key: "pipe", name: "Pipeline #9", state: "FAILED", url: "https://bitbucket.org/acme/api/pipelines/results/9" }] }));
      if (u === "/repositories/acme/api/pipelines/9") return new Response(JSON.stringify({ uuid: "{p9}" }));
      if (u.startsWith("/repositories/acme/api/pipelines/%7Bp9%7D/steps/?")) return new Response(JSON.stringify({ values: [{ uuid: "{s1}", name: "test", state: { result: { name: "FAILED" } } }, { uuid: "{s2}", name: "lint", state: { result: { name: "SUCCESSFUL" } } }] }));
      if (u === "/repositories/acme/api/pipelines/%7Bp9%7D/steps/%7Bs1%7D/log") return new Response("\u001b[31mAssertionError: 2 !== 3\u001b[0m\n");
      return f(url, init);
    }) as typeof fetch);
    const status = await forge.ciStatus({ repo: "acme/api", ref: "abc" });
    expect(status.state).toBe("failure");
    expect(status.failures).toContain("[test]\nAssertionError: 2 !== 3");
    expect(status.failures).not.toContain("\u001b");
  });
});

describe("staying under Bitbucket Cloud's 1,000 requests an hour (gustwork#393)", () => {
  /** An open pull request as the worker follows it: one client while the connection stays the same, a new forge for every look. */
  async function followed(scopes: readonly string[] = TOKEN_SCOPES) {
    const host = new FakeHost();
    const repo = host.repo("acme/api", { "README.md": "# Demo\n", "a.txt": "a\n" });
    repo.commit("gustwork/x", { "a.txt": "b\n" });
    let asked: string[] = [];
    const answers = fakeBitbucketCloud(host, { scopes });
    const break_ = { path: "" };
    const newClient = () =>
      new BitbucketCloudClient({
        token: CLOUD_TOKEN,
        web: CLOUD_WEB,
        api: CLOUD_API,
        retry: { retries: 0 },
        fetch: (async (url: string, init?: RequestInit) => {
          const path = new URL(url).pathname.replace(/^\/2\.0(\/repositories\/acme\/api)?/, "").replace(/^\/commit\/.*/, "/commit");
          asked.push(path);
          return path === break_.path ? new Response("{}", { status: 502 }) : answers(url, init);
        }) as typeof fetch,
      });
    const { number: pr } = await new BitbucketCloudForge(newClient()).openPullRequest({ repo: "acme/api", head: "gustwork/x", base: "main", title: "t", body: "" });
    const client = newClient();
    const status = (c: BitbucketCloudClient) => new BitbucketCloudForge(c).pullRequestStatus({ repo: "acme/api", pr });
    /** One look: what it asks for, and what it says, which must be what a client that remembers nothing says. */
    const look = async () => {
      asked = [];
      const says = await status(client);
      const requests = [...asked];
      expect(says).toEqual(await status(newClient()));
      return { requests, says };
    };
    return { host, repo, change: repo.change(pr)!, forge: new BitbucketCloudForge(client), look, status: () => status(client), fail: (path: string) => (break_.path = path) };
  }
  const PR = "/pullrequests/1";

  it.each([
    ["with", [...TOKEN_SCOPES, "account"]],
    ["without", TOKEN_SCOPES],
  ])("asks only for the pull request itself while nothing on it changes, %s the account scope", async (_, scopes) => {
    const { look } = await followed(scopes);
    expect((await look()).requests).toEqual([PR, "/user", `${PR}/diffstat`, `${PR}/activity`, "/commit"]);
    expect((await look()).requests).toEqual([PR]);
    expect((await look()).requests).toEqual([PR]);
  });

  it("asks again for what a change can have touched, so it never says anything old", async () => {
    const { host, repo, change, look } = await followed();
    const opened = (await look()).says;
    expect(opened).toMatchObject({ mergeable: "clean", firstReviewedAt: null, quietSince: repo.commits.get(change.headSha)!.at });

    const comment = { id: host.nextId(), by: "priya", body: "Why?" };
    change.comments.push(comment);
    expect(await look()).toMatchObject({ requests: [PR, `${PR}/activity`], says: { firstReviewedAt: new Date(comment.id * 1000) } });

    const at = host.tick();
    change.reviews.push({ by: "priya", bot: false, state: "approved", sha: change.headSha, at, body: "" });
    expect(await look()).toMatchObject({ requests: [PR, `${PR}/activity`], says: { review: { state: "approved", by: ["priya"] }, approvedSha: change.headSha, quietSince: at } });

    // The base branch moves, onto the same lines.
    repo.commit("main", { "a.txt": "c\n" });
    expect(await look()).toMatchObject({ requests: [PR, `${PR}/diffstat`], says: { mergeable: "conflicting" } });

    const approvedSha = change.headSha;
    const headSha = repo.commit("gustwork/x", { "b.txt": "b\n" });
    expect(await look()).toMatchObject({ requests: [PR, `${PR}/diffstat`, `${PR}/activity`, "/commit"], says: { headSha, approvedSha, additions: 2 } });

    const mergeSha = repo.merge(change);
    expect((await look()).says).toMatchObject({ state: "merged", mergeSha, quietSince: change.closedAt });
  });

  it.each([`${PR}/diffstat`, `${PR}/activity`, "/commit", "/user"])("keeps no failure: asks for %s again when it couldn't be read", async (path) => {
    const { look, status, fail } = await followed();
    fail(path);
    await status();
    fail("");
    expect((await look()).requests).toContain(path);
    expect((await look()).requests).toEqual([PR]);
  });

  it("says that the token can't request reviewers, rather than fail on every pass of the sync", async () => {
    const problems = [expect.stringMatching(/can't request a review from priya\. A workspace access token with the account scope can$/)];
    const { forge } = await followed();
    expect(await forge.requestReviewers({ repo: "acme/api", pr: 1, reviewers: ["priya"] })).toEqual({ requested: [], problems });
    const { forge: may } = await followed([...TOKEN_SCOPES, "account"]);
    expect(await may.requestReviewers({ repo: "acme/api", pr: 1, reviewers: ["priya"] })).toEqual({ requested: ["priya"], problems: [] });
  });

  it("finds where a repository's main branch is in one request", async () => {
    const host = new FakeHost();
    const repo = host.repo("acme/api", { "README.md": "# Demo\n" });
    const asked: string[] = [];
    const answers = fakeBitbucketCloud(host, { scopes: TOKEN_SCOPES });
    const client = new BitbucketCloudClient({ token: CLOUD_TOKEN, web: CLOUD_WEB, api: CLOUD_API, fetch: (async (url: string, init?: RequestInit) => (asked.push(url), answers(url, init))) as typeof fetch });
    expect(await bitbucketCodeHost({ client, workspace: "acme" }).head("acme/api")).toEqual({ defaultBranch: "main", commit: repo.branches.get("main") });
    expect(asked).toHaveLength(1);
  });
});

describe("Bitbucket Data Center specifics", () => {
  it("opens a plain pull request on a server too old for drafts", async () => {
    const sent: Record<string, unknown>[] = [];
    const { repo, forge } = dc((f) => (async (url: string, init: RequestInit = {}) => {
      if ((init.method ?? "GET") === "POST" && String(url).endsWith("/pull-requests")) {
        const body = JSON.parse(String(init.body));
        sent.push(body);
        if ("draft" in body) return new Response('{"errors":[{"message":"Unrecognized field \\"draft\\""}]}', { status: 400 });
      }
      return f(url, init);
    }) as typeof fetch);
    repo.commit("gustwork/x", { "a.txt": "a\n" });
    expect((await forge.openPullRequest({ repo: "PAY/api", head: "gustwork/x", base: "main", title: "t", body: "" })).number).toBe(1);
    expect(sent.map((b) => "draft" in b)).toEqual([true, false]);
  });

  it("has nothing to mark ready on a server too old for drafts, and says it can't make a draft there", async () => {
    const puts: unknown[] = [];
    // Before 8.18 a pull request has no `draft` field at all.
    const { repo, forge } = dc((f) => (async (url: string, init: RequestInit = {}) => {
      if ((init.method ?? "GET") === "PUT") puts.push(JSON.parse(String(init.body)));
      const res = await f(url, init);
      if ((init.method ?? "GET") !== "GET" || !/\/pull-requests\/\d+$/.test(String(url).split("?")[0]!)) return res;
      const { draft: _draft, ...old } = (await res.json()) as Record<string, unknown>;
      return new Response(JSON.stringify(old), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch);
    repo.commit("gustwork/x", { "a.txt": "a\n" });
    const pr = await forge.openPullRequest({ repo: "PAY/api", head: "gustwork/x", base: "main", title: "t", body: "", draft: false });
    await forge.setDraft({ repo: "PAY/api", pr: pr.number, draft: false });
    await expect(forge.setDraft({ repo: "PAY/api", pr: pr.number, draft: true })).rejects.toThrow("no draft pull requests");
    expect(puts).toEqual([]);
  });

  it("keeps a pull request's description and reviewers when it is marked ready", async () => {
    const { repo, forge } = dc();
    repo.commit("gustwork/y", { "a.txt": "a\n" });
    const pr = await forge.openPullRequest({ repo: "PAY/api", head: "gustwork/y", base: "main", title: "t", body: "What it does", reviewers: ["priya"] });
    await forge.setDraft({ repo: "PAY/api", pr: pr.number, draft: false });
    expect(repo.change(pr.number)).toMatchObject({ draft: false, body: "What it does", reviewers: ["priya"], title: "t" });
  });

  it("says which commit an approval was given on, from the reviewer's last reviewed commit", async () => {
    const { repo, forge } = dc();
    const first = repo.commit("gustwork/x", { "a.txt": "a\n" });
    const pr = await forge.openPullRequest({ repo: "PAY/api", head: "gustwork/x", base: "main", title: "t", body: "" });
    repo.change(pr.number)!.reviews.push({ by: "priya", bot: false, state: "approved", sha: first, at: new Date(), body: "" });
    const next = repo.commit("gustwork/x", { "a.txt": "b\n" });
    const status = await forge.pullRequestStatus({ repo: "PAY/api", pr: pr.number });
    expect(status).toMatchObject({ headSha: next, approvedSha: first, review: { state: "approved", by: ["priya"] } });
  });

  it("keeps a pull request's description when it moves it to another base", async () => {
    const { repo, forge } = dc();
    repo.commit("gustwork/x", { "a.txt": "a\n" });
    const pr = await forge.openPullRequest({ repo: "PAY/api", head: "gustwork/x", base: "main", title: "t", body: "What and why" });
    repo.commit("release", { "r.txt": "r\n" });
    await forge.updatePullRequestBase({ repo: "PAY/api", pr: pr.number, base: "release" });
    expect(repo.change(pr.number)).toMatchObject({ base: "release", body: "What and why" });
  });

  it("finds the token's user slug through the user listing when the name isn't one", async () => {
    const client = new BitbucketDataCenterClient({
      token: "t",
      web: "https://git.acme.test",
      fetch: (async (url: string) => {
        const path = new URL(url).pathname + new URL(url).search;
        if (path.endsWith("/application-properties")) return new Response("{}", { status: 200, headers: { "x-ausername": "Priya@acme.test" } });
        if (path.includes("/users?filter=")) return Response.json({ values: [{ name: "Priya@acme.test", slug: "priya_acme.test" }] });
        return new Response('{"errors":[{"message":"No such user"}]}', { status: 404 });
      }) as typeof fetch,
    });
    expect(await client.user()).toEqual({ name: "Priya@acme.test", slug: "priya_acme.test" });
  });

  it("refuses to comment on an issue without asking: neither edition has any (gustwork#394)", async () => {
    const asked: string[] = [];
    const watch = (f: typeof fetch) => (async (url: string, init?: RequestInit) => (asked.push(String(url)), f(url, init))) as typeof fetch;
    await expect(dc(watch).forge.comment({ tracker: "bitbucket-dc", repo: "PAY/api", number: 1, url: "" })).rejects.toThrow(/no issues/);
    // A session started from an issue before Atlassian removed them still reports to it.
    await expect(cloud(watch).forge.comment({ tracker: "bitbucket", repo: "acme/api", number: 1, url: "https://bitbucket.org/acme/api/issues/1" })).rejects.toThrow("Bitbucket Cloud no longer has issues");
    expect(asked).toEqual([]);
  });
});

describe("Bitbucket Data Center required builds (gustwork#210)", () => {
  /** A Data Center whose required builds are `conditions`, or that answers that API with `status`. */
  const withConditions = (conditions: unknown[] | number) =>
    dc((f) => (async (url: string, init: RequestInit = {}) => {
      if (!String(url).includes("/rest/required-builds/")) return f(url, init);
      if (typeof conditions === "number") return new Response(JSON.stringify({ errors: [{ message: "nope" }] }), { status: conditions, headers: { "content-type": "application/json" } });
      return new Response(JSON.stringify({ values: conditions, isLastPage: true }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch);
  const matcher = (type: string, id: string) => ({ id, displayId: id, type: { id: type } });
  const pushed = (w: ReturnType<typeof dc>) => {
    const sha = w.repo.commit("gustwork/x", { "a.txt": "a\n" });
    w.repo.setCheck(sha, "BUILD", "passed");
    w.repo.setCheck(sha, "SONAR", "failed", "quality gate failed");
    return sha;
  };
  const ask = (w: ReturnType<typeof dc>, sha: string, base = "main") => w.forge.ciStatus({ repo: "PAY/api", ref: sha, branch: "gustwork/x", base });

  it("goes by the builds a condition requires for the target branch: by name, by pattern, or for every branch", async () => {
    for (const refMatcher of [matcher("BRANCH", "refs/heads/main"), matcher("PATTERN", "ma*"), matcher("PATTERN", "refs/heads/**"), matcher("ANY_REF", "ANY_REF_MATCHER_ID")]) {
      const w = withConditions([{ id: 1, buildParentKeys: ["BUILD"], refMatcher }]);
      const status = await ask(w, pushed(w));
      expect(status).toMatchObject({ state: "success", checks: { passed: 1, total: 1 } });
      expect(status.ignored).toEqual([{ name: "SONAR", state: "failed", why: "optional" }]);
    }
  });

  it("counts every build when no condition covers the branch, or it goes by the branching model", async () => {
    for (const conditions of [[], [{ id: 1, buildParentKeys: ["BUILD"], refMatcher: matcher("BRANCH", "refs/heads/release") }], [{ id: 1, buildParentKeys: ["BUILD"], refMatcher: matcher("PATTERN", "release/*") }], [{ id: 1, buildParentKeys: ["BUILD"], refMatcher: matcher("MODEL_CATEGORY", "RELEASE") }]]) {
      const w = withConditions(conditions);
      const status = await ask(w, pushed(w));
      expect(status).toMatchObject({ state: "failure", checks: { passed: 1, total: 2 } });
      expect(status.list?.some((c) => "required" in c)).toBe(false);
    }
  });

  it("leaves out a condition that exempts the source branch", async () => {
    const condition = (exempt: unknown) => ({ id: 1, buildParentKeys: ["BUILD"], refMatcher: matcher("ANY_REF", "ANY_REF_MATCHER_ID"), exemptRefMatcher: exempt });
    const exempted = withConditions([condition(matcher("PATTERN", "gustwork/*"))]);
    expect(await ask(exempted, pushed(exempted))).toMatchObject({ state: "failure", checks: { passed: 1, total: 2 } });
    const applies = withConditions([condition(matcher("PATTERN", "hotfix/*"))]);
    expect(await ask(applies, pushed(applies))).toMatchObject({ state: "success", checks: { passed: 1, total: 1 } });
  });

  it("matches a build by its plan's key, and waits for a required build that hasn't reported", async () => {
    const w = dc((f) => (async (url: string, init: RequestInit = {}) => {
      if (String(url).includes("/rest/required-builds/")) return new Response(JSON.stringify({ values: [{ id: 1, buildParentKeys: ["PLAN", "E2E"], refMatcher: matcher("ANY_REF", "x") }], isLastPage: true }), { status: 200 });
      const res = await f(url, init);
      if (!String(url).includes("/rest/build-status/")) return res;
      // Bamboo-style: each build's key is its own, its plan's key is the parent.
      const body = (await res.json()) as { values: { key: string }[] };
      return new Response(JSON.stringify({ ...body, values: body.values.map((v) => (v.key === "BUILD" ? { ...v, key: "PLAN-JOB1-42", parent: "PLAN" } : v)) }), { status: 200 });
    }) as typeof fetch);
    const sha = pushed(w);
    const status = await ask(w, sha);
    expect(status).toMatchObject({ state: "pending", awaiting: ["E2E"] });
    expect(status.list).toContainEqual({ name: "BUILD", state: "passed", required: true });
    expect(await w.forge.ciStatus({ repo: "PAY/api", ref: sha, branch: "gustwork/x", base: "main", expectMissing: false })).toMatchObject({ state: "success", checks: { passed: 1, total: 1 } });
  });

  it("counts every build on a Data Center without required builds (before 7.14), and fails the poll on a passing error", async () => {
    const old = withConditions(404);
    expect(await ask(old, pushed(old))).toMatchObject({ state: "failure", checks: { passed: 1, total: 2 } });
    const broken = withConditions(500);
    await expect(ask(broken, pushed(broken))).rejects.toThrow();
  });
});

describe("diffs", () => {
  it("reads the new-side lines a unified diff shows, renames included", () => {
    const diff = [
      "diff --git a/old name.txt b/new name.txt",
      "similarity index 80%",
      "rename from old name.txt",
      "rename to new name.txt",
      "--- a/old name.txt",
      "+++ b/new name.txt",
      "@@ -1,2 +1,3 @@",
      " keep",
      "-gone",
      "+here",
      "+also",
      "\\ No newline at end of file",
      "diff --git a/b.txt b/b.txt",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/b.txt",
      "@@ -0,0 +1 @@",
      "+b",
      "",
    ].join("\n");
    const files = parseUnifiedDiff(diff);
    expect(files.map((f) => [f.oldPath, f.newPath, f.additions, f.deletions])).toEqual([
      ["old name.txt", "new name.txt", 2, 1],
      [null, "b.txt", 1, 0],
    ]);
    expect([...files[0]!.lines]).toEqual([
      [1, "context"],
      [2, "added"],
      [3, "added"],
    ]);
    expect(placeComments(files, [{ path: "new name.txt", line: 2 }])[0]).toMatchObject({ kind: "added", oldPath: "old name.txt" });
    expect(() => placeComments(files, [{ path: "b.txt", line: 2 }])).toThrow(/b.txt:2 is not part of the diff/);
    expect(() => placeComments(files, [{ path: "c.txt", line: 1 }])).toThrow(/c.txt is not part of the diff/);
  });

  it("reads Data Center's src:// and dst:// path prefixes as git's a/ and b/", () => {
    const diff = ["diff --git src://lib/a.ts dst://lib/a.ts", "--- src://lib/a.ts", "+++ dst://lib/a.ts", "@@ -1 +1,2 @@", " x", "+y", "diff --git src://n.ts dst://n.ts", "--- /dev/null", "+++ dst://n.ts", "@@ -0,0 +1 @@", "+n", ""].join("\n");
    const files = parseUnifiedDiff(diff);
    expect(files.map((f) => [f.oldPath, f.newPath])).toEqual([
      ["lib/a.ts", "lib/a.ts"],
      [null, "n.ts"],
    ]);
    expect(placeComments(files, [{ path: "lib/a.ts", line: 2 }])[0]).toMatchObject({ kind: "added" });
  });

  it("rewrites Data Center's prefixes to git's in file headers, never in a hunk", () => {
    const dc = ['diff --git "src://a b.ts" "dst://a b.ts"', '--- "src://a b.ts"', '+++ "dst://a b.ts"', "@@ -1,2 +1,2 @@", "--- src://kept", "+++ dst://kept", ""].join("\n");
    expect(gitPrefixes(dc)).toBe(['diff --git "a/a b.ts" "b/a b.ts"', '--- "a/a b.ts"', '+++ "b/a b.ts"', "@@ -1,2 +1,2 @@", "--- src://kept", "+++ dst://kept", ""].join("\n"));
  });
});

describe("connecting", () => {
  it("reads Cloud and Data Center addresses", () => {
    expect(bitbucketWebUrl("")).toBe("https://bitbucket.org");
    expect(bitbucketWebUrl("https://bitbucket.org/acme/")).toBe("https://bitbucket.org");
    expect(bitbucketWebUrl("https://git.acme.com/bitbucket/")).toBe("https://git.acme.com/bitbucket");
    expect(() => bitbucketWebUrl("ftp://x")).toThrow(/https/);
    expect(() => bitbucketWebUrl("https://u:p@git.acme.com")).toThrow(/user name/);
  });

  it("takes the environment over what setup stored, and knows which Bitbucket it is", () => {
    expect(resolveBitbucket({}, null)).toBeNull();
    expect(resolveBitbucket({ BITBUCKET_TOKEN: "t" }, { webUrl: "https://git.acme.com", token: "s" })).toMatchObject({ kind: "bitbucket", source: "env", web: "https://bitbucket.org" });
    const stored = resolveBitbucket({}, { webUrl: "https://git.acme.com", token: "s" });
    expect(stored).toMatchObject({ kind: "bitbucket-dc", source: "database", web: "https://git.acme.com" });
    expect(stored!.client).toBeInstanceOf(BitbucketDataCenterClient);
  });

  it("checks a Data Center token and says who it is", async () => {
    const host = new FakeHost();
    const client = new BitbucketDataCenterClient({ token: DC_TOKEN, web: DC_WEB, fetch: fakeBitbucketDataCenter(host) });
    expect(await checkBitbucketToken(client)).toEqual({ kind: "bitbucket-dc", username: host.me, scopes: null, version: "9.4.0" });
    const wrong = new BitbucketDataCenterClient({ token: "nope", web: DC_WEB, fetch: fakeBitbucketDataCenter(host) });
    await expect(checkBitbucketToken(wrong)).rejects.toThrow(/rejected the token/);
  });

  it("checks a Cloud token's scopes when Bitbucket names them", async () => {
    const answer = (scopes: string) =>
      new BitbucketCloudClient({ token: "t", api: "https://api.test/2.0", fetch: (async () => new Response('{"nickname":"gustwork-bot"}', { status: 200, headers: { "x-oauth-scopes": scopes } })) as unknown as typeof fetch });
    expect(await checkBitbucketToken(answer("repository:write, pullrequest:write, webhook"))).toMatchObject({ kind: "bitbucket", username: "gustwork-bot" });
    await expect(checkBitbucketToken(answer("repository, pullrequest"))).rejects.toThrow(/missing repository:write, pullrequest:write, webhook/);
  });

  it("reads a workspace from its ID or from any address in it", () => {
    expect(bitbucketWorkspace("acme")).toBe("acme");
    expect(bitbucketWorkspace(" https://bitbucket.org/Acme/api/src/main/ ")).toBe("acme");
    expect(bitbucketWorkspace("bitbucket.org/acme")).toBe("acme");
    expect(bitbucketWorkspace(undefined)).toBe("");
    for (const wrong of ["Acme Inc", "https://git.acme.com/acme", "https://bitbucket.org/", ".."]) expect(() => bitbucketWorkspace(wrong), wrong).toThrow(/after bitbucket\.org\//);
  });

  it("keeps the workspace with the connection: from the environment, or as setup stored it", () => {
    expect(resolveBitbucket({ BITBUCKET_TOKEN: "t", BITBUCKET_WORKSPACE: "acme" }, null)).toMatchObject({ workspace: "acme" });
    const cache = new Map();
    const before = resolveBitbucket({}, { webUrl: "https://bitbucket.org", token: "s" }, cache)!;
    expect(before.workspace).toBe("");
    expect(resolveBitbucket({}, { webUrl: "https://bitbucket.org", token: "s", workspace: "acme" }, cache)).toMatchObject({ workspace: "acme" });
    // Data Center has no workspaces.
    expect(resolveBitbucket({}, { webUrl: "https://git.acme.com", token: "s", workspace: "PAY" })!.workspace).toBe("");
  });

  // No repository or project access token can have the `account` scope: it may not read who it is (gustwork#392).
  it("connects a Cloud token that may not read its own account, once it can list the workspace", async () => {
    const host = new FakeHost();
    host.repo("acme/api", { "README.md": "# Demo\n" });
    const token = (scopes: readonly string[]) => new BitbucketCloudClient({ token: CLOUD_TOKEN, web: CLOUD_WEB, api: CLOUD_API, fetch: fakeBitbucketCloud(host, { scopes }) });
    expect(await checkBitbucketToken(token(TOKEN_SCOPES), "acme")).toEqual({ kind: "bitbucket", username: "access token", scopes: [...TOKEN_SCOPES], version: null });
    expect(await checkBitbucketToken(token([...TOKEN_SCOPES, "account"]), "acme")).toMatchObject({ username: host.me });
    // A workspace that isn't there is said by name, whatever else the token may do.
    for (const scopes of [TOKEN_SCOPES, [...TOKEN_SCOPES, "account"]]) await expect(checkBitbucketToken(token(scopes), "acmee")).rejects.toThrow(/no workspace called "acmee"/);
    await expect(checkBitbucketToken(token(["repository", "webhook"]), "acme")).rejects.toThrow(/missing repository:write, pullrequest:write/);
    const wrong = new BitbucketCloudClient({ token: "nope", web: CLOUD_WEB, api: CLOUD_API, fetch: fakeBitbucketCloud(host) });
    await expect(checkBitbucketToken(wrong, "acme")).rejects.toThrow(/rejected the token/);
  });
});

describe("listing Bitbucket Cloud's repositories", () => {
  function listing(paths: string[]) {
    const host = new FakeHost();
    for (const path of paths) host.repo(path, { "README.md": "# Demo\n" });
    const asked: string[] = [];
    const base = fakeBitbucketCloud(host, { scopes: TOKEN_SCOPES });
    const fetchImpl = (async (url: string, init?: RequestInit) => (asked.push(String(url).replace(CLOUD_API, "")), base(url, init))) as typeof fetch;
    const client = new BitbucketCloudClient({ token: CLOUD_TOKEN, web: CLOUD_WEB, api: CLOUD_API, fetch: fetchImpl });
    return { host, asked, list: (workspace: string, repos: string[] = []) => bitbucketCodeHost({ client, workspace }, repos).repos };
  }
  const names = async (repos: ReturnType<ReturnType<typeof listing>["list"]>) => (await repos!()).map((r) => r.repo);

  it("lists the workspace the connection names, page by page, with where each main branch is", async () => {
    const many = Array.from({ length: 101 }, (_, i) => `acme/r${i}`);
    const { host, asked, list } = listing([...many, "other/site"]);
    const repos = await list("acme", ["other/site"])!();
    expect(repos.map((r) => r.repo)).toEqual(many);
    expect(repos[0]).toEqual({ repo: "acme/r0", defaultBranch: "main", commit: host.find("acme/r0")!.branches.get("main") });
    expect(asked).toHaveLength(2);
  });

  it("without one, lists the workspaces of the repositories Gustwork works in", async () => {
    const { list } = listing(["acme/api", "acme/web", "other/site", "third/x"]);
    expect(await names(list("", ["Acme/api", "acme/web", "other/site"]))).toEqual(["acme/api", "acme/web", "other/site"]);
    // One the token can't reach leaves the others.
    expect(await names(list("", ["gone/api", "acme/api"]))).toEqual(["acme/api", "acme/web"]);
  });

  it("never passes off a list it couldn't read as an empty one", async () => {
    const { list } = listing(["acme/api"]);
    await expect(list("acmee")!()).rejects.toThrow(/No workspace with identifier 'acmee'/);
    await expect(list("", ["gone/api", "gone-too/api"])!()).rejects.toThrow(/No workspace with identifier 'gone'/);
    // Nobody named a workspace, and Gustwork works in none: there is nothing to ask for.
    expect(list("")).toBeUndefined();
  });
});

describe("review threads", () => {
  const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json", "x-ausername": "gustwork" } });

  it("Cloud: files replies under the comment their chain leads to, and leaves out deleted comments and removed lines", async () => {
    const person = (name: string) => ({ uuid: `{${name}}`, nickname: name, type: "user" });
    const at = (n: number) => new Date(n * 1000).toISOString();
    const comments = [
      { id: 5, content: { raw: "and a third" }, user: person("sam"), created_on: at(5), parent: { id: 3 } },
      { id: 1, content: { raw: "Rename this" }, user: person("priya"), created_on: at(1), inline: { path: "a.txt", from: null, to: 4 } },
      { id: 2, content: { raw: "Why?" }, user: person("sam"), created_on: at(2), parent: { id: 1 }, inline: { path: "a.txt", from: null, to: 4 } },
      { id: 3, content: { raw: "Because" }, user: person("priya"), created_on: at(3), parent: { id: 2 } },
      { id: 4, content: { raw: "" }, user: person("sam"), created_on: at(4), parent: { id: 1 }, deleted: true },
      { id: 6, content: { raw: "This went away" }, user: person("priya"), created_on: at(6), inline: { path: "a.txt", from: 9, to: null } },
      { id: 7, content: { raw: "The whole file" }, user: person("priya"), created_on: at(7), inline: { path: "b.txt" }, resolution: { type: "comment_resolution" } },
      { id: 8, content: { raw: "" }, user: person("priya"), created_on: at(8), deleted: true },
      { id: 9, content: { raw: "to nothing" }, user: person("sam"), created_on: at(9), parent: { id: 8 } },
      { id: 10, content: { raw: "a draft" }, user: person("priya"), created_on: at(10), pending: true },
    ];
    const { forge } = cloud((base) => (async (url: string | URL | Request, init?: RequestInit) => (String(url).includes("/pullrequests/1/comments") ? json({ values: comments }) : base(url, init))) as typeof fetch);
    expect(await forge.reviewThreads({ repo: "acme/api", pr: 1 })).toEqual([
      { id: "1", path: "a.txt", line: 4, author: "priya", body: "Rename this", resolved: false, replies: [{ author: "sam", body: "Why?", own: false }, { author: "priya", body: "Because", own: false }, { author: "sam", body: "and a third", own: false }] },
      { id: "6", path: "a.txt", line: null, author: "priya", body: "This went away", resolved: false, replies: [] },
      { id: "7", path: "b.txt", line: null, author: "priya", body: "The whole file", resolved: true, replies: [] },
    ]);
  });

  it("Data Center: flattens nested replies oldest first, and gives a line only on the new side", async () => {
    const person = (name: string) => ({ name, type: "NORMAL" });
    const comment = (id: number, text: string, by: string, more: Record<string, unknown> = {}) => ({ id, version: 0, text, author: person(by), createdDate: id * 1000, state: "OPEN", comments: [], ...more });
    let gustwork = "";
    const activities = () => [
      { action: "COMMENTED", createdDate: 9000, user: person("priya"), comment: comment(9, "Old side", "priya", { state: "RESOLVED" }), commentAnchor: { path: "a.txt", line: 3, lineType: "CONTEXT", fileType: "FROM" } },
      { action: "COMMENTED", createdDate: 8000, user: person("priya"), comment: comment(8, "Removed", "priya", { anchor: { path: "a.txt", line: 2, lineType: "REMOVED", fileType: "FROM" } }) },
      // A reply some servers log on its own as well: not a thread.
      { action: "COMMENTED", createdDate: 3000, user: person("sam"), comment: comment(3, "Why?", "sam") },
      { action: "APPROVED", createdDate: 2500, user: person("sam") },
      {
        action: "COMMENTED",
        createdDate: 1000,
        user: person("priya"),
        comment: comment(1, "Rename this", "priya", { comments: [comment(5, "Later", "sam"), comment(3, "Why?", "sam", { comments: [comment(4, "Because", gustwork)] })] }),
        commentAnchor: { path: "a.txt", line: 4, lineType: "ADDED", fileType: "TO" },
      },
      { action: "COMMENTED", createdDate: 500, user: { name: "ci", type: "SERVICE" }, comment: comment(7, "Build passed", "ci", { author: { name: "ci", type: "SERVICE" } }) },
    ];
    const { forge, host } = dc((base) => (async (url: string | URL | Request, init?: RequestInit) => (String(url).includes("/pull-requests/1/activities") ? json({ values: activities(), isLastPage: true }) : base(url, init))) as typeof fetch);
    gustwork = host.me;
    expect(await forge.reviewThreads({ repo: "PAY/api", pr: 1 })).toEqual([
      { id: "1", path: "a.txt", line: 4, author: "priya", body: "Rename this", resolved: false, replies: [{ author: "sam", body: "Why?", own: false }, { author: gustwork, body: "Because", own: true }, { author: "sam", body: "Later", own: false }] },
      { id: "8", path: "a.txt", line: null, author: "priya", body: "Removed", resolved: false, replies: [] },
      { id: "9", path: "a.txt", line: null, author: "priya", body: "Old side", resolved: true, replies: [] },
    ]);
  });

  it("refuses a thread id that isn't a comment's, before asking Bitbucket", async () => {
    const asked: string[] = [];
    const spy = (base: typeof fetch) => (async (url: string | URL | Request, init?: RequestInit) => (asked.push(String(url)), base(url, init))) as typeof fetch;
    for (const thread of ["", "0", "-3", "1.5", "7/../../8", "line:7", "99999999999999999999"]) {
      await expect(cloud(spy).forge.replyToReviewThread({ repo: "acme/api", pr: 1, thread, body: "x" })).rejects.toThrow("not a Bitbucket review thread");
      await expect(dc(spy).forge.replyToReviewThread({ repo: "PAY/api", pr: 1, thread, body: "x" })).rejects.toThrow("not a Bitbucket review thread");
    }
    expect(asked).toEqual([]);
  });
});

it("fails to read an archive that is cut off halfway, and not the process with it", async () => {
  const tgz = gzipSync(randomBytes(200_000));
  const cut = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(tgz.subarray(0, 100_000)), pull: (c) => c.error(new TypeError("terminated")) });
  const read = async () => {
    for await (const _ of tarGzFiles(cut, true));
  };
  await expect(read()).rejects.toThrow();
});
