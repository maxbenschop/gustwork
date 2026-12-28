import { codeSearchConfig, type DocsConnector } from "@gustwork/core";
import { businessUnits, docPages, docSources, loadTeamAccess, organizations, repositoryOwners, teams, workspaces } from "@gustwork/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { pgDocsSearch, syncDocsSource } from "../src/docs";
import { assertDocsSourceReachable, docsSearchSources, forkRefusal, repoRefusal, splitSubmoduleRepos, useExternalCodeSearch } from "../src/repo-access";
import { testDb } from "./db";

/* The worker's run-time repository checks for business units (gustwork#186), against a real Postgres (PGlite by default, see ./db.ts). */

const db = await testDb();
afterAll(async () => {
  await (db.$client as { end?: () => Promise<void>; close?: () => Promise<void> }).end?.();
});

let payments: string, risk: string, checkout: string, fraud: string, workspaceId: string;
beforeEach(async () => {
  await db.reset();
  await db.execute(sql`truncate business_units cascade`);
  await db.execute(sql`truncate teams cascade`);
  [{ id: payments }, { id: risk }] = (await db.insert(businessUnits).values([{ name: "Payments" }, { name: "Risk", access: { repos: ["acme/shared-*"] } }]).returning({ id: businessUnits.id })) as [{ id: string }, { id: string }];
  const [org] = await db.select({ id: organizations.id }).from(organizations).limit(1);
  [{ id: checkout }, { id: fraud }] = (await db
    .insert(teams)
    .values([
      { organizationId: org!.id, name: "Checkout", unitId: payments },
      { organizationId: org!.id, name: "Fraud", unitId: risk },
    ])
    .returning({ id: teams.id })) as [{ id: string }, { id: string }];
  await db.insert(repositoryOwners).values({ pattern: "acme/pay*", unitId: payments });
  const [ws] = await db.insert(workspaces).values({ name: "Payments", repo: "acme/payments-api", teamId: checkout }).returning();
  workspaceId = ws!.id;
});

const fixed = (content: string): (() => DocsConnector) => () => ({
  scope: "Test pages",
  async *list() {
    yield { uri: "runbook.md", title: "Runbook", url: "https://github.com/acme/x/blob/main/runbook.md", version: content };
  },
  read: async () => ({ content }),
});

/** Connects and indexes a GitHub docs source on `repo` in the workspace, with one page holding `content`. */
async function connectDocs(repo: string, content: string) {
  const [s] = await db.insert(docSources).values({ workspaceId, kind: "github", name: repo, config: { repo, path: "", ref: "main" } }).returning();
  await syncDocsSource(db, s!.id, fixed(content));
  return s!;
}

async function docsAs(team: string | null, query: string) {
  const all = await loadTeamAccess(db);
  const subject = team ? all.filter((t) => t.name === team).map((t) => t.id) : [];
  const index = pgDocsSearch(db, workspaceId, { sources: await docsSearchSources(db, workspaceId, all, subject) });
  return (await index.search(query, 10)).map((h) => h.source);
}

