import { callCodeTool, mcpFetch, RepoUnreachable, type CodeHost, type CodeHostKind, type CodeIndexJob, type CodeToolResult } from "@gustwork/core";
import { businessUnits, codeFiles, codeRepos, codeSymbols, loadTeamAccess, organizations, repositoryOwners, setCodeRepoExcluded, teams } from "@gustwork/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { codeSearchRepos, codeSearchServer, discoverCodeRepos, forgetUnreachedHosts, indexCodeRepo, pgCodeSearch, type IndexHost } from "../src/code-search";
import { testDb } from "./db";

/* The code search index against a real Postgres (PGlite by default, see ./db.ts). */

const db = await testDb();
afterAll(async () => {
  await (db.$client as { end?: () => Promise<void>; close?: () => Promise<void> }).end?.();
});

const enc = new TextEncoder();
type Repo = { branch: string; commit: string; archived?: boolean; files: Record<string, string | Uint8Array | { skipped: number }> };

/** A host serving fixed repositories; delete one to make it unreachable. */
function fakeHost(repos: Record<string, Repo>, opts: { listed?: boolean; failFiles?: string } = {}): CodeHost & { reads: string[] } {
  const reads: string[] = [];
  return {
    web: "https://github.com",
    reads,
    ...(opts.listed === false ? {} : { repos: async () => Object.entries(repos).map(([repo, r]) => ({ repo, defaultBranch: r.branch, ...(r.archived ? { archived: true } : {}) })) }),
    async head(repo) {
      const r = repos[repo];
      if (!r) throw new RepoUnreachable(repo, "gone");
      return { defaultBranch: r.branch, commit: r.commit };
    },
    async *files(repo) {
      reads.push(repo);
      const r = repos[repo];
      if (!r) throw new RepoUnreachable(repo, "gone");
      for (const [path, f] of Object.entries(r.files)) {
        if (opts.failFiles === repo) throw new Error("network went away");
        if (f instanceof Uint8Array) yield { path, bytes: f };
        else if (typeof f === "string") yield { path, bytes: enc.encode(f) };
        else yield { path, bytes: new Uint8Array(0), skipped: f.skipped };
      }
    },
  };
}

const sha = (c: string) => c.repeat(40);
const PAYMENTS: Repo = {
  branch: "main",
  commit: sha("a"),
  files: {
    "src/payouts/intent.ts": "import { Money } from '@acme/money';\n\nexport class PayoutIntent {\n  constructor(readonly amount: Money) {}\n}\n\nexport function createPayoutIntent(amount: Money) {\n  return new PayoutIntent(amount);\n}\n",
    "src/payouts/intent.test.ts": "import { PayoutIntent } from './intent';\ntest('x', () => new PayoutIntent(1));\n",
    "node_modules/left-pad/index.js": "module.exports = PayoutIntent;\n",
    "assets/logo.png": new Uint8Array([137, 80, 78, 71]),
    "data/blob.dat": new Uint8Array([1, 0, 2, 3]),
    "data/huge.json": { skipped: 9_000_000 },
  },
};
const LEDGER: Repo = {
  branch: "trunk",
  commit: sha("b"),
  files: {
    "ledger/payout.go": "package ledger\n\n// PayoutIntent mirrors the payments service.\ntype PayoutIntent struct {\n\tID string\n}\n\nfunc (p *PayoutIntent) Settle() error { return nil }\n",
    "README.md": "# Ledger\nRecords money movement. Uses 100% of the payout_intents table.\n",
  },
};

let queued: CodeIndexJob[];
const enqueue = async (j: CodeIndexJob) => void queued.push(j);
const search = pgCodeSearch(db);
const repoRow = async (repo: string) => (await db.select().from(codeRepos).where(eq(codeRepos.repo, repo)))[0];
const filesOf = async (repo: string) =>
  (await db.select({ path: codeFiles.path }).from(codeFiles).innerJoin(codeRepos, eq(codeRepos.id, codeFiles.repoId)).where(eq(codeRepos.repo, repo))).map((f) => f.path).sort();

