import { describe, expect, it } from "vitest";
import { AzureDevOpsClient, AzureDevOpsForge } from "../src/index";

/**
 * Reading CI in a busy project, for a draft nobody validates, and on an older server
 * (gustwork#201). The stand-in pages as Azure DevOps does: builds by `$top` and a continuation
 * token, pull requests by `$top` and `$skip`.
 */
const WEB = "https://ado.test";
const REPO = "acme/Payments/api";
const SHA = "a".repeat(40);
const other = (i: number) => i.toString(16).padStart(40, "0");

interface Build {
  id: number;
  status: string;
  result?: string;
  sourceVersion: string;
  sourceBranch: string;
  definition: { id: number; name: string };
  triggerInfo?: Record<string, string>;
  parameters?: string;
}
interface Pr {
  pullRequestId: number;
  status: "active";
  isDraft: boolean;
  sourceRefName: string;
  targetRefName: string;
  lastMergeSourceCommit: { commitId: string };
}
interface World {
  /** Any order: served newest (highest id) first. */
  builds: Build[];
  prs: Pr[];
  prStatuses?: Record<number, unknown[]>;
  policies?: unknown[];
  /** The status policy listings are refused with, when they are. */
  policiesAnswer?: number;
  /** The newest REST API version the server knows. */
  newest?: string;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

function server(world: World) {
  const calls: URL[] = [];
  const fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    calls.push(url);
    const q = url.searchParams;
    const path = decodeURIComponent(url.pathname);
    if (path.endsWith("/_apis/connectionData")) return json({ authenticatedUser: { id: "me" } });
    const asked = q.get("api-version");
    if (!asked) return json({ message: "VS800006: No api-version was supplied" }, 400);
    if (parseFloat(asked) > Number(world.newest ?? "7.1")) {
      return json({ $id: "1", message: `The requested REST API version of ${asked} is out of range for this server. The latest REST API version this server supports is ${world.newest}.`, typeKey: "VssVersionOutOfRangeException" }, 400);
    }
    // Released in 7.0; 6.0 has pull request statuses as a preview only, and refuses a plain version.
    if (/\/pullrequests\/\d+\/statuses$/.test(path) && parseFloat(asked) < 7 && !asked.includes("-preview")) {
      return json({ $id: "1", message: `The requested version "${asked}" of the resource is under preview. The -preview flag must be supplied in the api-version for such requests. For example: "${asked}-preview"`, typeKey: "VssInvalidPreviewVersionException" }, 400);
    }
    if (path === "/acme/Payments/_apis/git/repositories/api") return json({ id: "repo-1", project: { id: "p-1" }, defaultBranch: "refs/heads/main" });
    if (path.endsWith(`/commits/${SHA}/statuses`)) return json({ value: [] });
    if (path === "/acme/Payments/_apis/build/builds") {
      const branch = q.get("branchName");
      const all = world.builds.filter((b) => !branch || b.sourceBranch === branch).sort((a, b) => b.id - a.id);
      const top = Number(q.get("$top"));
      const from = Number(q.get("continuationToken") ?? 0);
      return json({ value: all.slice(from, from + top) }, 200, from + top < all.length ? { "x-ms-continuationtoken": String(from + top) } : {});
    }
    if (path === "/acme/Payments/_apis/policy/configurations") return world.policiesAnswer ? json({ message: "TF401027: refused" }, world.policiesAnswer) : json({ value: world.policies ?? [] });
    if (path.endsWith("/pullrequests")) {
      const source = q.get("searchCriteria.sourceRefName");
      const all = world.prs.filter((p) => !source || p.sourceRefName === source);
      const skip = Number(q.get("$skip") ?? 0);
      return json({ value: all.slice(skip, skip + Number(q.get("$top") ?? 100)) });
    }
    const pr = /\/pullrequests\/(\d+)\/(statuses|iterations)$/.exec(path);
    if (pr) return json({ value: pr[2] === "statuses" ? (world.prStatuses?.[Number(pr[1])] ?? []) : [{ id: 1 }] });
    return json({ message: `not served: ${path}` }, 404);
  }) as typeof globalThis.fetch;
  const client = new AzureDevOpsClient({ web: WEB, organization: "acme", auth: { kind: "pat", token: "t" }, fetch, retry: { sleep: async () => {} } });
  return { calls, client, forge: new AzureDevOpsForge(client) };
}