describe("forkRefusal", () => {
  it("stops a run whose workspace pushes to a fork its team may not use (gustwork#213)", async () => {
    const all = await loadTeamAccess(db);
    // Fraud is in Risk: a fork name that is really Payments' repository, or one the organization doesn't share with Risk.
    expect(await forkRefusal(db, all, [fraud], "acme/payments-api")).toMatch(/^This workspace pushes to the fork acme\/payments-api\. .*can't use acme\/payments-api.* Or change "Push to a fork" in the workspace's settings\.$/);
    expect(await forkRefusal(db, all, [fraud], "gustwork-bot/api")).toMatch(/can't use gustwork-bot\/api/);
    expect(await forkRefusal(db, all, [fraud], "acme/shared-fork")).toBeNull();
    expect(await forkRefusal(db, all, [checkout], "acme/payments-api")).toBeNull();
    expect(await forkRefusal(db, all, [fraud], undefined)).toBeNull();
  });
});

describe("splitSubmoduleRepos", () => {
  it("drops a submodule repository the run's team may not use, and keeps every one when nothing limits repositories (gustwork#208)", async () => {
    const all = await loadTeamAccess(db);
    const list = ["acme/shared-lib", "acme/payments-secrets", "acme/tools"];
    // Fraud is in Risk: Payments owns acme/pay*, and the organization shares only acme/shared-* with Risk.
    expect(await splitSubmoduleRepos(db, all, [fraud], list)).toEqual({ allowed: ["acme/shared-lib"], dropped: ["acme/payments-secrets", "acme/tools"] });
    // Checkout is in Payments, which owns the one and has no Sharing list to limit the organization's.
    expect(await splitSubmoduleRepos(db, all, [checkout], list)).toEqual({ allowed: list, dropped: [] });
    // A workspace without a team, as a snapshot build checks it: the organization's repositories only.
    expect((await splitSubmoduleRepos(db, all, [], list)).dropped).toEqual(["acme/payments-secrets"]);
    expect(await splitSubmoduleRepos(db, all, [fraud], [])).toEqual({ allowed: [], dropped: [] });

    await db.execute(sql`truncate repository_owners`);
    await db.update(businessUnits).set({ access: {} });
    expect(await splitSubmoduleRepos(db, await loadTeamAccess(db), [fraud], list)).toEqual({ allowed: list, dropped: [] });
  });
});

describe("repoRefusal", () => {
  it("refuses a run whose team lost the workspace's repository, and allows it again once shared", async () => {
    const all = await loadTeamAccess(db);
    expect(await repoRefusal(db, all, [checkout], "acme/payments-api")).toBeNull();
    // Checkout moves to Risk, which only shares acme/shared-*.
    await db.update(teams).set({ unitId: risk }).where(eq(teams.id, checkout));
    const moved = await loadTeamAccess(db);
    expect(await repoRefusal(db, moved, [checkout], "acme/payments-api")).toBe(
      "Checkout can't use acme/payments-api: it belongs to the Payments business unit. Ask an organization admin to change which business unit owns it or what the unit's Sharing includes.",
    );
    expect(await repoRefusal(db, moved, [fraud], "acme/shared-lib")).toBeNull();
  });

  it("allows every repository when nothing limits them", async () => {
    await db.execute(sql`truncate repository_owners`);
    await db.update(businessUnits).set({ access: {} });
    expect(await repoRefusal(db, await loadTeamAccess(db), [fraud], "acme/payments-api")).toBeNull();
  });
});

describe("docs search scoped by repository", () => {
  it("stops returning a source once its repository is assigned to another unit", async () => {
    await connectDocs("acme/risk-docs", "Chargeback scoring thresholds");
    await connectDocs("acme/payments-docs", "Chargeback refunds");
    expect((await docsAs("Checkout", "chargeback")).sort()).toEqual(["acme/payments-docs", "acme/risk-docs"]);
    await db.insert(repositoryOwners).values({ pattern: "acme/risk-*", unitId: risk });
    expect(await docsAs("Checkout", "chargeback")).toEqual(["acme/payments-docs"]);
  });

  it("follows the starter's teams in a workspace without a team", async () => {
    await db.update(workspaces).set({ teamId: null }).where(eq(workspaces.id, workspaceId));
    await connectDocs("acme/handbook", "Chargeback policy");
    await connectDocs("acme/shared-docs", "Chargeback glossary");
    // Risk shares only acme/shared-*: an organization repository outside it isn't searched for Fraud.
    expect(await docsAs("Fraud", "chargeback")).toEqual(["acme/shared-docs"]);
  });

  it("keeps Notion, Confluence and Drive sources, and searches everything when nothing limits repositories", async () => {
    const [notion] = await db
      .insert(docSources)
      .values({ workspaceId, kind: "notion", name: "Wiki", config: { workspaceId: "n", workspaceName: "Acme", connectedAs: "x" } })
      .returning();
    await syncDocsSource(db, notion!.id, fixed("Chargeback wiki"));
    await connectDocs("acme/risk-docs", "Chargeback scoring");
    await db.insert(repositoryOwners).values({ pattern: "acme/risk-*", unitId: risk });
    expect(await docsAs("Checkout", "chargeback")).toEqual(["Wiki"]);
    await db.execute(sql`truncate repository_owners`);
    await db.update(businessUnits).set({ access: {} });
    expect(await docsSearchSources(db, workspaceId, await loadTeamAccess(db), [checkout])).toBeNull();
    expect((await docsAs("Checkout", "chargeback")).sort()).toEqual(["Wiki", "acme/risk-docs"]);
  });

  it("returns nothing when no source is allowed", async () => {
    await connectDocs("acme/risk-docs", "Chargeback scoring");
    await db.insert(repositoryOwners).values({ pattern: "acme/risk-*", unitId: risk });
    expect(await docsAs("Checkout", "chargeback")).toEqual([]);
  });
});

describe("docs sync", () => {
  it("refuses to pull a GitHub source its workspace's team may no longer use, and says why", async () => {
    const s = await connectDocs("acme/risk-docs", "Chargeback scoring");
    await db.insert(repositoryOwners).values({ pattern: "acme/risk-*", unitId: risk });
    await syncDocsSource(db, s.id, async (source) => {
      await assertDocsSourceReachable(db, source);
      return fixed("Fresh chargeback content")();
    });
    const [row] = await db.select().from(docSources).where(eq(docSources.id, s.id));
    expect(row).toMatchObject({ status: "failed", errorKind: "permission" });
    expect(row!.error).toContain("Checkout can't use acme/risk-docs: it belongs to the Risk business unit.");
    const pages = await db.select({ content: docPages.content }).from(docPages).where(eq(docPages.sourceId, s.id));
    expect(pages.map((p) => p.content)).toEqual(["Chargeback scoring"]);
  });

  it("lets a source on a reachable repository sync", async () => {
    const [s] = await db.insert(docSources).values({ workspaceId, kind: "github", name: "pay", config: { repo: "acme/payments-docs", path: "", ref: "main" } }).returning();
    await expect(assertDocsSourceReachable(db, s!)).resolves.toBeUndefined();
  });
});

describe("useExternalCodeSearch", () => {
  const mcp = codeSearchConfig({ backend: "mcp", server: "sourcegraph", tools: { code_search: "search" } });
  it("uses the registered server only while repositories aren't limited", () => {
    expect(useExternalCodeSearch(mcp, true, null)).toBe(true);
    expect(useExternalCodeSearch(mcp, true, ["acme/payments-api"])).toBe(false);
    expect(useExternalCodeSearch(mcp, true, [])).toBe(false);
    expect(useExternalCodeSearch(mcp, false, null)).toBe(false);
    expect(useExternalCodeSearch(codeSearchConfig({ backend: "builtin" }), true, null)).toBe(false);
  });
});
