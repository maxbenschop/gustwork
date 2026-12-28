/**
 * HALL-50 acceptance: claiming installations of the one public GitHub App. Real migrations and
 * row-level security (PGlite, connected as gustwork_app), a fake GitHub for the people involved.
 *
 * GitHub organization x-corp has one installation of the App (GitHub allows one per account):
 * - `contractor` is a member of x-corp and admin of one repository, so GitHub let them install it;
 * - `outsider` is an outside collaborator with read access to one repository;
 * - `owner` is an owner of x-corp.
 */
import { generateKeyPairSync } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import { createClaimState, installationForClaim, installationRoute, mintableInstallations, recordInstallation, scopedDb, type Db } from "@gustwork/db";
import * as schema from "@gustwork/db";
import { migratedPglite, pglitePool, pgliteSystemDb } from "@gustwork/db/testing";
import { GitHubApp } from "@gustwork/forge-github";
import { RepoUnreachable } from "@gustwork/core";
import { beforeAll, describe, expect, it } from "vitest";
import { claimFound, finishApproval, finishConnect, FOUND_TTL_MS, makeApprovalLink, type ClaimDeps, type FoundInstallations } from "./github-claim";

const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });
const X_CORP = { id: 900, login: "x-corp", type: "Organization" as const };
const PEOPLE: Record<string, { id: number; membership: number | { role: string; state: string } }> = {
  contractor: { id: 1, membership: { role: "member", state: "active" } },
  outsider: { id: 2, membership: 404 },
  owner: { id: 3, membership: { role: "admin", state: "active" } },
};

/** GitHub's user authorization and membership answers: the `code` names the person who signed in. */
const github = (async (url: string, init: RequestInit) => {
  const auth = String((init.headers as Record<string, string>)?.authorization ?? "");
  if (url.endsWith("/login/oauth/access_token")) return json(200, { access_token: `tok-${JSON.parse(String(init.body)).code}` });
  const who = auth.replace("Bearer tok-", "");
  if (url.endsWith("/user")) return PEOPLE[who] ? json(200, { id: PEOPLE[who].id, login: who, type: "User" }) : json(401, {});
  const m = /\/user\/memberships\/orgs\/([^/]+)$/.exec(url);
  if (m) {
    const membership = m[1] === "x-corp" ? PEOPLE[who]?.membership : 404;
    return typeof membership === "object" ? json(200, { ...membership, organization: { id: X_CORP.id } }) : json(404, { message: "Not Found" });
  }
  if (url.includes("/applications/")) return new Response(null, { status: 204 });
  return json(404, {});
}) as typeof fetch;