const build = (id: number, over: Partial<Build> = {}): Build => ({ id, status: "completed", result: "succeeded", sourceVersion: other(id), sourceBranch: `refs/heads/feature-${id}`, definition: { id: 1, name: "CI" }, ...over });
/**
 * A build validation run of a pull request in Azure Repos, as the service lists it: it builds the
 * trial merge with the target branch, and names the commit it validates in `parameters` only (gustwork#395).
 */
const validation = (id: number, pr: number, of: string, over: Partial<Build> = {}): Build =>
  build(id, {
    sourceVersion: other(0xf0000 + id),
    sourceBranch: `refs/pull/${pr}/merge`,
    triggerInfo: { "pr.number": String(pr), "pr.isFork": "False" },
    parameters: JSON.stringify({ "system.pullRequest.pullRequestId": String(pr), "system.pullRequest.pullRequestIteration": "1", "system.pullRequest.sourceBranch": "refs/heads/gustwork/fix", "system.pullRequest.targetBranch": "refs/heads/main", "system.pullRequest.sourceCommitId": of }),
    ...over,
  });
const pr = (id: number, over: Partial<Pr> = {}): Pr => ({ pullRequestId: id, status: "active", isDraft: true, sourceRefName: `refs/heads/feature-${id}`, targetRefName: "refs/heads/main", lastMergeSourceCommit: { commitId: other(id) }, ...over });
/** 500 builds of other commits, all newer (higher ids) than the agent's. */
const newer = () => Array.from({ length: 500 }, (_, i) => build(1000 + i));
const buildPolicy = (scope: unknown) => ({ isEnabled: true, isDeleted: false, type: { id: "0609b952-1397-4640-95ec-e00a01b2c241" }, settings: { buildDefinitionId: 1, scope: [scope] } });

describe("builds of a commit in a busy project", () => {
  const mine = build(7, { sourceVersion: SHA, sourceBranch: "refs/heads/gustwork/fix", result: "failed" });

  it("finds the commit's build behind 500 newer ones, asking for the branch's builds only", async () => {
    const { calls, forge } = server({ builds: [...newer(), mine], prs: [] });
    expect(await forge.ciStatus({ repo: REPO, ref: SHA, branch: "gustwork/fix" })).toMatchObject({ state: "failure", checks: { passed: 0, total: 1 } });
    const asked = calls.filter((u) => u.pathname.endsWith("/build/builds"));
    expect(asked.map((u) => u.searchParams.get("branchName"))).toEqual(["refs/heads/gustwork/fix"]);
  });

  it("finds it without knowing the branch, by reading on past the first page", async () => {
    const { forge } = server({ builds: [...newer(), mine], prs: [] });
    expect(await forge.ciStatus({ repo: REPO, ref: SHA })).toMatchObject({ state: "failure", checks: { passed: 0, total: 1 } });
  });

  it("follows the pages of one busy branch", async () => {
    const busy = Array.from({ length: 450 }, (_, i) => build(1000 + i, { sourceBranch: "refs/heads/gustwork/fix" }));
    const { forge } = server({ builds: [...busy, mine], prs: [] });
    expect(await forge.ciStatus({ repo: REPO, ref: SHA, branch: "gustwork/fix" })).toMatchObject({ state: "failure" });
  });

  it("takes the newest build of each pipeline", async () => {
    const rerun = build(9, { sourceVersion: SHA, sourceBranch: "refs/heads/gustwork/fix" });
    const { forge } = server({ builds: [mine, rerun], prs: [] });
    expect(await forge.ciStatus({ repo: REPO, ref: SHA, branch: "gustwork/fix" })).toMatchObject({ state: "success", failures: "", checks: { passed: 1, total: 1 } });
  });
});

