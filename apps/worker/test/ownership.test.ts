import type { CodeHost } from "@gustwork/core";
import { auditEvents, businessUnits, codeRepos, organizations, ownershipRules, repositoryOwners, teams, workspaces } from "@gustwork/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { discoverCodeRepos } from "../src/code-search";
import { applyOwnershipRules } from "../src/ownership";
import { testDb } from "./db";

/* Ownership rules (gustwork#218) against a real Postgres (PGlite by default, see ./db.ts). */

const db = await testDb();
afterAll(async () => {
  await (db.$client as { end?: () => Promise<void>; close?: () => Promise<void> }).end?.();
});

/** A GitHub App that can read `repos` (name → default branch). */
const host = (repos: Record<string, string>): CodeHost => ({
  web: "https://github.com",
  repos: async () => Object.entries(repos).map(([repo, defaultBranch]) => ({ repo, defaultBranch })),
  head: async () => ({ defaultBranch: "main", commit: "a".repeat(40) }),
  files: async function* () {},
});

/** One App sync, as the worker's discovery job runs it: discover, then apply the rules to what the App listed. */
async function appSync(repos: Record<string, string>, synced: string[] = []) {
  const { reachable } = await discoverCodeRepos(db, host(repos), [], async () => {});
  return applyOwnershipRules(db, reachable!, { codeHost: null, enqueueBlueprintSync: async (id) => void synced.push(id) });
}

describe("ownership rules", () => {
  let risk: string;
  let platform: string;
  beforeEach(async () => {
    await db.reset();
    await db.delete(ownershipRules);
    await db.delete(repositoryOwners);
    await db.delete(codeRepos);
    await db.delete(teams);
    await db.delete(businessUnits);
    await db.execute(sql`set session_replication_role = replica`);
    await db.delete(auditEvents);
    await db.execute(sql`set session_replication_role = origin`);
    const [org] = await db.select({ id: organizations.id }).from(organizations).limit(1);
    [{ id: risk }, { id: platform }] = (await db.insert(teams).values([{ organizationId: org!.id, name: "Risk" }, { organizationId: org!.id, name: "Platform" }]).returning({ id: teams.id })) as [{ id: string }, { id: string }];
    await db.insert(ownershipRules).values([
      { name: "risk", pattern: "acme/risk-*", teamId: risk },
      { name: "everything", pattern: "acme/*", teamId: platform },
    ]);
  });

  it("gives a new matching repository a workspace on the rule's team within one App sync", async () => {
    const synced: string[] = [];
    const { created } = await appSync({ "acme/risk-models": "trunk", "other/x": "main" }, synced);
    expect(created.map((c) => [c.repo, c.rule])).toEqual([["acme/risk-models", "risk"]]);
    const [ws] = await db.select().from(workspaces);
    expect(ws).toMatchObject({ name: "acme/risk-models", repo: "acme/risk-models", baseBranch: "trunk", teamId: risk, codeHost: null });
    expect(ws!.managedByRule).not.toBeNull();
    expect(synced).toEqual([ws!.id]);
    const [event] = await db.select().from(auditEvents).where(eq(auditEvents.action, "workspace.created"));
    expect(event).toMatchObject({ actorKind: "system", targetId: ws!.id, summary: "Created the workspace acme/risk-models for acme/risk-models" });
    expect(event!.data).toMatchObject({ rule: "risk", teamId: risk });

    // The next sync finds it already there; a repository the App newly reads gets one.
    expect((await appSync({ "acme/risk-models": "trunk", "acme/web": "main" })).created.map((c) => [c.repo, c.rule])).toEqual([["acme/web", "everything"]]);
    expect(await db.select({ n: sql<number>`count(*)::int` }).from(workspaces)).toEqual([{ n: 2 }]);
  });

  it("leaves repositories that already have a workspace alone, in any case", async () => {
    await db.insert(workspaces).values({ name: "Web", repo: "Acme/Web", teamId: null });
    expect((await appSync({ "acme/web": "main" })).created).toEqual([]);
    const [ws] = await db.select().from(workspaces);
    expect(ws).toMatchObject({ name: "Web", teamId: null, managedByRule: null });
  });

  it("skips a repository another business unit owns", async () => {
    const [unit] = await db.insert(businessUnits).values({ name: "Treasury" }).returning({ id: businessUnits.id });
    await db.insert(repositoryOwners).values({ pattern: "acme/risk-ledger", unitId: unit!.id });
    const { created, skipped } = await appSync({ "acme/risk-ledger": "main" });
    expect(created).toEqual([]);
    expect(skipped).toEqual([{ repo: "acme/risk-ledger", rule: "risk", reason: "Risk can't use acme/risk-ledger: it belongs to the Treasury business unit." }]);
  });

  it("releases its workspaces when a rule is removed", async () => {
    await appSync({ "acme/risk-models": "main" });
    await db.delete(ownershipRules).where(eq(ownershipRules.name, "risk"));
    const [ws] = await db.select().from(workspaces);
    expect(ws).toMatchObject({ teamId: risk, managedByRule: null });
    expect(await db.select().from(codeRepos)).toHaveLength(1);
  });
});