async function indexAll(host: CodeHost, workspaceRepos: string[] = []) {
  queued = [];
  await discoverCodeRepos(db, host, workspaceRepos, enqueue);
  for (const j of queued) if ("repo" in j) await indexCodeRepo(db, host, j.repo);
}

beforeEach(async () => {
  await db.execute(sql`truncate code_repos cascade`);
  queued = [];
});

describe("indexing", () => {
  it("indexes every repository the host can read, workspace repos first, and skips what is not code", async () => {
    const host = fakeHost({ "acme/ledger": LEDGER, "acme/payments": PAYMENTS });
    await indexAll(host, ["acme/payments"]);
    expect(queued).toEqual([{ repo: "acme/payments" }, { repo: "acme/ledger" }]);
    expect(await filesOf("acme/payments")).toEqual(["src/payouts/intent.test.ts", "src/payouts/intent.ts"]);
    expect(await repoRow("acme/payments")).toMatchObject({
      status: "ready",
      commitSha: sha("a"),
      defaultBranch: "main",
      fileCount: 2,
      notes: "Skipped 1 file over 512 KB. Skipped 1 binary file.",
    });
    expect(await repoRow("acme/ledger")).toMatchObject({ status: "ready", defaultBranch: "trunk", commitSha: sha("b") });
  });

  it("hosted: queues no more repositories than the plan allows, workspace repositories first", async () => {
    const host = fakeHost({ "acme/ledger": LEDGER, "acme/payments": PAYMENTS });
    queued = [];
    await discoverCodeRepos(db, host, ["acme/payments"], enqueue, { limit: 1 });
    expect(queued).toEqual([{ repo: "acme/payments" }]);
  });

  it("skips a repository whose branch has not moved, and re-indexes when it has", async () => {
    const repos = { "acme/payments": { ...PAYMENTS } };
    const host = fakeHost(repos);
    await indexAll(host);
    expect(await indexCodeRepo(db, host, "acme/payments")).toBe("unchanged");
    expect(host.reads).toEqual(["acme/payments"]);
    repos["acme/payments"] = { ...PAYMENTS, commit: sha("c"), files: { "src/new.ts": "export const fresh = 1;\n" } };
    expect(await indexCodeRepo(db, host, "acme/payments")).toBe("indexed");
    expect(await filesOf("acme/payments")).toEqual(["src/new.ts"]);
    expect((await repoRow("acme/payments"))?.commitSha).toBe(sha("c"));
    expect(await indexCodeRepo(db, host, "acme/payments", { force: true })).toBe("indexed");
  });

  it("keeps the last good index when a re-index fails, and says why", async () => {
    const repos = { "acme/payments": { ...PAYMENTS } };
    await indexAll(fakeHost(repos));
    repos["acme/payments"] = { ...PAYMENTS, commit: sha("d") };
    expect(await indexCodeRepo(db, fakeHost(repos, { failFiles: "acme/payments" }), "acme/payments")).toBe("failed");
    expect(await repoRow("acme/payments")).toMatchObject({ status: "failed", error: "network went away", commitSha: sha("a") });
    expect(await filesOf("acme/payments")).toHaveLength(2);
  });

  it("deletes repositories the GitHub App can no longer read, with their index", async () => {
    const repos: Record<string, Repo> = { "acme/payments": PAYMENTS, "acme/ledger": LEDGER };
    await indexAll(fakeHost(repos));
    delete repos["acme/ledger"];
    // Discovery notices on its own...
    const { removed } = await discoverCodeRepos(db, fakeHost(repos), [], enqueue);
    expect(removed).toBe(1);
    expect(await repoRow("acme/ledger")).toBeUndefined();
    expect((await db.select().from(codeSymbols)).every((s) => s.path !== "ledger/payout.go")).toBe(true);
    // ...and so does indexing, when access goes between discoveries.
    delete repos["acme/payments"];
    expect(await indexCodeRepo(db, fakeHost(repos), "acme/payments")).toBe("removed");
    expect(await search.repos()).toEqual([]);
  });

  it("keeps an archived repository's index without re-indexing it, until retention deletes it (HALL-68)", async () => {
    const repos: Record<string, Repo> = { "acme/payments": PAYMENTS, "acme/ledger": LEDGER };
    await indexAll(fakeHost(repos));
    repos["acme/ledger"] = { ...LEDGER, archived: true, commit: sha("e") };
    queued = [];
    const { removed } = await discoverCodeRepos(db, fakeHost(repos), [], enqueue);
    expect(removed).toBe(0);
    expect(queued.map((j) => ("repo" in j ? j.repo : ""))).toEqual(["acme/payments"]);
    const archivedAt = (await repoRow("acme/ledger"))!.archivedAt;
    expect(archivedAt).toBeInstanceOf(Date);
    expect(await filesOf("acme/ledger")).toHaveLength(2);
    expect(await indexCodeRepo(db, fakeHost(repos), "acme/ledger", { force: true })).toBe("skipped");
    // Seen again: still counted from the first time.
    await discoverCodeRepos(db, fakeHost(repos), [], enqueue);
    expect((await repoRow("acme/ledger"))!.archivedAt).toEqual(archivedAt);
    // Unarchived: indexed again.
    repos["acme/ledger"] = { ...LEDGER, archived: false };
    queued = [];
    await discoverCodeRepos(db, fakeHost(repos), [], enqueue);
    expect((await repoRow("acme/ledger"))!.archivedAt).toBeNull();
    expect(queued.map((j) => ("repo" in j ? j.repo : "")).sort()).toEqual(["acme/ledger", "acme/payments"]);
  });

  it("with a personal token, indexes only the workspaces' repositories", async () => {
    await indexAll(fakeHost({ "acme/payments": PAYMENTS, "acme/ledger": LEDGER }, { listed: false }), ["acme/ledger"]);
    expect(await search.repos()).toEqual(["acme/ledger"]);
  });

  it("drops an excluded repository's index at once, never re-indexes it, and keeps it excluded", async () => {
    const host = fakeHost({ "acme/payments": PAYMENTS });
    await indexAll(host);
    const id = (await repoRow("acme/payments"))!.id;
    expect(await db.transaction((tx) => setCodeRepoExcluded(tx, id, true))).toBe("acme/payments");
    expect(await filesOf("acme/payments")).toEqual([]);
    expect(await indexCodeRepo(db, host, "acme/payments", { force: true })).toBe("skipped");
    await indexAll(host);
    expect(queued).toEqual([]);
    expect(await repoRow("acme/payments")).toMatchObject({ excluded: true, fileCount: 0 });
    expect((await search.search({ query: "PayoutIntent" })).hits).toEqual([]);
  });
});