describe("the agent's pull request among 150 active ones", () => {
  // The agent's is the last of 151: past the first page of 100.
  const prs = [...Array.from({ length: 150 }, (_, i) => pr(i + 1)), pr(900, { sourceRefName: "refs/heads/gustwork/fix", lastMergeSourceCommit: { commitId: SHA } })];
  const world = (): World => ({ builds: [...newer(), validation(8, 900, SHA)], prs, prStatuses: { 900: [{ id: 1, state: "succeeded", context: { name: "sonar", genre: "quality" }, iterationId: 1 }] } });

  it("finds its build validation run and its statuses by its source branch", async () => {
    const { calls, forge } = server(world());
    expect(await forge.ciStatus({ repo: REPO, ref: SHA, branch: "gustwork/fix" })).toMatchObject({ state: "success", failures: "", checks: { passed: 2, total: 2 } });
    const listed = calls.filter((u) => u.pathname.endsWith("/pullrequests"));
    expect(listed).toHaveLength(1);
    expect(listed[0]!.searchParams.get("searchCriteria.sourceRefName")).toBe("refs/heads/gustwork/fix");
    expect(calls.filter((u) => u.pathname.endsWith("/build/builds")).map((u) => u.searchParams.get("branchName"))).toEqual(["refs/heads/gustwork/fix", "refs/pull/900/merge"]);
  });

  it("finds them without knowing the branch, by paging through the active pull requests", async () => {
    const { forge } = server(world());
    expect(await forge.ciStatus({ repo: REPO, ref: SHA })).toMatchObject({ state: "success", failures: "", checks: { passed: 2, total: 2 } });
  });
});

describe("a draft pull request nothing validates", () => {
  const draft = pr(12, { sourceRefName: "refs/heads/gustwork/fix", lastMergeSourceCommit: { commitId: SHA } });
  const status = (w: World) => server(w).forge.ciStatus({ repo: REPO, ref: SHA, branch: "gustwork/fix" });

  it("says so when the target branch has a build validation policy", async () => {
    const s = await status({ builds: [], prs: [draft], policies: [buildPolicy({ repositoryId: "repo-1", refName: "refs/heads/main", matchKind: "Exact" })] });
    expect(s).toMatchObject({ state: "pending", none: true });
    expect(s.stalled).toMatch(/pull request 12 is a draft: main has a build validation policy/);
  });

  it("counts a policy on every repository's default branch, or on a branch prefix", async () => {
    expect((await status({ builds: [], prs: [draft], policies: [buildPolicy({ repositoryId: null, matchKind: "DefaultBranch" })] })).stalled).toBeDefined();
    const release = { ...draft, targetRefName: "refs/heads/release/2" };
    expect((await status({ builds: [], prs: [release], policies: [buildPolicy({ repositoryId: "repo-1", refName: "refs/heads/release", matchKind: "Prefix" })] })).stalled).toBeDefined();
  });

  it("just waits when the policy is another branch's or repository's, is off, or the pull request is published", async () => {
    const plain = { state: "pending", failures: "", none: true };
    const main = { repositoryId: "repo-1", refName: "refs/heads/main", matchKind: "Exact" };
    expect(await status({ builds: [], prs: [draft], policies: [] })).toEqual(plain);
    expect(await status({ builds: [], prs: [draft], policies: [buildPolicy({ ...main, refName: "refs/heads/release" })] })).toEqual(plain);
    expect(await status({ builds: [], prs: [draft], policies: [buildPolicy({ ...main, repositoryId: "repo-2" })] })).toEqual(plain);
    expect(await status({ builds: [], prs: [draft], policies: [{ ...buildPolicy(main), isEnabled: false }] })).toEqual(plain);
    expect(await status({ builds: [], prs: [{ ...draft, isDraft: false }], policies: [buildPolicy(main)] })).toEqual(plain);
  });

  it("just waits when the only policy is queued by hand: publishing wouldn't start it", async () => {
    const policy = buildPolicy({ repositoryId: "repo-1", refName: "refs/heads/main", matchKind: "Exact" });
    const manual = { ...policy, settings: { ...policy.settings, manualQueueOnly: true } };
    expect(await status({ builds: [], prs: [draft], policies: [manual] })).toEqual({ state: "pending", failures: "", none: true });
  });

  it("doesn't promise a build when every policy runs for some paths only", async () => {
    const policy = buildPolicy({ repositoryId: "repo-1", refName: "refs/heads/main", matchKind: "Exact" });
    const filtered = { ...policy, settings: { ...policy.settings, filenamePatterns: ["/services/api/*"] } };
    const s = await status({ builds: [], prs: [draft], policies: [filtered] });
    expect(s.stalled).toMatch(/policy for changes to \/services\/api\/\* only\. If this change touches those paths, publish/);
    expect(s.stalled).not.toMatch(/nothing will while/);
    // One policy for every change is enough to say a build will run.
    expect((await status({ builds: [], prs: [draft], policies: [filtered, policy] })).stalled).toMatch(/nothing will while pull request 12 is a draft/);
  });

  it("says nothing once a build was queued for the draft by hand", async () => {
    const queued = validation(8, 12, SHA, { status: "inProgress", result: undefined });
    const s = await status({ builds: [queued], prs: [draft], policies: [buildPolicy({ repositoryId: "repo-1", refName: "refs/heads/main", matchKind: "Exact" })] });
    expect(s).toMatchObject({ state: "pending", failures: "" });
    expect(s.none).toBeUndefined();
    expect(s.stalled).toBeUndefined();
  });
});

