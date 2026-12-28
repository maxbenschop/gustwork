/**
 * HALL-50: hosted GitHub App installations are held by one organization each, only claimed ones
 * mint tokens or route webhooks, and claim states work once. On PGlite with the real migrations,
 * connected as gustwork_app as web and worker are on hosted.
 */
import type { PGlite } from "@electric-sql/pglite";
import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import * as schema from "../src/schema";
import { scopedDb } from "../src/tenancy";
import { migratedPglite, pglitePool, pgliteSystemDb } from "../src/testing";
import {
  claimInstallation,
  consumeClaimState,
  createClaimState,
  installationForClaim,
  installationRoute,
  mintableInstallations,
  moveInstallation,
  noteClaimStateInstallation,
  organizationInstallations,
  peekClaimState,
  recordInstallation,
  releaseInstallation,
  removeInstallation,
  setInstallationSuspended,
} from "../src/github-installations";
import type { Db } from "../src/index";

describe("hosted GitHub App installations (Postgres)", { timeout: 60_000 }, () => {
  let pg: PGlite;
  let system: Db;
  let app: Db;
  const as = (org: string | null) => scopedDb(pglitePool(pg), () => org);
  const org = async (name: string) => (await system.insert(schema.organizations).values({ name, slug: name.toLowerCase() }).returning())[0]!.id;
  const user = async (organizationId: string, email: string) =>
    (await system.insert(schema.users).values({ organizationId, name: email, email, role: "owner" }).returning())[0]!.id;
  const workspace = async (organizationId: string, repo: string) =>
    (await system.insert(schema.workspaces).values({ organizationId, name: repo, repo }).returning())[0]!.id;
  const paused = async (id: string) => (await system.select().from(schema.workspaces).where(eq(schema.workspaces.id, id)))[0]!.githubPausedAt !== null;
  const xCorp = { id: 900, login: "x-corp", type: "Organization" as const };

  beforeAll(async () => {
    pg = await migratedPglite();
    system = pgliteSystemDb(pg);
    app = as(null);
  });

  it("an installation GitHub reports is unclaimed: it routes nowhere and nobody mints from it", async () => {
    const acme = await org("Acme");
    await recordInstallation(app, { installationId: 1, account: xCorp, sender: { id: 77, login: "contractor" }, suspendedAt: null });
    expect(await installationRoute(app, 1)).toBeNull();
    expect(await mintableInstallations(as(acme))).toEqual([]);
    expect(await installationForClaim(as(acme), 1)).toEqual({ account: xCorp, holder: "unclaimed", suspended: false });
    // The sender is recorded, and gives no claim of its own.
    const [row] = await system.select().from(schema.githubInstallations).where(eq(schema.githubInstallations.installationId, 1));
    expect(row).toMatchObject({ organizationId: null, senderLogin: "contractor" });
    // Unknown installations: nothing at all.
    expect(await installationRoute(app, 999)).toBeNull();
    expect(await installationForClaim(as(acme), 999)).toBeNull();
  });

  it("gustwork_app can't read or write the table directly", async () => {
    await expect(app.select().from(schema.githubInstallations)).rejects.toThrow();
    await expect(as(await org("Mallory")).insert(schema.githubInstallations).values({ installationId: 5, accountId: 5, account: "m", accountType: "User" })).rejects.toThrow();
  });

  it("one organization holds an installation: the other can't take it, mint from it or get its events", async () => {
    const a = await org("OrgA");
    const b = await org("OrgB");
    await recordInstallation(app, { installationId: 2, account: { id: 901, login: "y-corp", type: "Organization" }, sender: null, suspendedAt: null });
    const owner = await user(b, "owner@y.example");
    expect(await claimInstallation(as(b), 2, 901, { id: 11, login: "y-owner" }, owner)).toBe("claimed");
    expect(await installationRoute(app, 2)).toBe(b);
    expect(await mintableInstallations(as(b))).toEqual([2]);
    expect(await mintableInstallations(as(a))).toEqual([]);
    expect(await claimInstallation(as(a), 2, 901, { id: 12, login: "someone" }, null)).toBe("taken");
    expect(await installationForClaim(as(a), 2)).toMatchObject({ holder: "other" });
    expect(await claimInstallation(as(b), 2, 901, { id: 11, login: "y-owner" }, owner)).toBe("already");
    // A claim names the account it checked: a mismatch claims nothing.
    await recordInstallation(app, { installationId: 3, account: { id: 902, login: "z-corp", type: "Organization" }, sender: null, suspendedAt: null });
    expect(await claimInstallation(as(a), 3, 901, { id: 12, login: "someone" }, null)).toBe("unknown");
    expect(await claimInstallation(as(a), 404, 901, { id: 12, login: "someone" }, null)).toBe("unknown");
    // A user id from another organization isn't recorded as the claimer.
    expect(await claimInstallation(as(a), 3, 902, { id: 13, login: "z-owner" }, owner)).toBe("claimed");
    const [row] = await system.select().from(schema.githubInstallations).where(eq(schema.githubInstallations.installationId, 3));
    expect(row).toMatchObject({ organizationId: a, claimedBy: null, claimedByGithubLogin: "z-owner" });
    // A later webhook never changes the holder.
    await recordInstallation(app, { installationId: 3, account: { id: 902, login: "z-renamed", type: "Organization" }, sender: { id: 1, login: "x" }, suspendedAt: null });
    expect(await organizationInstallations(as(a))).toMatchObject([{ installationId: 3, account: "z-renamed" }]);
  });

  it("suspended installations route nowhere and mint nothing until unsuspended", async () => {
    const c = await org("OrgC");
    await recordInstallation(app, { installationId: 4, account: { id: 903, login: "c-corp", type: "Organization" }, sender: null, suspendedAt: null });
    await claimInstallation(as(c), 4, 903, { id: 14, login: "c-owner" }, null);
    await setInstallationSuspended(app, 4, new Date());
    expect(await installationRoute(app, 4)).toBeNull();
    expect(await mintableInstallations(as(c))).toEqual([]);
    await setInstallationSuspended(app, 4, null);
    expect(await installationRoute(app, 4)).toBe(c);
  });

  it("uninstalling or releasing pauses the workspaces on that account; claiming again resumes them", async () => {
    const d = await org("OrgD");
    const other = await org("OrgD2");
    await recordInstallation(app, { installationId: 6, account: { id: 904, login: "D-Corp", type: "Organization" }, sender: null, suspendedAt: null });
    await claimInstallation(as(d), 6, 904, { id: 15, login: "d-owner" }, null);
    const api = await workspace(d, "d-corp/api");
    const elsewhere = await workspace(d, "someone-else/lib");
    const theirs = await workspace(other, "d-corp/api");
    expect(await releaseInstallation(as(other), 6)).toBe(false);
    expect(await releaseInstallation(as(d), 6)).toBe(true);
    expect([await paused(api), await paused(elsewhere), await paused(theirs)]).toEqual([true, false, false]);
    expect(await installationRoute(app, 6)).toBeNull();
    expect(await claimInstallation(as(d), 6, 904, { id: 15, login: "d-owner" }, null)).toBe("claimed");
    expect(await paused(api)).toBe(false);
    await removeInstallation(app, 6);
    expect(await paused(api)).toBe(true);
    expect(await installationForClaim(as(d), 6)).toBeNull();
    expect(await organizationInstallations(as(d))).toEqual([]);
  });

  it("an operator can move an installation, audited on both organizations", async () => {
    const from = await org("OrgE");
    const to = await org("OrgF");
    await recordInstallation(app, { installationId: 7, account: { id: 905, login: "e-corp", type: "User" }, sender: null, suspendedAt: null });
    await claimInstallation(as(from), 7, 905, { id: 905, login: "e-corp" }, null);
    expect(await moveInstallation(system, 7, to, "ops@gustwork.example")).toBe(true);
    expect(await installationRoute(app, 7)).toBe(to);
    for (const o of [from, to]) {
      const events = await system.select().from(schema.auditEvents).where(and(eq(schema.auditEvents.organizationId, o), eq(schema.auditEvents.action, "github.installation_moved")));
      expect(events).toHaveLength(1);
    }
  });

  describe("claim states", () => {
    it("work once, for their own organization, kind and person, until they expire", async () => {
      const g = await org("OrgG");
      const h = await org("OrgH");
      const ada = await user(g, "ada@g.example");
      const bob = await user(g, "bob@g.example");
      const s = await createClaimState(as(g), { kind: "connect", userId: ada });
      // Another organization can't see or use it.
      expect(await consumeClaimState(as(h), s, { kind: "connect", userId: ada })).toBeNull();
      expect(await consumeClaimState(as(g), s, { kind: "approve" })).toBeNull();
      expect(await noteClaimStateInstallation(as(g), s, 42)).toBe(true);
      expect(await noteClaimStateInstallation(as(g), s, 43)).toBe(false);
      expect(await consumeClaimState(as(g), s, { kind: "connect", userId: ada })).toMatchObject({ installationId: 42, userId: ada });
      // Replayed: refused.
      expect(await consumeClaimState(as(g), s, { kind: "connect", userId: ada })).toBeNull();

      // Bound to the person who started it; a wrong person uses it up.
      const s2 = await createClaimState(as(g), { kind: "connect", userId: ada });
      expect(await consumeClaimState(as(g), s2, { kind: "connect", userId: bob })).toBeNull();
      expect(await consumeClaimState(as(g), s2, { kind: "connect", userId: ada })).toBeNull();

      const old = await createClaimState(as(g), { kind: "connect", userId: ada, now: new Date(Date.now() - 3600_000) });
      expect(await consumeClaimState(as(g), old, { kind: "connect", userId: ada })).toBeNull();

      const link = await createClaimState(as(g), { kind: "approve", userId: ada, installationId: 9 });
      expect(await peekClaimState(as(h), link, "approve")).toBeNull();
      expect(await peekClaimState(as(g), link, "approve")).toMatchObject({ installationId: 9 });
      expect(await consumeClaimState(as(g), link, { kind: "approve" })).toMatchObject({ installationId: 9 });
      expect(await peekClaimState(as(g), link, "approve")).toBeNull();
    });
  });
});