describe("search", () => {
  beforeEach(async () => {
    await indexAll(fakeHost({ "acme/payments": PAYMENTS, "acme/ledger": LEDGER }));
  });

  it("finds a literal across repositories, ignoring case, source before tests, with line numbers", async () => {
    const r = await search.search({ query: "payoutintent" });
    expect(r.hits.map((h) => `${h.repo}:${h.path}`)).toEqual(["acme/ledger:ledger/payout.go", "acme/payments:src/payouts/intent.ts", "acme/payments:src/payouts/intent.test.ts"]);
    expect(r.hits[1]!.lines).toEqual([
      { line: 3, text: "export class PayoutIntent {" },
      { line: 7, text: "export function createPayoutIntent(amount: Money) {" },
      { line: 8, text: "  return new PayoutIntent(amount);" },
    ]);
    expect(r.hits[1]!.commit).toBe(sha("a"));
    expect(r.truncated).toBe(false);
  });

  it("treats LIKE wildcards in a literal as text", async () => {
    expect((await search.search({ query: "100%" })).hits.map((h) => h.path)).toEqual(["README.md"]);
    expect((await search.search({ query: "payout_intents" })).hits.map((h) => h.path)).toEqual(["README.md"]);
    expect((await search.search({ query: "payout%intent" })).hits).toEqual([]);
  });

  it("filters by repository, path and language, and limits results", async () => {
    expect((await search.search({ query: "PayoutIntent", repo: "ledger" })).hits.map((h) => h.repo)).toEqual(["acme/ledger"]);
    expect((await search.search({ query: "PayoutIntent", repo: "ACME/Payments" })).hits).toHaveLength(2);
    expect((await search.search({ query: "PayoutIntent", path: ".test." })).hits.map((h) => h.path)).toEqual(["src/payouts/intent.test.ts"]);
    expect((await search.search({ query: "PayoutIntent", lang: "go" })).hits.map((h) => h.path)).toEqual(["ledger/payout.go"]);
    const one = await search.search({ query: "PayoutIntent", limit: 1 });
    expect(one.hits).toHaveLength(1);
    expect(one.truncated).toBe(true);
  });

  it("runs regular expressions in Postgres and reports bad ones", async () => {
    const r = await search.search({ query: "^func \\(p \\*\\w+\\) Settle", regex: true, caseSensitive: true });
    expect(r.hits.map((h) => [h.path, h.lines.map((l) => l.line)])).toEqual([["ledger/payout.go", [8]]]);
    await expect(search.search({ query: "(unclosed", regex: true })).rejects.toThrow();
  });

  it("reads a file at the indexed commit", async () => {
    expect(await search.readFile({ repo: "acme/ledger", path: "README.md" })).toMatchObject({ repo: "acme/ledger", commit: sha("b"), branch: "trunk", content: LEDGER.files["README.md"] });
    expect(await search.readFile({ repo: "acme/ledger", path: "nope.md" })).toBeUndefined();
  });

  it("finds definitions, exact names first, then by prefix", async () => {
    const defs = await search.findSymbol({ name: "payoutintent" });
    expect(defs.map((d) => `${d.repo}:${d.path}:${d.line}:${d.kind}`)).toEqual(["acme/ledger:ledger/payout.go:4:class", "acme/payments:src/payouts/intent.ts:3:class"]);
    expect((await search.findSymbol({ name: "createPayout" })).map((d) => d.name)).toEqual(["createPayoutIntent"]);
    expect((await search.findSymbol({ name: "Settle", kind: "method" })).map((d) => d.path)).toEqual(["ledger/payout.go"]);
  });
});