describe("older Azure DevOps Server releases", () => {
  const mine = build(7, { sourceVersion: SHA, sourceBranch: "refs/heads/gustwork/fix" });

  it.each([
    ["Azure DevOps Server 2022", "7.0"],
    ["Azure DevOps Server 2020", "6.0"],
  ])("works on %s, which answers REST API %s at most", async (_release, newest) => {
    const { calls, client, forge } = server({ builds: [mine], prs: [], newest });
    expect(await forge.ciStatus({ repo: REPO, ref: SHA, branch: "gustwork/fix" })).toMatchObject({ state: "success" });
    expect(client.apiVersion).toBe(newest);
    // Refused once; every request after that asks for the version the server named.
    expect(calls.filter((u) => u.searchParams.get("api-version") === "7.1")).toHaveLength(1);
    expect(calls.slice(1).every((u) => u.searchParams.get("api-version") === newest)).toBe(true);
  });

  const mineAt = (newest: string): World => ({
    builds: [mine],
    prs: [pr(12, { sourceRefName: "refs/heads/gustwork/fix", lastMergeSourceCommit: { commitId: SHA } })],
    prStatuses: { 12: [{ id: 1, state: "succeeded", context: { name: "sonar", genre: "quality" }, iterationId: 1 }] },
    newest,
  });
  const statusCalls = (calls: URL[]) => calls.filter((u) => u.pathname.endsWith("/pullrequests/12/statuses")).map((u) => u.searchParams.get("api-version"));

  it("reads a pull request's statuses on Azure DevOps Server 2020, where they are a preview resource", async () => {
    const { calls, forge } = server(mineAt("6.0"));
    expect(await forge.ciStatus({ repo: REPO, ref: SHA, branch: "gustwork/fix" })).toMatchObject({ state: "success", failures: "", checks: { passed: 2, total: 2 } });
    expect(statusCalls(calls)).toEqual(["6.0-preview.1"]);
  });

  it("asks for them as a preview even when that is the first request the server refuses", async () => {
    const { calls, client } = server(mineAt("6.0"));
    expect(await client.list(REPO, "/acme/Payments/_apis/git/repositories/api/pullrequests/12/statuses", 1)).toHaveLength(1);
    expect(statusCalls(calls)).toEqual(["7.1", "6.0-preview.1"]);
  });

  it("asks for them with the released version on Azure DevOps Server 2022", async () => {
    const { calls, forge } = server(mineAt("7.0"));
    expect(await forge.ciStatus({ repo: REPO, ref: SHA, branch: "gustwork/fix" })).toMatchObject({ state: "success", checks: { passed: 2, total: 2 } });
    expect(statusCalls(calls)).toEqual(["7.0"]);
  });

  it("keeps a preview version's suffix", async () => {
    const { calls, client } = server({ builds: [], prs: [], newest: "6.0" });
    await client.request("GET", "/acme/Payments/_apis/policy/configurations?api-version=7.1-preview.3");
    expect(calls.at(-1)!.searchParams.get("api-version")).toBe("6.0-preview.3");
  });

  it("says which release is needed on a server older than 2020", async () => {
    const { forge } = server({ builds: [], prs: [], newest: "5.0" });
    await expect(forge.ciStatus({ repo: REPO, ref: SHA })).rejects.toThrow(/too old for Gustwork: it answers REST API 5\.0 at most, and Gustwork needs 6\.0 \(Azure DevOps Server 2020\) or newer/);
  });
});

