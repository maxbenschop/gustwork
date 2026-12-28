import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { RepoUnreachable } from "@gustwork/core";
import { describe, expect, it } from "vitest";
import { checkGitLabToken, cleanLog, diffLines, GitLabClient, GitLabCodeHost, GitLabError, GitLabForge, gitlabWebUrl, nextLink, resolveGitLab } from "../src/index";

const WEB = "https://gitlab.test";

/** Answers each `METHOD /path` (below /api/v4) from `routes`; anything else is GitLab's 404. */
function gitlab(routes: Record<string, unknown | ((body: any) => Response | unknown)>, sent: string[] = []) {
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? "GET"} ${url.replace(`${WEB}/api/v4`, "").replace(WEB, "")}`;
    sent.push(key);
    if (!(key in routes)) return new Response('{"message":"404 Not Found"}', { status: 404 });
    const route = routes[key];
    const out = typeof route === "function" ? route(init.body ? JSON.parse(String(init.body)) : undefined) : route;
    return out instanceof Response ? out : new Response(typeof out === "string" ? out : JSON.stringify(out), { status: 200 });
  }) as typeof fetch;
  return new GitLabForge({ token: "glpat-x", web: WEB, fetch: fetchImpl, retry: { sleep: async () => {} } }, { sleep: async () => {} });
}

const P = "/projects/acme%2Fplatform%2Fapi";

describe("the git remote", () => {
  it("keeps subgroups in the address and sends the token as a basic credential", async () => {
    const remote = await gitlab({}).gitRemote("acme/platform/api");
    expect(remote.url).toBe("https://gitlab.test/acme/platform/api.git");
    expect(Buffer.from(remote.headers.authorization!.replace("Basic ", ""), "base64").toString()).toBe("oauth2:glpat-x");
  });
});

describe("opening a merge request", () => {
  it("marks a draft with GitLab's title prefix, once", async () => {
    const titles: string[] = [];
    const f = gitlab({ [`POST ${P}/merge_requests`]: (b: any) => (titles.push(b.title), { iid: 4, web_url: `${WEB}/acme/platform/api/-/merge_requests/4` }) });
    expect(await f.openPullRequest({ repo: "acme/platform/api", head: "gustwork/x", base: "main", title: "Add retries", body: "b" })).toEqual({ number: 4, url: `${WEB}/acme/platform/api/-/merge_requests/4` });
    await f.openPullRequest({ repo: "acme/platform/api", head: "gustwork/x", base: "main", title: "Draft: Add retries", body: "b" });
    await f.openPullRequest({ repo: "acme/platform/api", head: "gustwork/x", base: "main", title: "Add retries", body: "b", draft: false });
    expect(titles).toEqual(["Draft: Add retries", "Draft: Add retries", "Add retries"]);
  });

  it("marks a draft ready by taking every draft prefix off its title, and leaves a ready one alone", async () => {
    const mr = (title: string, draft: boolean) => ({ iid: 4, title, draft });
    const titles: string[] = [];
    const put = (b: any) => (titles.push(b.title), {});
    const ready = async (title: string, draft = true) => {
      const sent: string[] = [];
      await gitlab({ [`GET ${P}/merge_requests/4`]: mr(title, draft), [`PUT ${P}/merge_requests/4`]: put }, sent).setDraft({ repo: "acme/platform/api", pr: 4, draft: false });
      return sent.filter((s) => s.startsWith("PUT")).length;
    };
    expect(await ready("Draft: Add retries")).toBe(1);
    expect(await ready("[Draft] draft: Add retries: a draft: of sorts")).toBe(1);
    // Already ready: nothing is sent, so the title is never touched.
    expect(await ready("Add retries", false)).toBe(0);
    expect(titles).toEqual(["Add retries", "Add retries: a draft: of sorts"]);
    // And back: one prefix, in front of the title as it is.
    await gitlab({ [`GET ${P}/merge_requests/4`]: mr("Add retries", false), [`PUT ${P}/merge_requests/4`]: put }).setDraft({ repo: "acme/platform/api", pr: 4, draft: true });
    expect(titles.at(-1)).toBe("Draft: Add retries");
  });

  it("tries again when GitLab doesn't know a branch that was just pushed", async () => {
    let calls = 0;
    const f = gitlab({
      [`POST ${P}/merge_requests`]: () => (++calls < 3 ? new Response('{"message":{"source_branch":["does not exist"]}}', { status: 400 }) : { iid: 9, web_url: "u" }),
    });
    expect((await f.openPullRequest({ repo: "acme/platform/api", head: "gustwork/x", base: "main", title: "t", body: "" })).number).toBe(9);
    expect(calls).toBe(3);
  });

  it("gives up on any other refusal at once", async () => {
    let calls = 0;
    const f = gitlab({ [`POST ${P}/merge_requests`]: () => (calls++, new Response('{"message":["Another open merge request already exists for this source branch: !3"]}', { status: 409 })) });
    await expect(f.openPullRequest({ repo: "acme/platform/api", head: "gustwork/x", base: "main", title: "t", body: "" })).rejects.toThrow(/409/);
    expect(calls).toBe(1);
  });
});

describe("CI status", () => {
  const statuses = (list: unknown[], extra: Record<string, unknown> = {}) => gitlab({ [`GET ${P}/repository/commits/abc/statuses?per_page=100`]: list, ...extra });

  it("ignores manual jobs nobody started, and counts a failure that is allowed as passed", async () => {
    const f = statuses([
      { id: 1, name: "unit", status: "success" },
      { id: 2, name: "deploy", status: "manual" },
      { id: 3, name: "audit", status: "failed", allow_failure: true },
      { id: 4, name: "docs", status: "skipped" },
    ]);
    expect(await f.ciStatus({ repo: "acme/platform/api", ref: "abc" })).toMatchObject({ state: "success", failures: "", checks: { passed: 3, total: 3 } });
  });

  it("is pending while a later stage waits", async () => {
    expect((await statuses([{ id: 1, name: "build", status: "success" }, { id: 2, name: "test", status: "created" }]).ciStatus({ repo: "acme/platform/api", ref: "abc" })).state).toBe("pending");
    expect((await statuses([{ id: 1, name: "build", status: "success" }, { id: 2, name: "scan", status: "waiting_for_callback" }]).ciStatus({ repo: "acme/platform/api", ref: "abc" })).state).toBe("pending");
  });

  it("counts a cancelled job that is allowed to fail as passed, as GitLab does", async () => {
    const f = statuses([{ id: 1, name: "unit", status: "success", allow_failure: false }, { id: 2, name: "govulncheck", status: "canceled", allow_failure: true }]);
    expect(await f.ciStatus({ repo: "acme/platform/api", ref: "abc" })).toMatchObject({ state: "success", checks: { passed: 2, total: 2 } });
  });

  it("doesn't call a commit tested when every job was skipped", async () => {
    const f = statuses([{ id: 1, name: "unit", status: "skipped" }, { id: 2, name: "lint", status: "skipped" }]);
    expect(await f.ciStatus({ repo: "acme/platform/api", ref: "abc" })).toMatchObject({ state: "pending", unchecked: "skipped" });
  });

  it("reports failed and cancelled jobs with the end of the job's log, cleaned", async () => {
    const f = statuses(
      [
        { id: 11, name: "unit", status: "failed", description: null },
        { id: 12, name: "e2e", status: "canceled" },
        { id: 13, name: "lint", status: "success" },
      ],
      { [`GET ${P}/jobs/11/trace`]: "section_start:1700000000:step_script\r\u001b[0K\u001b[31;1mFAIL\u001b[0;m src/a.test.ts\nexpected 2 to be 3\n" },
    );
    const status = await f.ciStatus({ repo: "acme/platform/api", ref: "abc" });
    expect(status).toMatchObject({ state: "failure", checks: { passed: 1, total: 3 } });
    expect(status.failures).toContain("- unit: failed");
    expect(status.failures).toContain("FAIL src/a.test.ts\nexpected 2 to be 3");
    expect(status.failures).not.toContain("section_start");
    expect(status.failures).toContain("- e2e: canceled");
  });

  it("reports the failed jobs of the child pipeline a job started, which has no log of its own", async () => {
    const f = statuses([{ id: 21, name: "services", status: "failed", pipeline_id: 20 }], {
      [`GET ${P}/jobs/21/trace`]: "",
      [`GET ${P}/pipelines/20/bridges?per_page=100`]: [{ id: 21, downstream_pipeline: { id: 30, project_id: 1 } }],
      "GET /projects/1/pipelines/30/jobs?scope[]=failed&per_page=100": [{ id: 31, name: "unit" }, { id: 32, name: "audit", allow_failure: true }],
      "GET /projects/1/jobs/31/trace": "expected 2 to be 3\n",
    });
    const status = await f.ciStatus({ repo: "acme/platform/api", ref: "abc" });
    expect(status.failures).toContain("- services: failed");
    expect(status.failures).toContain("In the pipeline it started, unit failed:\nexpected 2 to be 3");
    expect(status.failures).not.toContain("audit");
    expect(status.cancelled).toBeUndefined();
  });

  it("says when every job that failed was cancelled", async () => {
    const at = { repo: "acme/platform/api", ref: "abc" };
    expect((await statuses([{ id: 1, name: "unit", status: "canceled" }, { id: 2, name: "lint", status: "success" }]).ciStatus(at)).cancelled).toBe(true);
    expect((await statuses([{ id: 1, name: "unit", status: "canceled" }, { id: 2, name: "lint", status: "failed" }]).ciStatus(at)).cancelled).toBeUndefined();
  });

  describe("a commit nothing reported on (gustwork#461)", () => {
    const at = { repo: "acme/platform/api", ref: "abc" };
    const MADE = `GET ${P}/pipelines?sha=abc&per_page=1`;
    const made = (status: string, over: Record<string, unknown> = {}) => ({ [MADE]: [{ id: 20, sha: "abc", ref: "gustwork/x", status }], [`GET ${P}/pipelines/20`]: { id: 20, status, yaml_errors: null, ...over } });

    it("says that nothing ran when GitLab made no pipeline, or one it skipped at once", async () => {
      expect(await statuses([], { [MADE]: [] }).ciStatus(at)).toEqual({ state: "pending", failures: "", none: true, unchecked: "not_run" });
      expect(await statuses([], made("skipped")).ciStatus(at)).toMatchObject({ none: true, unchecked: "not_run" });
    });

    it("doesn't say so while a pipeline has no jobs yet, or when GitLab won't tell", async () => {
      expect(await statuses([], made("created")).ciStatus(at)).toEqual({ state: "pending", failures: "", none: true });
      expect(await statuses([]).ciStatus(at)).toEqual({ state: "pending", failures: "", none: true });
      await expect(statuses([], { [MADE]: () => new Response("Bad gateway", { status: 502 }) }).ciStatus(at)).rejects.toThrow(/502/);
    });

    it("fails with GitLab's words when the CI configuration can't be read, which leaves no job to report", async () => {
      const status = await statuses([], made("failed", { yaml_errors: "jobs:unit config should implement the script:, run:, or trigger: keyword" })).ciStatus(at);
      expect(status).toMatchObject({ state: "failure", checks: { passed: 0, total: 1 } });
      expect(status.failures).toBe("- pipeline: GitLab can't run this commit's CI configuration\njobs:unit config should implement the script:, run:, or trigger: keyword");
      // One that failed for another reason says nothing a change to the code could fix.
      expect(await statuses([], made("failed")).ciStatus(at)).toEqual({ state: "pending", failures: "", none: true });
    });

    it("asks nothing more once a job is there", async () => {
      const sent: string[] = [];
      await gitlab({ [`GET ${P}/repository/commits/abc/statuses?per_page=100`]: [{ id: 1, name: "unit", status: "running" }] }, sent).ciStatus(at);
      expect(sent).toHaveLength(1);
    });
  });

  /*
   * A merge request's own pipeline (gustwork#389). GitLab lists jobs per commit, and a merged results pipeline
   * runs on a commit of its own: the merge of the head into the target branch.
   */
  describe("a merge request's pipeline", () => {
    const at = { repo: "acme/platform/api", ref: "abc", branch: "gustwork/x", base: "main" };
    const jobs = (sha: string, project = P) => `GET ${project}/repository/commits/${sha}/statuses?per_page=100`;
    const MRS = `GET ${P}/merge_requests?state=opened&source_branch=gustwork%2Fx&per_page=20`;
    const PIPELINES = `GET ${P}/merge_requests/5/pipelines?per_page=20`;
    const mr = (over: Record<string, unknown> = {}) => ({ iid: 5, sha: "abc", target_branch: "main", source_project_id: 1, target_project_id: 1, ...over });
    const pipeline = (id: number, over: Record<string, unknown> = {}) => ({ id, sha: "merged", ref: "refs/merge-requests/5/merge", source: "merge_request_event", status: "running", project_id: 1, ...over });
    const job = (id: number, name: string, status: string, over: Record<string, unknown> = {}) => ({ id, name, status, ref: "refs/merge-requests/5/merge", pipeline_id: 20, allow_failure: false, ...over });
    /** The merge of `head` into the target branch, as GitLab writes it: the target's commit first. */
    const merge = (head: string) => ({ id: "merged", parent_ids: ["main-head", head] });
    /** Merge request !5 at `abc`: nothing on the head itself, and a merged results pipeline with these jobs. */
    const merged = (list: unknown[], extra: Record<string, unknown> = {}, sent: string[] = []) =>
      gitlab({ [jobs("abc")]: [], [MRS]: [mr()], [PIPELINES]: [pipeline(20)], [`GET ${P}/repository/commits/merged`]: merge("abc"), [jobs("merged")]: list, ...extra }, sent);

    it("judges a merged results pipeline by its jobs, which aren't on the head commit", async () => {
      expect(await merged([job(1, "unit", "running")]).ciStatus(at)).toMatchObject({ state: "pending" });
      expect((await merged([job(1, "unit", "running")]).ciStatus(at)).none).toBeUndefined();
      expect(await merged([job(1, "unit", "success"), job(2, "lint", "success")]).ciStatus(at)).toMatchObject({ state: "success", checks: { passed: 2, total: 2 } });
      const failed = await merged([job(1, "unit", "failed"), job(2, "lint", "success")], { [`GET ${P}/jobs/1/trace`]: "expected 2 to be 3\n" }).ciStatus(at);
      expect(failed).toMatchObject({ state: "failure", checks: { passed: 1, total: 2 } });
      expect(failed.failures).toContain("- unit: failed");
      expect(failed.failures).toContain("expected 2 to be 3");
    });

    it("doesn't judge a commit by the pipeline of the one before it", async () => {
      // Just after a push: GitLab knows the new head, and the newest pipeline is still the old head's.
      const f = merged([job(1, "unit", "failed")], { [`GET ${P}/repository/commits/merged`]: merge("before") });
      expect(await f.ciStatus(at)).toMatchObject({ state: "pending", none: true });
      // And while the merge request itself is still at the old head.
      expect(await merged([job(1, "unit", "failed")], { [MRS]: [mr({ sha: "before" })] }).ciStatus(at)).toMatchObject({ state: "pending", none: true });
    });

    it("tells a merge request whose pipeline has no jobs yet from one that got none (gustwork#461)", async () => {
      const none = { [`GET ${P}/pipelines?sha=abc&per_page=1`]: [] };
      const own = { [`GET ${P}/pipelines/20`]: { id: 20, status: "created" } };
      expect((await merged([], { ...none, ...own }).ciStatus(at)).unchecked).toBeUndefined();
      // A merged results pipeline is on the merge's commit, so the list for the head alone would say that nothing ran.
      expect(await merged([], { ...none, [PIPELINES]: [] }).ciStatus(at)).toMatchObject({ none: true, unchecked: "not_run" });
      expect((await merged([], { ...none, [`GET ${P}/repository/commits/merged`]: () => new Response("{}", { status: 404 }) }).ciStatus(at)).unchecked).toBeUndefined();
    });

    it("keeps what another system posted on the head commit", async () => {
      const sonar = (status: string) => ({ id: 9, name: "sonar", status, ref: "gustwork/x", pipeline_id: 19, allow_failure: false });
      const with_ = (status: string) => merged([job(1, "unit", "success")], { [jobs("abc")]: [sonar(status)] }).ciStatus(at);
      expect(await with_("running")).toMatchObject({ state: "pending" });
      expect(await with_("failed")).toMatchObject({ state: "failure" });
      expect(await with_("success")).toMatchObject({ state: "success", checks: { passed: 2, total: 2 } });
      // Before the fix that status was all there was, and the pipeline could fail unseen.
      expect(await merged([job(1, "unit", "failed")], { [jobs("abc")]: [sonar("success")] }).ciStatus(at)).toMatchObject({ state: "failure" });
    });

    it("counts a branch's pipeline and the merge request's on the same commit, and reads that commit once", async () => {
      const sent: string[] = [];
      const detached = { ref: "refs/merge-requests/5/head" };
      const f = gitlab({ [jobs("abc")]: [job(1, "unit", "success", { ref: "gustwork/x", pipeline_id: 19 }), job(2, "unit", "failed", detached)], [MRS]: [mr()], [PIPELINES]: [pipeline(20, { sha: "abc", ...detached })] }, sent);
      expect(await f.ciStatus(at)).toMatchObject({ state: "failure", checks: { passed: 1, total: 2 } });
      expect(sent.filter((s) => s.includes("/statuses"))).toEqual([jobs("abc")]);
    });

    it("counts a job once, as the newest pipeline ran it", async () => {
      // Two pipelines on the same merge, as a second "Run pipeline" leaves them, and an older one on the head from before the target branch moved.
      const f = merged([job(1, "unit", "failed"), job(3, "unit", "success", { pipeline_id: 21 })], { [jobs("abc")]: [job(9, "unit", "canceled", { ref: "refs/merge-requests/5/head", pipeline_id: 18 })], [PIPELINES]: [pipeline(21), pipeline(20)] });
      expect(await f.ciStatus(at)).toMatchObject({ state: "success", checks: { passed: 1, total: 1 } });
      // A retry in the older pipeline doesn't bring it back.
      const retried = merged([job(8, "unit", "failed"), job(3, "unit", "success", { pipeline_id: 21 })], { [PIPELINES]: [pipeline(21), pipeline(20)] });
      expect(await retried.ciStatus(at)).toMatchObject({ state: "success" });
    });

    it("leaves a merge train's pipeline out: it tests the changes ahead in the train too", async () => {
      const sent: string[] = [];
      const f = merged([job(1, "unit", "success")], { [PIPELINES]: [pipeline(22, { sha: "train", ref: "refs/merge-requests/5/train", status: "failed" }), pipeline(20)] }, sent);
      expect(await f.ciStatus(at)).toMatchObject({ state: "success" });
      expect(sent.some((s) => s.includes("/train/"))).toBe(false);
    });

    it("goes by the merge request into the branch it was asked about, when a branch has two", async () => {
      // A stack's second merge request targets the first one's branch, not the default one.
      const f = merged([job(1, "unit", "success")], { [MRS]: [mr({ iid: 4 }), mr({ target_branch: "gustwork/step-1" })] });
      expect(await f.ciStatus({ ...at, base: "gustwork/step-1" })).toMatchObject({ state: "success" });
    });

    it("reads a pipeline that ran in the fork the merge request comes from, logs too", async () => {
      const fork = { sha: "abc", ref: "gustwork/x", project_id: 7 };
      const f = gitlab({
        [jobs("abc")]: [],
        [MRS]: [mr({ source_project_id: 7 })],
        [PIPELINES]: [pipeline(20, fork)],
        [jobs("abc", "/projects/7")]: [job(1, "unit", "failed", { ref: "gustwork/x" })],
        "GET /projects/7/jobs/1/trace": "expected 2 to be 3\n",
      });
      const status = await f.ciStatus(at);
      expect(status).toMatchObject({ state: "failure" });
      expect(status.failures).toContain("expected 2 to be 3");
    });

    it("goes by the head commit alone when the pipeline is out of the token's reach", async () => {
      const gone = () => new Response('{"message":"404 Project Not Found"}', { status: 404 });
      const f = gitlab({ [jobs("abc")]: [job(1, "sonar", "success")], [MRS]: [mr({ source_project_id: 7 })], [PIPELINES]: [pipeline(20, { sha: "abc", project_id: 7 })], [jobs("abc", "/projects/7")]: gone });
      expect(await f.ciStatus(at)).toMatchObject({ state: "success", checks: { passed: 1, total: 1 } });
      // Merge requests turned off for the project, and a commit GitLab has cleaned up.
      const off = gitlab({ [jobs("abc")]: [job(1, "unit", "success")], [MRS]: () => new Response('{"message":"403 Forbidden"}', { status: 403 }) });
      expect(await off.ciStatus(at)).toMatchObject({ state: "success" });
      expect(await merged([], { [`GET ${P}/repository/commits/merged`]: () => new Response('{"message":"404 Commit Not Found"}', { status: 404 }) }).ciStatus(at)).toMatchObject({ state: "pending", none: true });
    });

    it("fails the poll when GitLab does, so that no verdict is given on half the jobs", async () => {
      const f = merged([], { [jobs("abc")]: [job(1, "sonar", "success")], [PIPELINES]: () => new Response("bad gateway", { status: 502 }) });
      await expect(f.ciStatus(at)).rejects.toThrow(/502/);
    });
  });

  /*
   * A manual job that isn't allowed to fail stops its pipeline: GitLab shows it as blocked, and the jobs after
   * it stay `created` until someone runs it (gustwork#390).
   */
  describe("a pipeline that waits for a manual job", () => {
    const at = { repo: "acme/platform/api", ref: "abc" };
    const BLOCKED = `GET ${P}/pipelines?sha=abc&status=manual&per_page=100`;
    const job = (id: number, name: string, status: string, over: Record<string, unknown> = {}) => ({ id, name, status, ref: "gustwork/x", pipeline_id: 20, allow_failure: false, ...over });
    const unit = job(1, "unit", "success");
    const review = job(2, "deploy review app", "manual");
    const e2e = job(3, "e2e", "created");
    const project = (must: boolean) => ({ [`GET ${P}`]: { id: 1, only_allow_merge_if_pipeline_succeeds: must } });
    const blocked = [{ id: 20, sha: "abc", ref: "gustwork/x", status: "manual" }];

    it("doesn't wait for the jobs behind it when nobody has to run it, and names them", async () => {
      const f = statuses([unit, review, e2e], { [BLOCKED]: blocked, ...project(false) });
      expect(await f.ciStatus(at)).toMatchObject({ state: "success", checks: { passed: 1, total: 1 }, ignored: [{ name: "e2e", state: "pending", why: "optional" }] });
    });

    it("waits while GitLab says the pipeline is still going: a job that is about to start is `created` too", async () => {
      // `lint` needs only `unit`, which has just passed.
      const f = statuses([unit, review, job(4, "lint", "created")], { [BLOCKED]: [], ...project(false) });
      expect(await f.ciStatus(at)).toMatchObject({ state: "pending" });
      expect((await f.ciStatus(at)).ignored).toBeUndefined();
      const running = statuses([unit, review, e2e, job(4, "lint", "running")], { [BLOCKED]: [], ...project(false) });
      expect(await running.ciStatus(at)).toMatchObject({ state: "pending" });
    });

    it("is not passed when the project only merges after a passing pipeline: it says what is missing", async () => {
      const f = statuses([unit, review, e2e], { [BLOCKED]: blocked, ...project(true) });
      const status = await f.ciStatus(at);
      expect(status).toMatchObject({ state: "pending", awaiting: ["deploy review app", "e2e"] });
      expect(status.none).toBeUndefined();
      // Once the run has given up on them, the jobs that ran decide.
      expect(await f.ciStatus({ ...at, expectMissing: false })).toMatchObject({ state: "success", checks: { passed: 1, total: 1 } });
    });

    it("says so for a manual job in the last stage too, where nothing waits behind it", async () => {
      expect(await statuses([unit, review], project(true)).ciStatus(at)).toMatchObject({ state: "pending", awaiting: ["deploy review app"] });
      const free = await statuses([unit, review], project(false)).ciStatus(at);
      expect(free).toMatchObject({ state: "success", checks: { passed: 1, total: 1 } });
      expect(free.ignored).toBeUndefined();
    });

    it("asks the merge request when the project doesn't say: its group may require it", async () => {
      const mr = {
        [`GET ${P}/merge_requests?state=opened&source_branch=gustwork%2Fx&per_page=20`]: [{ iid: 5, sha: "abc", target_branch: "main", source_project_id: 1, target_project_id: 1 }],
        [`GET ${P}/merge_requests/5/pipelines?per_page=20`]: [{ id: 20, sha: "abc", ref: "gustwork/x", status: "manual", project_id: 1 }],
      };
      const checks = (status: string) => ({ "POST /api/graphql": { data: { project: { mergeRequest: { mergeabilityChecks: [{ identifier: "DRAFT_STATUS", status: "FAILED" }, { identifier: "CI_MUST_PASS", status }] } } } } });
      const ask = (graphql: Record<string, unknown>) => statuses([unit, review, e2e], { [BLOCKED]: blocked, ...project(false), ...mr, ...graphql }).ciStatus({ ...at, branch: "gustwork/x", base: "main" });
      expect(await ask(checks("FAILED"))).toMatchObject({ state: "pending", awaiting: ["deploy review app", "e2e"] });
      expect(await ask(checks("INACTIVE"))).toMatchObject({ state: "success" });
      // GitLab before 16.5 doesn't have the field: then the project's own setting is all there is.
      expect(await ask({ "POST /api/graphql": { errors: [{ message: "Field 'mergeabilityChecks' doesn't exist on type 'MergeRequest'" }] } })).toMatchObject({ state: "success" });
    });

    it("requires nothing of a branch pipeline when the merge request has a pipeline of its own", async () => {
      // GitLab judges the merge request by its own pipeline only.
      const f = statuses([job(1, "unit", "success", { ref: "refs/merge-requests/5/head", pipeline_id: 30 }), job(2, "deploy", "manual"), job(3, "smoke", "created")], {
        [BLOCKED]: blocked,
        ...project(true),
        [`GET ${P}/merge_requests?state=opened&source_branch=gustwork%2Fx&per_page=20`]: [{ iid: 5, sha: "abc", target_branch: "main", source_project_id: 1, target_project_id: 1 }],
        [`GET ${P}/merge_requests/5/pipelines?per_page=20`]: [{ id: 30, sha: "abc", ref: "refs/merge-requests/5/head", status: "success", project_id: 1 }, blocked[0]],
      });
      expect(await f.ciStatus({ ...at, branch: "gustwork/x", base: "main" })).toMatchObject({ state: "success", checks: { passed: 1, total: 1 }, ignored: [{ name: "smoke", why: "optional" }] });
    });

    it("reports a failure whatever waits, and a job on the ignore list never decides", async () => {
      expect(await statuses([job(1, "unit", "failed"), review, e2e], { [BLOCKED]: blocked, ...project(true) }).ciStatus(at)).toMatchObject({ state: "failure" });
      const f = statuses([unit, job(5, "coverage", "running"), review, e2e], { [BLOCKED]: blocked, ...project(false) });
      expect(await f.ciStatus({ ...at, ignore: ["coverage", "e2e"] })).toMatchObject({
        state: "success",
        ignored: [
          { name: "coverage", state: "pending", why: "ignored" },
          { name: "e2e", state: "pending", why: "ignored" },
        ],
      });
      // Every job that ran is on the ignore list: what waits is still not what to judge by.
      expect(await statuses([unit, review, e2e], { [BLOCKED]: blocked, ...project(false) }).ciStatus({ ...at, ignore: ["unit"] })).toMatchObject({ state: "pending", none: true, onlyIgnored: true });
    });

    it("is not tested when nothing runs until someone starts a job", async () => {
      expect(await statuses([job(1, "start CI", "manual"), job(2, "unit", "created")], { [BLOCKED]: blocked, ...project(true) }).ciStatus(at)).toMatchObject({ state: "pending", unchecked: "skipped" });
      expect(await statuses([job(1, "deploy", "manual", { allow_failure: true })]).ciStatus(at)).toMatchObject({ state: "pending", unchecked: "skipped" });
      // An optional manual job holds nothing back: the next stage starts by itself.
      expect(await statuses([job(1, "deploy", "manual", { allow_failure: true }), job(2, "unit", "created")]).ciStatus(at)).toMatchObject({ state: "pending" });
    });

    it("tells pipelines apart by their branch on a GitLab that doesn't say which one a job is in", async () => {
      const old = (j: Record<string, unknown>) => ({ ...j, pipeline_id: undefined });
      const f = statuses([old(unit), old(review), old(e2e), old(job(4, "other", "created", { ref: "refs/merge-requests/5/head" }))], { [BLOCKED]: blocked, ...project(false) });
      // `other` belongs to a pipeline that isn't blocked.
      expect(await f.ciStatus(at)).toMatchObject({ state: "pending" });
      expect(await statuses([old(unit), old(review), old(e2e)], { [BLOCKED]: blocked, ...project(false) }).ciStatus(at)).toMatchObject({ state: "success", ignored: [{ name: "e2e" }] });
    });
  });

  it("cleans terminal colours and section markers out of a log", () => {
    expect(cleanLog("a\u001b[32;1mok\u001b[0;m\nsection_end:17:x\r\u001b[0Kb")).toBe("aok\nb");
  });
});

describe("where a review comment goes", () => {
  const hunks = "@@ -1,3 +1,4 @@\n one\n-two\n+2\n+2.5\n three\n@@ -10,2 +11,3 @@\n ten\n+new\n eleven\n";

  it("maps added and unchanged lines, and nothing the diff doesn't show", () => {
    const lines = diffLines("src/a.txt", hunks);
    expect([...lines.keys()]).toEqual([1, 2, 3, 4, 11, 12, 13]);
    expect(lines.get(1)!.oldLine).toBe(1);
    expect(lines.get(2)!.oldLine).toBeNull();
    expect(lines.get(4)!.oldLine).toBe(3);
    expect(lines.get(12)!.oldLine).toBeNull();
    expect(lines.get(13)!.oldLine).toBe(11);
    // sha1("src/a.txt")_<old position>_<new line>, as GitLab computes it.
    expect(lines.get(2)!.lineCode).toBe("0d8b587aceb3b3b0f251c5b40310f8c772942dd6_3_2");
    expect(lines.get(1)!.lineCode).toBe("0d8b587aceb3b3b0f251c5b40310f8c772942dd6_1_1");
  });

  const mr = { iid: 5, author: { username: "someone" }, diff_refs: { base_sha: "b", start_sha: "s", head_sha: "h" } };

  it("sends the old line too for an unchanged line, and both ends of a range", async () => {
    const drafts: any[] = [];
    const f = gitlab({
      [`GET ${P}/merge_requests/5`]: mr,
      [`GET ${P}/merge_requests/5/diffs?per_page=100`]: [{ old_path: "src/old.txt", new_path: "src/a.txt", diff: hunks }],
      [`GET ${P}/merge_requests/5/draft_notes?per_page=100`]: [],
      [`POST ${P}/merge_requests/5/draft_notes`]: (b: any) => (drafts.push(b), { id: drafts.length, line_code: b.position ? "x" : null }),
      [`POST ${P}/merge_requests/5/draft_notes/bulk_publish`]: new Response(null, { status: 204 }),
    });
    await f.postReview({ repo: "acme/platform/api", pr: 5, body: "Summary", comments: [{ path: "src/a.txt", line: 1, body: "context" }, { path: "src/a.txt", line: 4, startLine: 2, body: "range" }] });
    expect(drafts[0].position).toEqual({ position_type: "text", base_sha: "b", start_sha: "s", head_sha: "h", old_path: "src/old.txt", new_path: "src/a.txt", new_line: 1, old_line: 1 });
    expect(drafts[1].position).toMatchObject({
      new_line: 4,
      old_line: 3,
      line_range: {
        start: { line_code: "0d8b587aceb3b3b0f251c5b40310f8c772942dd6_3_2", type: "new", new_line: 2 },
        end: { line_code: "0d8b587aceb3b3b0f251c5b40310f8c772942dd6_3_4", type: null, new_line: 4, old_line: 3 },
      },
    });
    expect(drafts[2]).toEqual({ note: "Summary" });
  });

  it("comments on the version that was reviewed when the branch has moved on", async () => {
    const drafts: any[] = [];
    const f = gitlab({
      [`GET ${P}/merge_requests/5`]: mr,
      [`GET ${P}/merge_requests/5/versions?per_page=100`]: [
        { id: 31, head_commit_sha: "h", base_commit_sha: "b", start_commit_sha: "s" },
        { id: 30, head_commit_sha: "reviewed", base_commit_sha: "b0", start_commit_sha: "s0" },
      ],
      [`GET ${P}/merge_requests/5/versions/30`]: { diffs: [{ old_path: "src/a.txt", new_path: "src/a.txt", diff: "@@ -0,0 +1,1 @@\n+one\n" }] },
      [`GET ${P}/merge_requests/5/draft_notes?per_page=100`]: [],
      [`POST ${P}/merge_requests/5/draft_notes`]: (b: any) => (drafts.push(b), { id: 1, line_code: "x" }),
      [`POST ${P}/merge_requests/5/draft_notes/bulk_publish`]: new Response(null, { status: 204 }),
    });
    await f.postReview({ repo: "acme/platform/api", pr: 5, body: "", commitId: "reviewed", comments: [{ path: "src/a.txt", line: 1, body: "c" }] });
    expect(drafts[0].position).toMatchObject({ base_sha: "b0", start_sha: "s0", head_sha: "reviewed", new_line: 1 });
  });

  it("throws away drafts a dead attempt left, and its own when GitLab doesn't place one", async () => {
    const sent: string[] = [];
    let left = [{ id: 70 }];
    const f = gitlab(
      {
        [`GET ${P}/merge_requests/5`]: mr,
        [`GET ${P}/merge_requests/5/diffs?per_page=100`]: [{ old_path: "src/a.txt", new_path: "src/a.txt", diff: hunks }],
        [`GET ${P}/merge_requests/5/draft_notes?per_page=100`]: () => left,
        [`DELETE ${P}/merge_requests/5/draft_notes/70`]: () => ((left = [{ id: 71 }]), new Response(null, { status: 204 })),
        [`DELETE ${P}/merge_requests/5/draft_notes/71`]: () => ((left = []), new Response(null, { status: 204 })),
        [`POST ${P}/merge_requests/5/draft_notes`]: { id: 71, line_code: null },
      },
      sent,
    );
    await expect(f.postReview({ repo: "acme/platform/api", pr: 5, body: "Summary", comments: [{ path: "src/a.txt", line: 2, body: "c" }] })).rejects.toThrow(/did not place the comment on src\/a.txt:2/);
    expect(sent.filter((s) => s.startsWith("DELETE"))).toEqual([`DELETE ${P}/merge_requests/5/draft_notes/70`, `DELETE ${P}/merge_requests/5/draft_notes/71`]);
    expect(sent.some((s) => s.includes("bulk_publish"))).toBe(false);
  });

  it("asks for changes on someone else's merge request, never on its own", async () => {
    const run = async (author: string) => {
      const sent: string[] = [];
      const f = gitlab(
        {
          "GET /user": { username: "gustwork-bot" },
          [`GET ${P}/merge_requests/5`]: { ...mr, author: { username: author } },
          [`GET ${P}/merge_requests/5/draft_notes?per_page=100`]: [],
          [`POST ${P}/merge_requests/5/draft_notes`]: { id: 1, line_code: null },
          [`POST ${P}/merge_requests/5/draft_notes/bulk_publish`]: new Response(null, { status: 204 }),
          "POST /api/graphql": { data: { mergeRequestRequestChanges: { errors: [] } } },
        },
        sent,
      );
      await f.postReview({ repo: "acme/platform/api", pr: 5, body: "Blocking", event: "REQUEST_CHANGES" });
      return sent.includes("POST /api/graphql");
    };
    expect(await run("someone")).toBe(true);
    expect(await run("gustwork-bot")).toBe(false);
  });
});

describe("merge request status", () => {
  const status = (mr: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    gitlab({
      "POST /api/graphql": {
        data: { project: { mergeRequest: { state: "opened", targetBranch: "main", diffHeadSha: "h2", mergedAt: null, closedAt: null, author: { username: "dana" }, diffStatsSummary: { additions: 3, deletions: 1 }, approvedBy: { nodes: [] }, reviewers: { nodes: [] }, notes: { nodes: [] }, ...mr } } },
      },
      ...extra,
    }).pullRequestStatus({ repo: "acme/platform/api", pr: 5 });

  it("says an approval was given on the version that was the head then, not the head now", async () => {
    const s = await status(
      { approvedBy: { nodes: [{ username: "priya" }] }, reviewers: { nodes: [{ username: "priya", mergeRequestInteraction: { reviewState: "APPROVED" } }] } },
      {
        [`GET ${P}/merge_requests/5/approvals`]: { approved_by: [{ user: { username: "priya" }, approved_at: "2026-12-01T11:00:00.000Z" }] },
        [`GET ${P}/merge_requests/5/versions?per_page=100`]: [
          { head_commit_sha: "h2", created_at: "2026-12-01T12:00:00.000Z" },
          { head_commit_sha: "h1", created_at: "2026-12-01T10:00:00.000Z" },
        ],
      },
    );
    expect(s).toMatchObject({ review: { state: "approved", by: ["priya"] }, headSha: "h2", approvedSha: "h1", firstReviewedAt: new Date("2026-12-01T11:00:00.000Z") });
  });

  it("lets a change request win over someone else's approval", async () => {
    const s = await status({
      approvedBy: { nodes: [{ username: "priya" }] },
      reviewers: { nodes: [{ username: "priya", mergeRequestInteraction: { reviewState: "APPROVED" } }, { username: "sam", mergeRequestInteraction: { reviewState: "REQUESTED_CHANGES" } }] },
    });
    expect(s.review).toEqual({ state: "changes_requested", by: ["sam"] });
    expect(s.approvedSha).toBeNull();
  });

  it("dates the first review from a person's comment, not the author's, a bot's or a system note", async () => {
    const note = (username: string, createdAt: string, o: { bot?: boolean; system?: boolean; body?: string } = {}) => ({ system: o.system ?? false, createdAt, body: o.body ?? "hm", author: { username, bot: o.bot ?? false } });
    const s = await status({
      notes: {
        nodes: [
          note("dana", "2026-12-01T08:00:00Z"),
          note("gustwork-bot", "2026-12-01T08:30:00Z", { bot: true }),
          note("priya", "2026-12-01T08:45:00Z", { system: true, body: "requested review from @sam" }),
          note("sam", "2026-12-01T09:00:00Z"),
          note("priya", "2026-12-01T09:30:00Z", { system: true, body: "approved this merge request" }),
        ],
      },
    });
    expect(s.firstReviewedAt).toEqual(new Date("2026-12-01T09:00:00Z"));
  });

  it("treats a merge in progress as open, and a merged one as closed at its merge", async () => {
    expect((await status({ state: "locked" })).state).toBe("open");
    expect(await status({ state: "merged", mergedAt: "2026-12-02T10:00:00Z" }, { [`GET ${P}/merge_requests/5`]: { sha: "h2" } })).toMatchObject({ state: "merged", mergedAt: new Date("2026-12-02T10:00:00Z"), closedAt: new Date("2026-12-02T10:00:00Z") });
  });

  it("names the commit a merge landed: the merge commit, else the squash commit, else the head", async () => {
    const landed = async (mr: Record<string, unknown>) => (await status({ state: "merged", mergedAt: "2026-12-02T10:00:00Z" }, { [`GET ${P}/merge_requests/5`]: mr })).mergeSha;
    expect(await landed({ merge_commit_sha: "m1", squash_commit_sha: "s1", sha: "h2" })).toBe("m1");
    expect(await landed({ merge_commit_sha: null, squash_commit_sha: "s1", sha: "h2" })).toBe("s1");
    expect(await landed({ merge_commit_sha: null, squash_commit_sha: null, sha: "h2" })).toBe("h2");
    expect((await status({})).mergeSha).toBeNull();
  });

  it("tells a project it can't see from a merge request that isn't there", async () => {
    await expect(gitlab({ "POST /api/graphql": { data: { project: null } } }).pullRequestStatus({ repo: "acme/gone", pr: 1 })).rejects.toBeInstanceOf(RepoUnreachable);
    const missing = gitlab({ "POST /api/graphql": { data: { project: { mergeRequest: null } } } }).pullRequestStatus({ repo: "acme/platform/api", pr: 99 });
    await expect(missing).rejects.toBeInstanceOf(GitLabError);
    await expect(missing).rejects.not.toBeInstanceOf(RepoUnreachable);
  });
});

describe("a project Gustwork can't reach", () => {
  const answering = (status: number, body: string, headers: Record<string, string> = {}) =>
    new GitLabForge({ token: "t", web: WEB, fetch: (async () => new Response(body, { status, headers })) as typeof fetch, retry: { sleep: async () => {} } });

  it("reports GitLab's project 404 as unreachable, everywhere, including when reading files", async () => {
    const gone = answering(404, '{"message":"404 Project Not Found"}');
    await expect(gone.findPullRequest({ repo: "acme/gone", head: "x" })).rejects.toBeInstanceOf(RepoUnreachable);
    await expect(gone.readFiles({ repo: "acme/gone", ref: "main", dir: ".gustwork/blueprints", match: () => true })).rejects.toBeInstanceOf(RepoUnreachable);
  });

  it("doesn't mistake a missing branch, a rate limit, a low role or a server error for lost access", async () => {
    for (const f of [answering(404, '{"message":"404 Branch Not Found"}'), answering(429, "Retry later", { "retry-after": "30" }), answering(403, '{"message":"403 Forbidden"}'), answering(502, "bad gateway")]) {
      const err = await f.branchHead({ repo: "acme/api", branch: "x" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GitLabError);
    }
  });

  it("waits as long as Retry-After says, then asks again (#175)", async () => {
    let calls = 0;
    const fetchImpl = (async () =>
      ++calls === 1 ? new Response("Retry later", { status: 429, headers: { "retry-after": "30" } }) : new Response(JSON.stringify({ commit: { id: "abc" } }), { status: 200 })) as typeof fetch;
    const waits: number[] = [];
    const f = new GitLabForge({ token: "t", web: WEB, fetch: fetchImpl, retry: { sleep: async (ms) => void waits.push(ms) } });
    expect(await f.branchHead({ repo: "acme/api", branch: "x" })).toBe("abc");
    expect(waits).toEqual([30_000]);
  });

  it("says how to fix a rejected token", async () => {
    await expect(answering(401, '{"message":"401 Unauthorized"}').branchHead({ repo: "acme/api", branch: "x" })).rejects.toThrow(/rejected the access token.*Admin → Setup/);
  });
});

describe("reading files", () => {
  it("refuses a file over the size limit before reading it", async () => {
    const f = gitlab({
      [`GET ${P}/repository/tree?path=.gustwork%2Fblueprints&ref=main&per_page=100`]: [{ type: "blob", name: "a.yaml", path: ".gustwork/blueprints/a.yaml" }],
      [`GET ${P}/repository/files/.gustwork%2Fblueprints%2Fa.yaml/raw?ref=main`]: new Response("x", { status: 200, headers: { "x-gitlab-size": String(64 * 1024 + 1) } }),
    });
    await expect(f.readFiles({ repo: "acme/platform/api", ref: "main", dir: ".gustwork/blueprints", match: () => true })).rejects.toThrow(/65537 bytes; the limit is 65536/);
  });
});

describe("pagination", () => {
  it("follows GitLab's next link, but only on the same GitLab", () => {
    expect(nextLink(`<${WEB}/api/v4/projects?id_after=5>; rel="next", <${WEB}/api/v4/projects>; rel="first"`, WEB)).toBe(`${WEB}/api/v4/projects?id_after=5`);
    expect(nextLink('<https://evil.example.com/api/v4/projects?page=2>; rel="next"', WEB)).toBeUndefined();
    expect(nextLink(`<${WEB}.evil.example.com/api/v4/x>; rel="next"`, WEB)).toBeUndefined();
    expect(nextLink(null, WEB)).toBeUndefined();
  });

  it("reads every page of a merge request's notes, and keeps only Gustwork's own", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ body: `n${i}`, system: false, author: { username: i % 2 ? "gustwork-bot" : "sam" } }));
    const f = gitlab({
      "GET /user": { username: "gustwork-bot" },
      [`GET ${P}/merge_requests/5/notes?sort=asc&per_page=100`]: new Response(JSON.stringify(page1), { status: 200, headers: { link: `<${WEB}/api/v4${P}/merge_requests/5/notes?page=2>; rel="next"` } }),
      [`GET ${P}/merge_requests/5/notes?page=2`]: [{ body: "last", system: false, author: { username: "gustwork-bot" } }, { body: "sys", system: true, author: { username: "gustwork-bot" } }],
    });
    const history = await f.reviewHistory({ repo: "acme/platform/api", pr: 5 });
    expect(history).toHaveLength(51);
    expect(history.at(-1)).toBe("last");
  });
});

describe("review threads", () => {
  const D = `${P}/merge_requests/5/discussions`;
  const id = (n: number) => String(n).repeat(40);
  const by = (username: string, body: string, more: Record<string, unknown> = {}) => ({ body, system: false, author: { username }, created_at: "2026-12-01T10:00:00Z", ...more });

  it("keeps the threads people started: no system notes, none by Gustwork or another bot", async () => {
    const f = gitlab({
      "GET /user": { username: "gustwork-bot" },
      [`GET ${D}?per_page=100`]: [
        { id: id(1), individual_note: true, notes: [by("priya", "approved this merge request", { system: true })] },
        { id: id(2), individual_note: false, notes: [by("gustwork-bot", "A finding", { resolvable: true, resolved: false, position: { new_path: "a.ts", new_line: 3 } }), by("priya", "Not a problem")] },
        { id: id(3), individual_note: true, notes: [by("project_7_bot_0123abcd", "Coverage went down")] },
        { id: id(4), individual_note: true, notes: [by("duo", "A suggestion", { author: { username: "duo", bot: true } })] },
        {
          id: id(5),
          individual_note: false,
          notes: [
            by("priya", "Rename this", { resolvable: true, resolved: false, position: { new_path: "a.ts", new_line: 7 } }),
            by("priya", "changed this line in version 2 of the diff", { system: true }),
            by("gustwork-bot", "Renamed."),
            by("sam", "Thanks"),
          ],
        },
      ],
    });
    expect(await f.reviewThreads({ repo: "acme/platform/api", pr: 5 })).toEqual([
      { id: id(5), path: "a.ts", line: 7, author: "priya", body: "Rename this", resolved: false, replies: [{ author: "gustwork-bot", body: "Renamed.", own: true }, { author: "sam", body: "Thanks", own: false }] },
    ]);
  });

  it("starts a thread at its first comment by a person when a system note comes first", async () => {
    const f = gitlab({
      "GET /user": { username: "gustwork-bot" },
      [`GET ${D}?per_page=100`]: [{ id: id(1), notes: [by("priya", "resolved all threads", { system: true }), by("priya", "One more thing")] }],
    });
    expect(await f.reviewThreads({ repo: "acme/platform/api", pr: 5 })).toMatchObject([{ id: id(1), author: "priya", body: "One more thing", replies: [] }]);
  });

  it("reads where a comment is, and whether it is resolved, from its first note", async () => {
    const f = gitlab({
      "GET /user": { username: "gustwork-bot" },
      [`GET ${D}?per_page=100`]: [
        { id: id(1), notes: [by("priya", "On a removed line", { resolvable: true, resolved: true, position: { old_path: "a.ts", new_path: "a.ts", old_line: 4, new_line: null } })] },
        { id: id(2), notes: [by("priya", "On the whole change", { resolvable: false })] },
        // Not something GitLab is known to send; a note that can't be resolved is never resolved.
        { id: id(3), notes: [by("priya", "Odd", { resolvable: false, resolved: true })] },
      ],
    });
    expect((await f.reviewThreads({ repo: "acme/platform/api", pr: 5 })).map((t) => [t.path, t.line, t.resolved])).toEqual([
      ["a.ts", null, true],
      [null, null, false],
      [null, null, false],
    ]);
  });

  it("lists them oldest first, over every page", async () => {
    const f = gitlab({
      "GET /user": { username: "gustwork-bot" },
      [`GET ${D}?per_page=100`]: new Response(JSON.stringify([{ id: id(2), notes: [by("priya", "second", { created_at: "2026-12-02T10:00:00Z" })] }]), { status: 200, headers: { link: `<${WEB}/api/v4${D}?page=2>; rel="next"` } }),
      [`GET ${D}?page=2`]: [{ id: id(1), notes: [by("sam", "first")] }],
    });
    expect((await f.reviewThreads({ repo: "acme/platform/api", pr: 5 })).map((t) => t.body)).toEqual(["first", "second"]);
  });

  it("answers on the discussion, and resolves nothing", async () => {
    const sent: string[] = [];
    const bodies: unknown[] = [];
    const f = gitlab({ [`POST ${D}/${id(5)}/notes`]: (b: unknown) => (bodies.push(b), new Response("{}", { status: 201 })) }, sent);
    await f.replyToReviewThread({ repo: "acme/platform/api", pr: 5, thread: id(5), body: "Renamed." });
    expect(sent).toEqual([`POST ${D}/${id(5)}/notes`]);
    expect(bodies).toEqual([{ body: "Renamed." }]);
  });

  it("refuses a thread id that isn't a discussion's, before asking GitLab anything", async () => {
    const sent: string[] = [];
    const f = gitlab({}, sent);
    for (const thread of ["../../issues/1", "line:12", `${id(5)}/../x`, "", "abc123", "A".repeat(40)]) {
      await expect(f.replyToReviewThread({ repo: "acme/platform/api", pr: 5, thread, body: "x" })).rejects.toThrow("not a GitLab review thread");
    }
    expect(sent).toEqual([]);
  });

  it("reports a project it can't see as unreachable, and a discussion that is gone as an error", async () => {
    const gone = gitlab({ "GET /user": { username: "gustwork-bot" }, [`GET ${D}?per_page=100`]: new Response('{"message":"404 Project Not Found"}', { status: 404 }) });
    await expect(gone.reviewThreads({ repo: "acme/platform/api", pr: 5 })).rejects.toBeInstanceOf(RepoUnreachable);
    const missing = gitlab({ [`POST ${D}/${id(5)}/notes`]: new Response('{"message":"404 Discussion Not Found"}', { status: 404 }) });
    const err = await missing.replyToReviewThread({ repo: "acme/platform/api", pr: 5, thread: id(5), body: "x" }).catch((e) => e);
    expect(err).toBeInstanceOf(GitLabError);
    expect(err.status).toBe(404);
  });
});

describe("connecting GitLab", () => {
  it("prefers the environment, defaults to gitlab.com and reuses the client", () => {
    const cache = new Map();
    const a = resolveGitLab({ GITLAB_TOKEN: "glpat-env" }, { webUrl: "https://gitlab.example.com", token: "glpat-db" }, cache);
    expect(a).toMatchObject({ source: "env", web: "https://gitlab.com" });
    expect(resolveGitLab({ GITLAB_TOKEN: "glpat-env" }, null, cache)!.client).toBe(a!.client);
    expect(resolveGitLab({}, { webUrl: "https://gitlab.example.com/gitlab/", token: "glpat-db" })).toMatchObject({ source: "database", web: "https://gitlab.example.com/gitlab" });
    expect(resolveGitLab({}, null)).toBeNull();
  });

  it("refuses addresses that aren't a plain web address", () => {
    expect(gitlabWebUrl("")).toBe("https://gitlab.com");
    expect(gitlabWebUrl("https://gitlab.example.com/")).toBe("https://gitlab.example.com");
    for (const bad of ["gitlab.example.com", "ftp://gitlab.example.com", "https://user:pw@gitlab.example.com", "https://gitlab.example.com/?x=1"]) expect(() => gitlabWebUrl(bad)).toThrow();
  });

  it("checks a token and says what is wrong with it", async () => {
    const client = (routes: Record<string, [number, unknown]>) =>
      new GitLabClient({
        token: "t",
        web: WEB,
        fetch: (async (url: string) => {
          const [status, body] = routes[url.replace(`${WEB}/api/v4`, "")] ?? [404, { message: "404 Not Found" }];
          return new Response(JSON.stringify(body), { status });
        }) as typeof fetch,
      });
    expect(await checkGitLabToken(client({ "/user": [200, { username: "group_2_bot_ab", bot: true }], "/personal_access_tokens/self": [200, { scopes: ["api", "write_repository"], expires_at: "2027-01-01" }], "/version": [200, { version: "19.6.2" }] }))).toEqual({
      username: "group_2_bot_ab",
      bot: true,
      scopes: ["api", "write_repository"],
      expiresAt: "2027-01-01",
      version: "19.6.2",
    });
    await expect(checkGitLabToken(client({ "/user": [401, { message: "401 Unauthorized" }] }))).rejects.toThrow(/rejected the token/);
    await expect(checkGitLabToken(client({ "/user": [200, { username: "u" }], "/personal_access_tokens/self": [200, { scopes: ["read_api"] }] }))).rejects.toThrow(/needs the api scope \(it has read_api\)/);
    await expect(checkGitLabToken(client({ "/user": [200, { login: "not-gitlab" }] }))).rejects.toThrow(/didn't answer like GitLab/);
  });
});

it("fails to read an archive that is cut off halfway, and not the process with it", async () => {
  const tgz = gzipSync(randomBytes(200_000));
  const cut = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(tgz.subarray(0, 100_000)), pull: (c) => c.error(new TypeError("terminated")) });
  const host = new GitLabCodeHost({ token: "glpat-x", web: WEB, fetch: (async () => new Response(cut)) as typeof fetch });
  const read = async () => {
    for await (const _ of host.files("acme/api", "0".repeat(40)));
  };
  await expect(read()).rejects.toThrow();
});