describe("business units (gustwork#186)", () => {
  const SHARED: Repo = { branch: "main", commit: sha("c"), files: { "lib/payout.ts": "export type PayoutIntent = { id: string };\n" } };
  let payments: string, risk: string;

  beforeEach(async () => {
    await db.execute(sql`truncate business_units cascade`);
    await db.execute(sql`truncate teams cascade`);
    await indexAll(fakeHost({ "acme/payments": PAYMENTS, "acme/ledger": LEDGER, "acme/shared-lib": SHARED }));
    [{ id: payments }, { id: risk }] = await db.insert(businessUnits).values([{ name: "Payments" }, { name: "Risk", access: { repos: ["acme/shared-*"] } }]).returning({ id: businessUnits.id }) as [{ id: string }, { id: string }];
    const [org] = await db.select({ id: organizations.id }).from(organizations).limit(1);
    await db.insert(teams).values([
      { organizationId: org!.id, name: "Checkout", unitId: payments },
      { organizationId: org!.id, name: "Fraud", unitId: risk },
      { organizationId: org!.id, name: "Web" },
    ]);
    await db.insert(repositoryOwners).values([
      { pattern: "acme/pay*", unitId: payments },
      { pattern: "acme/ledger", unitId: risk },
    ]);
  });

  /** What a run in a workspace of `team` finds, through the same loaders and filter the worker uses. */
  async function searchAs(team: string, query: string) {
    const all = await loadTeamAccess(db);
    const subject = all.filter((t) => t.name === team).map((t) => t.id);
    const index = pgCodeSearch(db, { repos: await codeSearchRepos(db, all, subject) });
    return {
      search: (await index.search({ query })).hits.map((h) => `${h.repo}:${h.path}`),
      symbols: (await index.findSymbol({ name: query })).map((d) => d.repo),
      repos: await index.repos(),
      read: (repo: string, path: string) => index.readFile({ repo, path }),
    };
  }

  it("gives a unit's runs nothing from another unit's repositories", async () => {
    const fraud = await searchAs("Fraud", "PayoutIntent");
    expect(fraud.search).toEqual(["acme/shared-lib:lib/payout.ts", "acme/ledger:ledger/payout.go"]);
    expect(fraud.symbols).not.toContain("acme/payments");
    expect(fraud.repos).toEqual(["acme/ledger", "acme/shared-lib"]);
    expect(await fraud.read("acme/payments", "src/payouts/intent.ts")).toBeUndefined();

    const checkout = await searchAs("Checkout", "PayoutIntent");
    expect(checkout.repos).toEqual(["acme/payments", "acme/shared-lib"]);
    expect(checkout.search.every((h) => !h.startsWith("acme/ledger:"))).toBe(true);
  });

  it("gives a team outside every unit only the organization's repositories", async () => {
    expect((await searchAs("Web", "PayoutIntent")).repos).toEqual(["acme/shared-lib"]);
  });

  it("searches the whole index when no repository has an owner and no unit's Sharing lists them", async () => {
    await db.execute(sql`truncate repository_owners`);
    await db.update(businessUnits).set({ access: {} });
    expect(await codeSearchRepos(db, await loadTeamAccess(db), [])).toBeNull();
    expect((await searchAs("Fraud", "PayoutIntent")).repos).toEqual(["acme/ledger", "acme/payments", "acme/shared-lib"]);
  });
});