describe("build validation (gustwork#395)", () => {
  const main = { repositoryId: "repo-1", refName: "refs/heads/main", matchKind: "Exact" };
  const required = [{ ...buildPolicy(main), isBlocking: true, settings: { buildDefinitionId: 1, displayName: "PR build", scope: [main] } }];
  const mine = pr(12, { isDraft: false, sourceRefName: "refs/heads/gustwork/fix", lastMergeSourceCommit: { commitId: SHA } });
  const branch = (id: number, over: Partial<Build> = {}) => build(id, { sourceVersion: SHA, sourceBranch: "refs/heads/gustwork/fix", ...over });
  const lint = branch(5, { definition: { id: 2, name: "Lint" } });
  const ask = (world: Partial<World>, base: string | undefined = "main") => server({ builds: [], prs: [mine], policies: required, ...world }).forge.ciStatus({ repo: REPO, ref: SHA, branch: "gustwork/fix", base });

  it("says how the pull request's validation went, though it built the merge and not the commit itself", async () => {
    expect(await ask({ builds: [validation(8, 12, SHA)] })).toMatchObject({ state: "success", checks: { passed: 1, total: 1 }, list: [{ name: "CI", state: "passed", required: true }] });
    expect(await ask({ builds: [validation(8, 12, SHA.toUpperCase(), { result: "failed" }), lint] })).toMatchObject({ state: "failure", failures: "- CI: failed", checks: { passed: 0, total: 1 } });
    expect(await ask({ builds: [validation(8, 12, SHA, { status: "notStarted", result: undefined }), lint] })).toMatchObject({ state: "pending", list: [{ name: "CI", state: "pending" }, { name: "Lint", state: "passed" }] });
  });

  it("counts none of an older commit's, and waits for the new one's", async () => {
    for (const result of ["succeeded", "failed"]) {
      const status = await ask({ builds: [validation(8, 12, other(1), { result }), lint] });
      expect(status).toMatchObject({ state: "pending", awaiting: ["PR build"], list: [{ name: "Lint", state: "passed" }, { name: "PR build", state: "pending", required: true }] });
    }
  });

  it("goes by the validation, not by a build of the branch from the same pipeline, whichever is newer", async () => {
    for (const id of [7, 9]) {
      expect(await ask({ builds: [validation(8, 12, SHA, { result: "failed" }), branch(id)] })).toMatchObject({ state: "failure", checks: { passed: 0, total: 1 } });
      expect(await ask({ builds: [validation(8, 12, SHA), branch(id, { result: "failed" })] })).toMatchObject({ state: "success", checks: { passed: 1, total: 1 } });
    }
    // A second run of the validation replaces the first.
    expect(await ask({ builds: [validation(8, 12, SHA, { result: "failed" }), validation(10, 12, SHA)] })).toMatchObject({ state: "success", checks: { passed: 1, total: 1 } });
  });

  it("waits for the validation of a published pull request when only the branch was built yet", async () => {
    expect(await ask({ builds: [branch(7)] })).toMatchObject({ state: "pending", awaiting: ["PR build"] });
    // None comes for a draft, or while there is no pull request: the branch's own build is what there is.
    expect(await ask({ builds: [branch(7)], prs: [{ ...mine, isDraft: true }] })).toMatchObject({ state: "success", checks: { passed: 1, total: 1 } });
    expect(await ask({ builds: [branch(7)], prs: [] })).toMatchObject({ state: "success", checks: { passed: 1, total: 1 } });
  });

  it("reads on past a build whose parameters say nothing of use", async () => {
    const odd = [undefined, "", "not json", "null", "[]", '{"system.pullRequest.sourceCommitId":7}'].map((parameters, i) => validation(20 + i, 12, SHA, { parameters, result: "failed" }));
    expect(await ask({ builds: [...odd, validation(8, 12, SHA)] })).toMatchObject({ state: "success", checks: { passed: 1, total: 1 } });
  });

  it("doesn't call CI passed when all that was said is that a check doesn't apply", async () => {
    const said = (state: string) => ({ 12: [{ id: 1, state, context: { name: "sonar", genre: "quality" }, iterationId: 1 }] });
    expect(await ask({ policies: [], prStatuses: said("notApplicable") })).toMatchObject({ state: "pending", unchecked: "skipped", list: [{ name: "quality/sonar", state: "passed", skipped: true }] });
    expect(await ask({ policies: [], prStatuses: said("notApplicable"), builds: [lint] })).toMatchObject({ state: "success", checks: { passed: 2, total: 2 } });
  });
});

