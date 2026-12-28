/**
 * gustwork#221: guest teams on a shared repository. On PGlite with the real migrations, as the
 * scoped application role, so the `runs.team_id` trigger (0062) runs under row-level security as
 * it does in an install, and agrees with `actingTeam` in @gustwork/core.
 */
import type { PGlite } from "@electric-sql/pglite";
import { actingTeam } from "@gustwork/core";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { turnRefusal } from "../src/access";
import { guestsByWorkspace, guestsOf, guestWorkspaceIds } from "../src/guests";
import type { Db } from "../src/index";
import { spendSince } from "../src/policy";
import * as schema from "../src/schema";
import { scopedDb } from "../src/tenancy";
import { migratedPglite, pglitePool, pgliteSystemDb } from "../src/testing";

describe("guest teams (Postgres)", { timeout: 60_000 }, () => {
  let pg: PGlite;
  let db: Db;
  let org: string;
  let n = 0;
  const ids: Record<string, string> = {};

  const team = async (name: string) => (ids[name] = (await db.insert(schema.teams).values({ organizationId: org, name }).returning())[0]!.id);
  const person = async (name: string, teams: string[]) => {
    const id = (await db.insert(schema.users).values({ organizationId: org, name, email: `${name}@acme.test` }).returning())[0]!.id;
    for (const t of teams) await db.insert(schema.teamMembers).values({ organizationId: org, teamId: ids[t]!, userId: id });
    return (ids[name] = id);
  };
  const run = async (workspaceId: string, createdBy: string | null) =>
    (await db.insert(schema.runs).values({ organizationId: org, workspaceId, blueprint: "research", model: "m", harness: "auto", createdBy, branch: `gustwork/r-${++n}` }).returning())[0]!;

  beforeAll(async () => {
    pg = await migratedPglite();
    const system = pgliteSystemDb(pg);
    org = (await system.insert(schema.organizations).values({ name: "Acme", slug: "acme" }).returning())[0]!.id;
    db = scopedDb(pglitePool(pg), () => org);
    for (const t of ["Platform", "Payments", "payments-ops", "Fraud", "Other"]) await team(t);
    await person("plat", ["Platform"]);
    await person("pay", ["Payments"]);
    await person("both", ["Platform", "Payments"]);
    await person("twoGuests", ["payments-ops", "Payments"]);
    await person("fraud", ["Fraud"]);
    await person("other", ["Other"]);
    ids.mono = (await db.insert(schema.workspaces).values({ organizationId: org, name: "mono", repo: "acme/mono", teamId: ids.Platform }).returning())[0]!.id;
    ids.plain = (await db.insert(schema.workspaces).values({ organizationId: org, name: "plain", repo: "acme/plain", teamId: ids.Platform }).returning())[0]!.id;
    await db.insert(schema.workspaceGuests).values([
      { organizationId: org, workspaceId: ids.mono!, teamId: ids.Payments!, level: "hand_off", paths: ["services/payments/**"] },
      { organizationId: org, workspaceId: ids.mono!, teamId: ids["payments-ops"]!, level: "hand_off" },
      { organizationId: org, workspaceId: ids.mono!, teamId: ids.Fraud!, level: "view" },
    ]);
  });

  it("bills a run to the guest team its starter works through, and to the owning team otherwise", async () => {
    expect((await run(ids.mono!, ids.pay!)).teamId).toBe(ids.Payments);
    // In the owning team: the owning team, even when also a guest.
    expect((await run(ids.mono!, ids.both!)).teamId).toBeNull();
    expect((await run(ids.mono!, ids.plat!)).teamId).toBeNull();
    // A View guest team never pays, and a run with nobody behind it is the workspace's.
    expect((await run(ids.mono!, ids.fraud!)).teamId).toBeNull();
    expect((await run(ids.mono!, null)).teamId).toBeNull();
    expect((await run(ids.mono!, ids.other!)).teamId).toBeNull();
  });

  it("picks between two guest teams the way actingTeam does", async () => {
    const guests = await guestsOf(db, ids.mono!);
    for (const who of ["pay", "both", "twoGuests", "fraud", "other", "plat"]) {
      const memberOf = (await db.select({ teamId: schema.teamMembers.teamId }).from(schema.teamMembers).where(eq(schema.teamMembers.userId, ids[who]!))).map((m) => m.teamId);
      const expected = actingTeam(memberOf, { teamId: ids.Platform!, guests });
      const stored = (await run(ids.mono!, ids[who]!)).teamId;
      expect(stored ?? ids.Platform, who).toBe(expected.teamId);
    }
    // "payments-ops" before "Payments": lower-cased, in code point order.
    expect((await run(ids.mono!, ids.twoGuests!)).teamId).toBe(ids.Payments);
  });

  it("changes nothing in a workspace without guests", async () => {
    expect((await run(ids.plain!, ids.pay!)).teamId).toBeNull();
    expect((await run(ids.plain!, ids.plat!)).teamId).toBeNull();
  });

  it("keeps a run's team when it is set, and when memberships change later", async () => {
    const r = (await db.insert(schema.runs).values({ organizationId: org, workspaceId: ids.mono!, blueprint: "research", model: "m", harness: "auto", createdBy: ids.plat!, teamId: ids.Fraud! }).returning())[0]!;
    expect(r.teamId).toBe(ids.Fraud);
    const paid = await run(ids.mono!, ids.pay!);
    await db.insert(schema.teamMembers).values({ organizationId: org, teamId: ids.Platform!, userId: ids.pay! });
    expect((await db.select().from(schema.runs).where(eq(schema.runs.id, paid.id)))[0]!.teamId).toBe(ids.Payments);
    await db.delete(schema.teamMembers).where(eq(schema.teamMembers.userId, ids.pay!));
    await db.insert(schema.teamMembers).values({ organizationId: org, teamId: ids.Payments!, userId: ids.pay! });
  });

  it("counts a guest team's spend toward the guest team, and the rest toward the owner", async () => {
    const guestRun = await run(ids.mono!, ids.pay!);
    const ownerRun = await run(ids.mono!, ids.plat!);
    const call = (runId: string, costUsd: number) => ({ organizationId: org, runId, model: "m", requestedModel: "m", path: "/v1/chat", status: 200, latencyMs: 10, costUsd });
    await db.insert(schema.modelCalls).values([call(guestRun.id, 3.5), call(ownerRun.id, 1.25)]);
    const rows = await spendSince(db, new Date(Date.now() - 3600_000));
    const total = (teamId: string) => rows.filter((r) => r.teamId === teamId).reduce((s, r) => s + r.costUsd, 0);
    expect(total(ids.Payments!)).toBeCloseTo(3.5);
    expect(total(ids.Platform!)).toBeCloseTo(1.25);
  });

  it("lists guests, by workspace and by team, under row-level security", async () => {
    expect((await guestsOf(db, ids.mono!)).map((g) => [g.teamName, g.level, g.paths])).toEqual([
      ["Fraud", "view", []],
      ["Payments", "hand_off", ["services/payments/**"]],
      ["payments-ops", "hand_off", []],
    ]);
    expect([...(await guestsByWorkspace(db, [ids.mono!, ids.plain!])).keys()]).toEqual([ids.mono]);
    expect(await guestWorkspaceIds(db, [ids.Fraud!, ids.Payments!])).toEqual([ids.mono]);
    expect(await guestWorkspaceIds(db, [ids.Other!])).toEqual([]);
    // Another organization sees none of them.
    const elsewhere = (await pgliteSystemDb(pg).insert(schema.organizations).values({ name: "Other", slug: "other-org" }).returning())[0]!.id;
    expect(await guestsOf(scopedDb(pglitePool(pg), () => elsewhere), ids.mono!)).toEqual([]);
  });

  it("holds back a queued message once the person's guest team can only view, or is gone", async () => {
    expect(await turnRefusal(db, ids.pay!, ids.mono!, "research")).toBeNull();
    expect(await turnRefusal(db, ids.fraud!, ids.mono!, "research")).toBe("their team can only view this workspace now");
    expect(await turnRefusal(db, ids.other!, ids.mono!, "research")).toBe("they can no longer open this workspace");
    expect(await turnRefusal(db, ids.plat!, ids.mono!, "plan")).toBeNull();
  });

  it("removes a guest entry with its team, and keeps runs billed to it", async () => {
    const t = await team("Temp");
    await db.insert(schema.workspaceGuests).values({ organizationId: org, workspaceId: ids.mono!, teamId: t, level: "hand_off" });
    const u = await person("temp", ["Temp"]);
    const r = await run(ids.mono!, u);
    expect(r.teamId).toBe(t);
    await db.delete(schema.teams).where(eq(schema.teams.id, t));
    expect((await guestsOf(db, ids.mono!)).some((g) => g.teamId === t)).toBe(false);
    // The team is gone, so its spend falls back to the workspace's team.
    expect((await db.select().from(schema.runs).where(eq(schema.runs.id, r.id)))[0]!.teamId).toBeNull();
  });
});