describe("the code_search tools", () => {
  beforeEach(async () => {
    await indexAll(fakeHost({ "acme/payments": PAYMENTS, "acme/ledger": LEDGER }));
  });

  it("answer with GitHub links at the indexed commit, and summarise for the trail", async () => {
    const r = await callCodeTool(search, "https://github.com", "code_search", { query: "PayoutIntent" });
    expect(r.summary).toBe("Searched code: `PayoutIntent` in 2 repos");
    expect(r.text).toContain(`https://github.com/acme/payments/blob/${sha("a")}/src/payouts/intent.ts#L3`);
    expect(r.links[0]).toEqual({ label: "acme/ledger/ledger/payout.go:3", url: `https://github.com/acme/ledger/blob/${sha("b")}/ledger/payout.go#L3` });

    const file = await callCodeTool(search, "https://github.com", "read_file", { repo: "acme/payments", path: "src/payouts/intent.ts", startLine: 3, endLine: 5 });
    expect(file.text).toContain("3\texport class PayoutIntent {");
    expect(file.text).toContain("(lines 3-5 of 10)");
    expect(file.text).not.toContain("1\timport");

    const missing = await callCodeTool(search, "https://github.com", "read_file", { repo: "acme/secret", path: "x" });
    expect(missing).toMatchObject({ isError: true });
    expect(missing.text).toContain("acme/secret is not indexed");

    const bad = await callCodeTool(search, "https://github.com", "code_search", { query: "(", regex: true });
    expect(bad).toMatchObject({ isError: true });
  });

  it("are served over MCP by the built-in server", async () => {
    const reported: [string, CodeToolResult][] = [];
    const f = mcpFetch(codeSearchServer(search, "https://github.com", (tool, r) => reported.push([tool, r])));
    const post = async (body: object) => (await f("gustwork:code_search", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }) })).json() as Promise<{ result: { tools?: { name: string; annotations: object }[]; content?: { text: string }[] } }>;
    const list = await post({ method: "tools/list" });
    expect(list.result.tools!.map((t) => t.name)).toEqual(["code_search", "read_file", "find_symbol"]);
    expect(list.result.tools![0]!.annotations).toMatchObject({ readOnlyHint: true });
    const call = await post({ method: "tools/call", params: { name: "find_symbol", arguments: { name: "PayoutIntent" } } });
    expect(call.result.content![0]!.text).toContain("acme/ledger ledger/payout.go:4");
    expect(reported.map(([t, r]) => [t, r.summary])).toEqual([["find_symbol", "Found symbol: `PayoutIntent` in 2 repos"]]);
  });
});