describe("required policies (gustwork#210)", () => {
  const main = { repositoryId: "repo-1", refName: "refs/heads/main", matchKind: "Exact" };
  // The agent's published pull request: a validation run of pipeline 1 ("CI") and a nightly-style pipeline 2 that failed.
  const mine = pr(12, { isDraft: false, sourceRefName: "refs/heads/gustwork/fix", lastMergeSourceCommit: { commitId: SHA } });
  const validated = validation(8, 12, SHA);
  const flaky = build(9, { sourceVersion: SHA, sourceBranch: "refs/heads/gustwork/fix", result: "failed", definition: { id: 2, name: "Nightly e2e" } });
  const sonar = (state: string) => ({ 12: [{ id: 1, state, context: { name: "sonar", genre: "quality" }, iterationId: 1 }] });
  const statusPolicy = (over: Record<string, unknown> = {}) => ({ isEnabled: true, isBlocking: true, type: { id: "cbdc66da-9728-4af8-aada-9a5a32e4a226" }, settings: { statusName: "sonar", statusGenre: "quality", scope: [main] }, ...over });
  const ask = (world: World, more: { expectMissing?: boolean } = {}) => server(world).forge.ciStatus({ repo: REPO, ref: SHA, branch: "gustwork/fix", base: "main", ...more });

  it("goes by the build validation the branch requires, not by every pipeline that ran", async () => {
    const world = { builds: [validated, flaky], prs: [mine], policies: [{ ...buildPolicy(main), isBlocking: true }] };
    const status = await ask(world);
    expect(status).toMatchObject({ state: "success", failures: "", checks: { passed: 1, total: 1 } });
    expect(status.list).toEqual([
      { name: "Nightly e2e", state: "failed", required: false },
      { name: "CI", state: "passed", required: true },
    ]);
    expect(status.ignored).toEqual([{ name: "Nightly e2e", state: "failed", why: "optional" }]);
    // Without the base branch, as before: every pipeline counts.
    expect(await server(world).forge.ciStatus({ repo: REPO, ref: SHA, branch: "gustwork/fix" })).toMatchObject({ state: "failure", checks: { passed: 1, total: 2 } });
  });

  it("counts every check when the policy is optional, off, or another branch's", async () => {
    const policy = buildPolicy(main);
    for (const policies of [[{ ...policy, isBlocking: false }], [{ ...policy, isEnabled: false }], [buildPolicy({ ...main, refName: "refs/heads/release" })], []]) {
      const status = await ask({ builds: [validated, flaky], prs: [mine], policies });
      expect(status).toMatchObject({ state: "failure", checks: { passed: 1, total: 2 } });
      expect(status.list?.some((c) => "required" in c)).toBe(false);
    }
  });

  it("requires a status policy's status by genre and name, and waits for one that hasn't been posted", async () => {
    const world = (state?: string): World => ({ builds: [flaky], prs: [mine], policies: [statusPolicy()], ...(state ? { prStatuses: sonar(state) } : {}) });
    expect(await ask(world("succeeded"))).toMatchObject({ state: "success", checks: { passed: 1, total: 1 }, ignored: [{ name: "Nightly e2e", state: "failed", why: "optional" }] });
    expect(await ask(world("failed"))).toMatchObject({ state: "failure", checks: { passed: 0, total: 1 } });
    // Not posted yet: only an optional pipeline reported, which is not all of CI. The status is waited for by name.
    const waiting = await ask(world());
    expect(waiting).toMatchObject({ state: "pending", awaiting: ["quality/sonar"] });
    expect(waiting.none).toBeUndefined();
    expect(waiting.list).toContainEqual({ name: "quality/sonar", state: "pending", required: true });
    // Told to stop expecting it, nothing is known to be required: every check counts.
    expect(await ask(world(), { expectMissing: false })).toMatchObject({ state: "failure", checks: { passed: 0, total: 1 } });
  });

  it("waits for build validation that starts by itself, but not for one queued by hand, for some paths only, or on a draft", async () => {
    const policy = { ...buildPolicy(main), isBlocking: true, settings: { buildDefinitionId: 1, displayName: "PR build", scope: [main] } };
    const other = build(9, { sourceVersion: SHA, sourceBranch: "refs/heads/gustwork/fix", definition: { id: 2, name: "Lint" } });
    const auto = await ask({ builds: [other], prs: [mine], policies: [policy] });
    expect(auto).toMatchObject({ state: "pending", awaiting: ["PR build"] });
    expect(auto.none).toBeUndefined();
    expect(auto.list).toContainEqual({ name: "PR build", state: "pending", required: true });
    for (const settings of [{ manualQueueOnly: true }, { filenamePatterns: ["/services/api/*"] }]) {
      expect(await ask({ builds: [other], prs: [mine], policies: [{ ...policy, settings: { ...policy.settings, ...settings } }] })).toMatchObject({ state: "success", checks: { passed: 1, total: 1 } });
    }
    // Azure DevOps doesn't queue build validation for a draft: the pipeline that did run decides, as before.
    const draft = { ...mine, isDraft: true };
    const drafted = await ask({ builds: [other], prs: [draft], policies: [policy] });
    expect(drafted).toMatchObject({ state: "success", checks: { passed: 1, total: 1 } });
    expect(drafted.stalled).toBeUndefined();
  });

  it("counts every check when the project's policies can't be read, and fails the poll on a passing error", async () => {
    const world = { builds: [validated, flaky], prs: [mine], policies: [{ ...buildPolicy(main), isBlocking: true }] };
    const denied = await ask({ ...world, policiesAnswer: 403 });
    expect(denied).toMatchObject({ state: "failure", checks: { passed: 1, total: 2 } });
    expect(denied.list?.some((c) => "required" in c)).toBe(false);
    await expect(ask({ ...world, policiesAnswer: 500 })).rejects.toThrow();
  });
});