describe("claiming a hosted GitHub App installation", { timeout: 60_000 }, () => {
  let pg: PGlite;
  let system: Db;
  const as = (org: string | null) => scopedDb(pglitePool(pg), () => org);
  const deps = (org: string): ClaimDeps => ({ db: as(org), oauth: { clientId: "c", clientSecret: "s", fetch: github }, redirectUri: "https://gustwork.test/github/callback", waitMs: 0 });
  const org = async (name: string) => (await system.insert(schema.organizations).values({ name, slug: name.toLowerCase() }).returning())[0]!.id;
  const admin = async (organizationId: string, email: string) => (await system.insert(schema.users).values({ organizationId, name: email, email, role: "owner" }).returning())[0]!.id;
  /** Connect GitHub, started by `userId` in `orgId`, finished by whoever signs in to GitHub as `person`. */
  const connect = async (orgId: string, userId: string, installationId: number, person: string) => {
    const secret = await createClaimState(as(orgId), { kind: "connect", userId });
    return { secret, outcome: await finishConnect(deps(orgId), { secret, userId, installationId, code: person }) };
  };

  /** GitHub's App on two companies; a run of `orgId` may mint only from that organization's installations. */
  const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  const app = new GitHubApp({
    appId: "1",
    privateKey: pem,
    fetch: (async (url: string) => {
      if (url.endsWith("/repos/x-corp/api/installation") || url.endsWith("/repos/x-corp/web/installation")) return json(200, { id: 10 });
      if (/\/app\/installations\/\d+\/access_tokens$/.test(url)) return json(201, { token: "ghs_x", expires_at: new Date(Date.now() + 3600_000).toISOString() });
      return json(404, {});
    }) as typeof fetch,
  });
  const mint = (orgId: string, repo: string) => app.session(undefined, () => mintableInstallations(as(orgId))).token(repo);

  let contractors: string;
  let contractor: string;
  let owners: string;
  let ownerUser: string;

  beforeAll(async () => {
    pg = await migratedPglite();
    system = pgliteSystemDb(pg);
    contractors = await org("Contractors");
    contractor = await admin(contractors, "dev@contractors.example");
    owners = await org("XCorpGustwork");
    ownerUser = await admin(owners, "owner@x-corp.example");
    // The contractor installs the App on the one repository they administer. GitHub's signed webhook names them as sender.
    await recordInstallation(as(null), { installationId: 10, account: X_CORP, sender: { id: 1, login: "contractor" }, suspendedAt: null });
  }, 120_000);

  it("refuses a member who is admin of one repository: the installation stays unclaimed and mints nothing", async () => {
    const { outcome } = await connect(contractors, contractor, 10, "contractor");
    expect(outcome.result).toBe("not_admin");
    expect((await installationForClaim(as(contractors), 10))?.holder).toBe("unclaimed");
    expect(await mintableInstallations(as(contractors))).toEqual([]);
    expect(await installationRoute(as(null), 10)).toBeNull();
    await expect(mint(contractors, "x-corp/api")).rejects.toBeInstanceOf(RepoUnreachable);
  });

  it("refuses an outside collaborator with read access to one repository, holding a valid state for their own organization", async () => {
    const outsiders = await org("Outsiders");
    const someone = await admin(outsiders, "me@outsiders.example");
    const { outcome } = await connect(outsiders, someone, 10, "outsider");
    expect(outcome.result).toBe("not_admin");
    expect(await mintableInstallations(as(outsiders))).toEqual([]);
  });

  it("refuses a replayed state, and a state made for another person or organization", async () => {
    const { secret } = await connect(contractors, contractor, 10, "contractor");
    expect((await finishConnect(deps(contractors), { secret, userId: contractor, installationId: 10, code: "owner" })).result).toBe("bad_state");
    const fresh = await createClaimState(as(contractors), { kind: "connect", userId: contractor });
    expect((await finishConnect(deps(owners), { secret: fresh, userId: ownerUser, installationId: 10, code: "owner" })).result).toBe("bad_state");
    expect((await finishConnect(deps(contractors), { secret: fresh, userId: ownerUser, installationId: 10, code: "owner" })).result).toBe("bad_state");
  });

  it("refuses an installation_id GitHub hasn't reported, and one the state didn't record", async () => {
    expect((await connect(contractors, contractor, 77, "owner")).outcome.result).toBe("unknown");
    const secret = await createClaimState(as(contractors), { kind: "connect", userId: contractor, installationId: 10 });
    expect((await finishConnect(deps(contractors), { secret, userId: contractor, installationId: 11, code: "owner" })).result).toBe("unknown");
  });

  it("an owner of x-corp claims it from a second Gustwork organization; the first gets no workspace, token or event for x-corp's repositories", async () => {
    // The owner adds x-corp's other repositories to the same installation on GitHub, then claims it.
    const { outcome } = await connect(owners, ownerUser, 10, "owner");
    expect(outcome).toMatchObject({ result: "claimed", account: { login: "x-corp" }, github: { login: "owner" } });
    expect(await installationRoute(as(null), 10)).toBe(owners);
    expect(await mintableInstallations(as(owners))).toEqual([10]);
    expect(await mint(owners, "x-corp/web")).toBe("ghs_x");
    // Creating a workspace runs the same check (`assertRepoReachable` → `installationIn`).
    for (const repo of ["x-corp/api", "x-corp/web"]) {
      await expect(app.installationIn(repo, () => mintableInstallations(as(contractors)))).rejects.toBeInstanceOf(RepoUnreachable);
      await expect(mint(contractors, repo)).rejects.toBeInstanceOf(RepoUnreachable);
    }
    // No silent takeover: even an owner can't claim it again for another organization.
    const third = await org("Third");
    expect((await connect(third, await admin(third, "a@third.example"), 10, "owner")).outcome.result).toBe("taken");
    expect(await installationRoute(as(null), 10)).toBe(owners);
  });

  describe("the owner-approval link", () => {
    const Y_CORP = { id: 901, login: "y-corp", type: "Organization" as const };
    beforeAll(async () => {
      PEOPLE.yowner = { id: 4, membership: 404 };
      await recordInstallation(as(null), { installationId: 20, account: Y_CORP, sender: { id: 1, login: "contractor" }, suspendedAt: null });
    });
    const yGitHub = (async (url: string, init: RequestInit) => {
      const who = String((init.headers as Record<string, string>)?.authorization ?? "").replace("Bearer tok-", "");
      if (/\/user\/memberships\/orgs\/y-corp$/.test(url)) return who === "yowner" ? json(200, { role: "admin", state: "active", organization: { id: Y_CORP.id } }) : json(404, {});
      return github(url, init);
    }) as typeof fetch;
    const yDeps = (orgId: string): ClaimDeps => ({ ...deps(orgId), oauth: { clientId: "c", clientSecret: "s", fetch: yGitHub } });
    const secretOf = (link: string) => link.split("/").pop()!;

    it("works only when the GitHub user who opens it administers the account, and only once", async () => {
      const link = await makeApprovalLink(as(contractors), 20, contractor, "https://contractors.gustwork.test");
      expect(link).toMatch(/^https:\/\/contractors\.gustwork\.test\/github\/approve\/[A-Za-z0-9_-]{40,}$/);
      // The contractor opens it themselves: not an admin of y-corp. The link is used up.
      expect((await finishApproval(yDeps(contractors), { secret: secretOf(link), code: "contractor" })).result).toBe("not_admin");
      expect((await finishApproval(yDeps(contractors), { secret: secretOf(link), code: "yowner" })).result).toBe("bad_state");
      expect((await installationForClaim(as(contractors), 20))?.holder).toBe("unclaimed");
    });

    it("works only for the organization it was made for", async () => {
      const link = await makeApprovalLink(as(contractors), 20, contractor, "https://contractors.gustwork.test");
      expect((await finishApproval(yDeps(owners), { secret: secretOf(link), code: "yowner" })).result).toBe("bad_state");
      expect((await finishApproval(yDeps(contractors), { secret: secretOf(link), code: "yowner" })).result).toBe("claimed");
      expect(await installationRoute(as(null), 20)).toBe(contractors);
      expect((await finishApproval(yDeps(contractors), { secret: secretOf(link), code: "yowner" })).result).toBe("bad_state");
    });
  });

  describe("finding installations made outside Connect GitHub (HALL-61)", () => {
    const Z_CORP = { id: 902, login: "z-corp", type: "Organization" as const };
    const ZOWNER = { id: 5, login: "zowner", type: "User" as const };
    const Q_CORP = { id: 903, login: "q-corp", type: "Organization" as const };
    beforeAll(async () => {
      PEOPLE.zowner = { id: 5, membership: 404 };
      // Unclaimed: z-corp's (zowner owns it, contractor is a member) and zowner's own account.
      await recordInstallation(as(null), { installationId: 30, account: Z_CORP, sender: { id: 1, login: "contractor" }, suspendedAt: null });
      await recordInstallation(as(null), { installationId: 31, account: ZOWNER, sender: { id: 5, login: "zowner" }, suspendedAt: null });
      // Suspended on GitHub, and one GitHub reports on another account than Gustwork recorded.
      await recordInstallation(as(null), { installationId: 32, account: Q_CORP, sender: null, suspendedAt: new Date() });
      await recordInstallation(as(null), { installationId: 33, account: { id: 904, login: "w-corp", type: "Organization" }, sender: null, suspendedAt: null });
    });
    /** GitHub lists the App's installations the person can reach: x-corp's (claimed), z-corp's, theirs, and some Gustwork won't offer. */
    const zGitHub = (async (url: string, init: RequestInit) => {
      const who = String((init.headers as Record<string, string>)?.authorization ?? "").replace("Bearer tok-", "");
      if (/\/user\/installations\?/.test(url)) {
        const all = [
          { id: 10, account: X_CORP },
          { id: 30, account: Z_CORP },
          { id: 32, account: Q_CORP },
          { id: 33, account: { id: 999, login: "w-corp", type: "Organization" } },
          { id: 77, account: Z_CORP },
          ...(who === "zowner" ? [{ id: 31, account: ZOWNER }] : []),
        ];
        return json(200, { total_count: all.length, installations: who in PEOPLE ? all : [] });
      }
      if (/\/user\/memberships\/orgs\/(z-corp|q-corp)$/.test(url)) {
        const org = url.endsWith("z-corp") ? Z_CORP : Q_CORP;
        return who === "zowner" ? json(200, { role: "admin", state: "active", organization: { id: org.id } }) : json(200, { role: "member", state: "active", organization: { id: org.id } });
      }
      return github(url, init);
    }) as typeof fetch;
    const zDeps = (orgId: string): ClaimDeps => ({ ...deps(orgId), oauth: { clientId: "c", clientSecret: "s", fetch: zGitHub } });
    const find = async (orgId: string, userId: string, person: string) =>
      finishConnect(zDeps(orgId), { secret: await createClaimState(as(orgId), { kind: "connect", userId }), userId, installationId: null, code: person });
    const sealed = (orgId: string, userId: string, o: Awaited<ReturnType<typeof find>>): FoundInstallations => {
      if (o.result !== "found") throw new Error(o.result);
      return { organizationId: orgId, userId, github: o.github, installations: o.installations, expiresAt: Date.now() + FOUND_TTL_MS };
    };

    it("a member who isn't an owner sees none", async () => {
      const outcome = await find(contractors, contractor, "contractor");
      expect(outcome).toMatchObject({ result: "found", github: { login: "contractor" }, installations: [] });
    });

    it("an owner sees the unclaimed installations on accounts they own, and nothing claimed, suspended or mismatched", async () => {
      const zs = await org("ZsGustwork");
      const z = await admin(zs, "z@z-corp.example");
      const outcome = await find(zs, z, "zowner");
      expect(outcome.result).toBe("found");
      if (outcome.result !== "found") return;
      expect(outcome.installations.map((i) => [i.installationId, i.account.login])).toEqual([
        [30, "z-corp"],
        [31, "zowner"],
      ]);
      // The state is used up like any other.
      expect((await finishConnect(zDeps(zs), { secret: null, userId: z, installationId: null, code: "zowner" })).result).toBe("bad_state");
    });

    it("claims one picked from the list, only for the admin and organization it was made for, while fresh", async () => {
      const zs = await org("ZsGustwork2");
      const z = await admin(zs, "z2@z-corp.example");
      const other = await admin(zs, "other@z-corp.example");
      const list = sealed(zs, z, await find(zs, z, "zowner"));
      expect((await claimFound(as(zs), list, { organizationId: zs, userId: other, installationId: 30 })).result).toBe("bad_state");
      expect((await claimFound(as(contractors), list, { organizationId: contractors, userId: z, installationId: 30 })).result).toBe("bad_state");
      expect((await claimFound(as(zs), list, { organizationId: zs, userId: z, installationId: 10 })).result).toBe("bad_state");
      expect((await claimFound(as(zs), list, { organizationId: zs, userId: z, installationId: 30, now: new Date(Date.now() + FOUND_TTL_MS + 1000) })).result).toBe("bad_state");
      expect((await claimFound(as(zs), null, { organizationId: zs, userId: z, installationId: 30 })).result).toBe("bad_state");
      expect(await claimFound(as(zs), list, { organizationId: zs, userId: z, installationId: 30 })).toMatchObject({ result: "claimed", account: { login: "z-corp" }, github: { login: "zowner" } });
      expect(await installationRoute(as(null), 30)).toBe(zs);
      expect(await mintableInstallations(as(zs))).toEqual([30]);
      // Claimed since the list was made: another organization's stale list gets nothing.
      const ys = await org("ZsGustwork3");
      const y = await admin(ys, "y@z-corp.example");
      const stale: FoundInstallations = { ...list, organizationId: ys, userId: y };
      expect((await claimFound(as(ys), stale, { organizationId: ys, userId: y, installationId: 30 })).result).toBe("taken");
      // And it is no longer offered.
      const again = await find(ys, y, "zowner");
      expect(again.result === "found" && again.installations.map((i) => i.installationId)).toEqual([31]);
    });
  });
});