describe("several code hosts (gustwork#212)", () => {
  const GITHUB: IndexHost = { kind: "github", isDefault: true };
  const GITLAB: IndexHost = { kind: "gitlab", isDefault: false };
  const index = async (host: CodeHost, on: IndexHost, workspaceRepos: string[] = []) => {
    queued = [];
    await discoverCodeRepos(db, host, workspaceRepos, enqueue, { on });
    for (const j of queued) if ("repo" in j) await indexCodeRepo(db, host, j.repo);
  };

  it("indexes each host's repositories beside the others, the default's naming no host", async () => {
    await index(fakeHost({ "acme/payments": PAYMENTS }), GITHUB);
    await index(fakeHost({ "platform/ledger": LEDGER }), GITLAB);
    expect((await repoRow("acme/payments"))!.codeHost).toBeNull();
    expect((await repoRow("platform/ledger"))!.codeHost).toBe("gitlab");
    // Each host's discovery removes only its own repositories.
    await index(fakeHost({}), GITHUB);
    expect(await repoRow("acme/payments")).toBeUndefined();
    expect(await filesOf("platform/ledger")).toEqual(["README.md", "ledger/payout.go"]);
  });

  it("names the host on every result and links each to its own host", async () => {
    await index(fakeHost({ "acme/payments": PAYMENTS }), GITHUB);
    await index(fakeHost({ "platform/ledger": LEDGER }), GITLAB);
    const both = pgCodeSearch(db, { hosts: { default: "github" } });
    const web = (kind: CodeHostKind = "github") => ({ kind, web: kind === "gitlab" ? "https://gitlab.acme.com" : "https://github.com" });
    const r = await callCodeTool(both, web, "code_search", { query: "PayoutIntent" });
    expect(r.text).toContain("acme/payments (GitHub) src/payouts/intent.ts");
    expect(r.text).toContain("platform/ledger (GitLab) ledger/payout.go");
    expect(r.text).toContain(`https://gitlab.acme.com/platform/ledger/-/blob/${sha("b")}/ledger/payout.go#L3`);
    expect(r.links.find((l) => l.label.startsWith("platform/ledger"))!.label).toBe("platform/ledger/ledger/payout.go:3 (GitLab)");
    const sym = await callCodeTool(both, web, "find_symbol", { name: "PayoutIntent" });
    expect(sym.text).toContain("platform/ledger (GitLab) ledger/payout.go:4");
    const file = await callCodeTool(both, web, "read_file", { repo: "platform/ledger", path: "README.md" });
    expect(file.text).toContain("platform/ledger (GitLab) README.md");
    // One host: results read as before.
    expect((await callCodeTool(search, "https://github.com", "code_search", { query: "PayoutIntent" })).text).not.toContain("(GitHub)");
  });

  it("indexes a path on two hosts once, and gives it to the host whose workspace uses it", async () => {
    const onGitHub: Repo = { ...LEDGER, commit: sha("c") };
    await index(fakeHost({ "acme/ledger": onGitHub }), GITHUB);
    await index(fakeHost({ "acme/ledger": LEDGER }), GITLAB);
    expect((await repoRow("acme/ledger"))!).toMatchObject({ codeHost: null, commitSha: sha("c") });
    // A GitLab workspace on acme/ledger: GitLab takes the row and indexes its own commit.
    await index(fakeHost({ "acme/ledger": LEDGER }), GITLAB, ["acme/ledger"]);
    expect((await repoRow("acme/ledger"))!).toMatchObject({ codeHost: "gitlab", commitSha: sha("b") });
    // GitHub's next pass leaves it with GitLab and doesn't delete it.
    await index(fakeHost({ "acme/ledger": onGitHub }), GITHUB);
    expect((await repoRow("acme/ledger"))!).toMatchObject({ codeHost: "gitlab", commitSha: sha("b") });
  });

  it("forgets the repositories of a host that is no longer connected", async () => {
    await index(fakeHost({ "acme/payments": PAYMENTS }), GITHUB);
    await index(fakeHost({ "platform/ledger": LEDGER }), GITLAB);
    expect(await forgetUnreachedHosts(db, ["github", "gitlab"])).toBe(0);
    expect(await forgetUnreachedHosts(db, ["github"])).toBe(1);
    expect(await repoRow("platform/ledger")).toBeUndefined();
    expect(await repoRow("acme/payments")).toBeDefined();
  });
});
