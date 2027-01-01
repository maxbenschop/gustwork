/**
 * People (HALL-151): members, invitations, teams and custom roles. For each action, someone without
 * the permission is refused and nothing changes; with it the change lands; and it is audited.
 * Against a real Postgres (PGlite with Gustwork's migrations and row-level security) with the app's
 * own permission checks, run as a signed-in person (test/admin-actions.ts).
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const queue = vi.hoisted(() => ({ enqueued: [] as string[] }));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", async () => (await import("@/test/admin-actions")).nextHeaders());
vi.mock("next/navigation", async () => (await import("@/test/admin-actions")).nextNavigation());
vi.mock("@/lib/db", async () => (await import("@/test/admin-actions")).requestDb());
vi.mock("@/lib/queue", () => ({ enqueueRun: async (id: string) => void queue.enqueued.push(id) }));
/** With `gate.for` set, that many changes wait for each other here: each has done its checks, none has written. */
const gate = vi.hoisted(() => ({ for: 0, waiting: [] as (() => void)[] }));
vi.mock("@/lib/audit", async (orig) => {
  const real = await orig<typeof import("@/lib/audit")>();
  const withAudit = async (...args: Parameters<typeof real.withAudit>) => {
    if (gate.for) {
      const all = new Promise<void>((open) => gate.waiting.push(open));
      if (gate.waiting.length === gate.for) for (const open of gate.waiting.splice(0)) open();
      await all;
    }
    return real.withAudit(...args);
  };
  return { ...real, withAudit };
});

const { audited, auditRows, expectForbidden, form, harness, notAudited, resetDb, s, signInAs, startDb, system } = await import("@/test/admin-actions");
const { and, eq } = await import("drizzle-orm");
const people = await import("./actions");

type Seed = Awaited<ReturnType<typeof resetDb>>;
let acme: Seed["acme"];
let globex: Seed["globex"];
let team: { id: string; name: string };

const user = async (id: string) => (await system().select().from(s.users).where(eq(s.users.id, id)))[0]!;
const teamRow = async (id = team.id) => (await system().select().from(s.teams).where(eq(s.teams.id, id)))[0];
const membersOf = async (teamId = team.id) => (await system().select().from(s.teamMembers).where(eq(s.teamMembers.teamId, teamId))).map((m) => ({ userId: m.userId, lead: m.lead }));
const invites = () => system().select().from(s.invitations).where(eq(s.invitations.organizationId, acme.org.id));
const roleRows = () => system().select().from(s.roles).where(eq(s.roles.organizationId, acme.org.id));
const sessionsOf = async (userId: string) => system().select().from(s.authSessions).where(eq(s.authSessions.userId, userId));

beforeAll(startDb, 120_000);

beforeEach(async () => {
  ({ acme, globex } = await resetDb());
  team = (await system().insert(s.teams).values({ organizationId: acme.org.id, name: "Checkout" }).returning())[0]!;
  queue.enqueued = [];
  gate.for = 0;
});

describe("People actions", { timeout: 30_000 }, () => {
  describe("changeMemberRole", () => {
    it("refuses a member, records the refusal and leaves the role", async () => {
      await signInAs(acme.member);
      await expectForbidden(await people.changeMemberRole(acme.viewer.id, form({ role: "admin" })), "manage_members");
      expect((await user(acme.viewer.id)).role).toBe("viewer");
      await notAudited("member.role_changed");
    });

    it("refuses an admin making someone the owner", async () => {
      await signInAs(acme.admin);
      await expectForbidden(await people.changeMemberRole(acme.member.id, form({ role: "owner" })), "manage_members");
      expect((await user(acme.member.id)).role).toBe("member");
    });

    it("refuses an admin changing the owner's role", async () => {
      await signInAs(acme.admin);
      await expectForbidden(await people.changeMemberRole(acme.owner.id, form({ role: "viewer" })), "manage_members");
      expect((await user(acme.owner.id)).role).toBe("owner");
    });

    it("changes the role for an admin and audits it with the permissions lost", async () => {
      await signInAs(acme.admin);
      expect(await people.changeMemberRole(acme.member.id, form({ role: "viewer" }))).toMatchObject({ ok: true });
      expect((await user(acme.member.id)).role).toBe("viewer");
      const row = await audited("member.role_changed", acme.admin);
      expect(row).toMatchObject({ targetType: "person", targetId: acme.member.id, targetName: acme.member.name });
      expect(row.changes[0]).toEqual({ field: "Role", before: "Member", after: "Viewer" });
      expect(row.changes.map((c) => c.field)).toContain("Permissions removed");
    });

    it("doesn't reach someone in another organization", async () => {
      await signInAs(acme.admin);
      expect(await people.changeMemberRole(globex.member.id, form({ role: "viewer" }))).toMatchObject({ ok: false });
      expect((await user(globex.member.id)).role).toBe("member");
    });
  });

  describe("setMemberTeams", () => {
    it("refuses a member", async () => {
      await signInAs(acme.member);
      await expectForbidden(await people.setMemberTeams(acme.member.id, form({ teams: team.id, leads: team.id })), "manage_members");
      expect(await membersOf()).toEqual([]);
    });

    it("puts someone in a team as its lead and audits it", async () => {
      await signInAs(acme.admin);
      expect(await people.setMemberTeams(acme.member.id, form({ teams: team.id, leads: team.id }))).toMatchObject({ ok: true });
      expect(await membersOf()).toEqual([{ userId: acme.member.id, lead: true }]);
      expect(await audited("member.teams_changed", acme.admin)).toMatchObject({ targetId: acme.member.id, changes: [{ field: "Teams", before: null, after: "Checkout (lead)" }] });
    });
  });

  describe("removeMember and restoreMember", () => {
    it("refuses a member removing someone", async () => {
      await signInAs(acme.member);
      await expectForbidden(await people.removeMember(acme.viewer.id, form({})), "manage_members");
      expect((await user(acme.viewer.id)).status).toBe("active");
      await notAudited("member.removed");
    });

    it("refuses an admin removing the owner", async () => {
      await signInAs(acme.admin);
      await expectForbidden(await people.removeMember(acme.owner.id, form({})), "manage_members");
      expect((await user(acme.owner.id)).status).toBe("active");
    });

    it("removes someone for an admin, signs them out, and audits it; restoring brings them back and is audited", async () => {
      await signInAs(acme.member);
      await signInAs(acme.admin);
      await expect(people.removeMember(acme.member.id, form({}))).rejects.toThrow("NEXT_REDIRECT /admin/people?filter=removed");
      expect(await user(acme.member.id)).toMatchObject({ status: "removed", removedBy: acme.admin.id });
      expect(await sessionsOf(acme.member.id)).toEqual([]);
      expect(await audited("member.removed", acme.admin)).toMatchObject({ targetType: "person", targetId: acme.member.id, data: { email: acme.member.email, role: "Member", sessionsEnded: 1 } });

      await expect(people.restoreMember(acme.member.id)).rejects.toThrow(`NEXT_REDIRECT /admin/people/members/${acme.member.id}`);
      expect(await user(acme.member.id)).toMatchObject({ status: "active", removedBy: null, role: "member" });
      expect(await audited("member.restored", acme.admin)).toMatchObject({ targetId: acme.member.id, data: { role: "Member" } });
    });

    it("refuses restoring a business unit's admin to someone who couldn't make them one", async () => {
      const o = acme.org.id;
      const [unit] = await system().insert(s.businessUnits).values({ organizationId: o, name: "Payments" }).returning();
      await system().insert(s.businessUnitAdmins).values({ organizationId: o, unitId: unit!.id, userId: acme.viewer.id });
      await system().update(s.users).set({ status: "removed", removedAt: new Date() }).where(eq(s.users.id, acme.viewer.id));
      const [role] = await system().insert(s.roles).values({ organizationId: o, name: "HR", basedOn: "viewer", permissions: ["manage_members", "view_workspaces", "comment"] }).returning();
      const [hana] = await system().insert(s.users).values({ organizationId: o, name: "Hana", email: "hana@acme.test", role: role!.id }).returning();

      await signInAs(hana!);
      const r = await people.restoreMember(acme.viewer.id);
      await expectForbidden(r, "manage_members");
      expect(JSON.stringify(r)).toContain("You can't grant permissions you don't hold: ");
      expect((await user(acme.viewer.id)).status).toBe("removed");

      // Without the flag they are only a Viewer, which Hana may give.
      await system().delete(s.businessUnitAdmins).where(eq(s.businessUnitAdmins.userId, acme.viewer.id));
      await expect(people.restoreMember(acme.viewer.id)).rejects.toThrow("NEXT_REDIRECT");
      expect((await user(acme.viewer.id)).status).toBe("active");
    });

    it("refuses a member restoring someone", async () => {
      await system().update(s.users).set({ status: "removed", removedAt: new Date() }).where(eq(s.users.id, acme.viewer.id));
      await signInAs(acme.member);
      await expectForbidden(await people.restoreMember(acme.viewer.id), "manage_members");
      expect((await user(acme.viewer.id)).status).toBe("removed");
    });
  });

  describe("signOutEverywhere", () => {
    it("refuses a member", async () => {
      await signInAs(acme.viewer);
      await signInAs(acme.member);
      await expectForbidden(await people.signOutEverywhere(acme.viewer.id), "manage_members");
      expect(await sessionsOf(acme.viewer.id)).toHaveLength(1);
    });

    it("ends every session for an admin, sandbox access included, and audits it", async () => {
      const organizationId = acme.org.id;
      const [ws] = await system().insert(s.workspaces).values({ organizationId, name: "Shop", repo: "acme/shop" }).returning();
      const [run] = await system().insert(s.runs).values({ organizationId, workspaceId: ws!.id, blueprint: "implement", model: "m", harness: "claude-code", status: "taken_over" }).returning();
      await system().insert(s.sandboxSessions).values({ organizationId, runId: run!.id, userId: acme.viewer.id, userName: acme.viewer.name, via: "ssh", tokenHash: "t", expiresAt: new Date(Date.now() + 600_000) });
      await signInAs(acme.viewer);
      await signInAs(acme.viewer);
      await signInAs(acme.admin);
      expect(await people.signOutEverywhere(acme.viewer.id)).toMatchObject({ ok: true });
      expect(await sessionsOf(acme.viewer.id)).toEqual([]);
      expect((await system().select().from(s.sandboxSessions))[0]!.revokedAt).not.toBeNull();
      expect(await audited("sign_in.signed_out_everywhere", acme.admin)).toMatchObject({ targetId: acme.viewer.id, data: { sessions: 2, sandboxAccess: 1 } });
    });
  });

  describe("transferOwnership", () => {
    it("refuses an admin", async () => {
      await signInAs(acme.admin);
      await expectForbidden(await people.transferOwnership(form({ userId: acme.admin.id, confirm: "Acme" })), "transfer_ownership");
      expect((await user(acme.owner.id)).role).toBe("owner");
    });

    it("needs the organization's name typed", async () => {
      await signInAs(acme.owner);
      expect(await people.transferOwnership(form({ userId: acme.admin.id, confirm: "acme" }))).toMatchObject({ ok: false });
      expect((await user(acme.owner.id)).role).toBe("owner");
      await notAudited("ownership.transferred");
    });

    it("makes the admin the owner and the owner an admin, and audits it", async () => {
      await signInAs(acme.owner);
      await expect(people.transferOwnership(form({ userId: acme.admin.id, confirm: "Acme" }))).rejects.toThrow(`NEXT_REDIRECT /admin/people/members/${acme.admin.id}`);
      expect((await user(acme.admin.id)).role).toBe("owner");
      expect((await user(acme.owner.id)).role).toBe("admin");
      expect(await audited("ownership.transferred", acme.owner)).toMatchObject({ targetId: acme.admin.id, data: { previousOwnerId: acme.owner.id } });
    });
  });

  // Both of two requests at once check who the owners are before either has written (gustwork#414).
  describe("two changes to the owners at the same moment", () => {
    const owners = async () => (await system().select().from(s.users).where(and(eq(s.users.organizationId, acme.org.id), eq(s.users.role, "owner"), eq(s.users.status, "active")))).map((u) => u.id);
    const secondOwner = async () => (await system().insert(s.users).values({ organizationId: acme.org.id, name: "Second", email: "second@acme.test", role: "owner" }).returning())[0]!;
    /** The results, a redirect counting as done. */
    const together = async (...calls: (() => Promise<unknown>)[]) => {
      gate.for = calls.length;
      const results = await Promise.allSettled(calls.map((call) => call()));
      return results.map((r) => (r.status === "rejected" ? (String(r.reason).includes("NEXT_REDIRECT") ? { ok: true } : { ok: false, error: String(r.reason) }) : (r.value as { ok: boolean; error?: string })));
    };

    it("keeps an owner when both are demoted", async () => {
      const second = await secondOwner();
      await signInAs(acme.owner);
      const done = await together(() => people.changeMemberRole(second.id, form({ role: "admin" })), () => people.changeMemberRole(acme.owner.id, form({ role: "admin" })));
      expect(done.filter((r) => r.ok)).toHaveLength(1);
      expect(done.find((r) => !r.ok)?.error).toMatch(/owner/);
      expect(await owners()).toHaveLength(1);
      expect(await auditRows("member.role_changed")).toHaveLength(1);
    });

    it("keeps an owner when one is removed and the other demoted", async () => {
      const second = await secondOwner();
      await signInAs(acme.owner);
      const done = await together(() => people.removeMember(second.id, form({})), () => people.changeMemberRole(acme.owner.id, form({ role: "admin" })));
      expect(done.filter((r) => r.ok)).toHaveLength(1);
      expect(await owners()).toHaveLength(1);
      expect((await auditRows("member.removed")).length + (await auditRows("member.role_changed")).length).toBe(1);
    });

    it("keeps an owner when ownership goes to an admin who is demoted or removed", async () => {
      const [next] = await system().insert(s.users).values({ organizationId: acme.org.id, name: "Next", email: "next@acme.test", role: "admin" }).returning();
      const transfer = () => people.transferOwnership(form({ userId: next!.id, confirm: "Acme" }));
      for (const other of [() => people.changeMemberRole(next!.id, form({ role: "viewer" })), () => people.removeMember(next!.id, form({}))]) {
        for (const order of [[transfer, other], [other, transfer]]) {
          await system().update(s.users).set({ role: "owner", status: "active" }).where(eq(s.users.id, acme.owner.id));
          await system().update(s.users).set({ role: "admin", status: "active", removedAt: null, removedBy: null }).where(eq(s.users.id, next!.id));
          await signInAs(acme.owner);
          const done = await together(...order);
          expect(done.filter((r) => r.ok)).toHaveLength(1);
          expect(await owners()).toHaveLength(1);
        }
      }
    });
  });

  describe("invitations", () => {
    it("refuses a viewer inviting", async () => {
      await signInAs(acme.viewer);
      await expectForbidden(await people.createInvites(form({ emails: "new@acme.test", role: "member" })), "manage_members");
      expect(await invites()).toEqual([]);
      await notAudited("member.invited");
    });

    it("refuses a member, who leads no team, inviting", async () => {
      await signInAs(acme.member);
      await expectForbidden(await people.createInvites(form({ emails: "new@acme.test", role: "member" })), "manage_members");
      expect(await invites()).toEqual([]);
    });

    it("invites for an admin, one event per person, never recording the link", async () => {
      await signInAs(acme.admin);
      const r = await people.createInvites(form({ emails: `ana@acme.test, bo@acme.test, ${acme.member.email}`, role: "member", teams: team.id }));
      expect(r).toMatchObject({ ok: true, data: { skipped: [{ email: acme.member.email, reason: "Already a member" }] } });
      const created = (r as { data: { created: { email: string; path: string }[] } }).data.created;
      expect(created.map((c) => c.email)).toEqual(["ana@acme.test", "bo@acme.test"]);
      const rows = await invites();
      expect(rows.map((i) => [i.email, i.role, i.teamIds, i.invitedBy]).sort()).toEqual([
        ["ana@acme.test", "member", [team.id], acme.admin.id],
        ["bo@acme.test", "member", [team.id], acme.admin.id],
      ]);
      const events = await auditRows("member.invited");
      expect(events.map((e) => [e.actorId, e.targetType, e.targetName, e.data.role, e.data.teams]).sort()).toEqual([
        [acme.admin.id, "invitation", "ana@acme.test", "Member", ["Checkout"]],
        [acme.admin.id, "invitation", "bo@acme.test", "Member", ["Checkout"]],
      ]);
      for (const c of created) expect(JSON.stringify(events)).not.toContain(c.path.split("/").pop()!);
    });

    it("revokes and resends an invitation for an admin, auditing each", async () => {
      const [inv] = await system().insert(s.invitations).values({ organizationId: acme.org.id, email: "ana@acme.test", role: "member", tokenHash: "h1", invitedBy: acme.owner.id, expiresAt: new Date(Date.now() + 86_400_000) }).returning();
      await signInAs(acme.admin);
      expect(await people.revokeInvite(inv!.id)).toMatchObject({ ok: true });
      expect((await invites())[0]!.revokedAt).toBeInstanceOf(Date);
      expect(await audited("invite.revoked", acme.admin)).toMatchObject({ targetType: "invitation", targetId: inv!.id, targetName: "ana@acme.test" });

      expect(await people.resendInvite(inv!.id)).toMatchObject({ ok: true, data: { email: "ana@acme.test" } });
      const after = (await invites())[0]!;
      expect(after).toMatchObject({ revokedAt: null, invitedBy: acme.admin.id });
      expect(after.tokenHash).not.toBe("h1");
      expect(await audited("invite.resent", acme.admin)).toMatchObject({ targetId: inv!.id });
    });

    it("refuses a viewer revoking an invitation", async () => {
      const [inv] = await system().insert(s.invitations).values({ organizationId: acme.org.id, email: "ana@acme.test", role: "member", tokenHash: "h1", invitedBy: acme.owner.id, expiresAt: new Date(Date.now() + 86_400_000) }).returning();
      await signInAs(acme.viewer);
      await expectForbidden(await people.revokeInvite(inv!.id), "manage_members");
      expect((await invites())[0]!.revokedAt).toBeNull();
    });
  });

  describe("the invite link", () => {
    it("refuses a member turning it on", async () => {
      await signInAs(acme.member);
      await expectForbidden(await people.setInviteLink(form({ enabled: "on", domains: "acme.test" })), "manage_members");
      expect((await system().select().from(s.organizations).where(eq(s.organizations.id, acme.org.id)))[0]!.inviteLinkEnabled).toBe(false);
    });

    it("turns it on and resets it for an admin, auditing each", async () => {
      await signInAs(acme.admin);
      expect(await people.setInviteLink(form({ enabled: "on", domains: "acme.test" }))).toMatchObject({ ok: true });
      const [org] = await system().select().from(s.organizations).where(eq(s.organizations.id, acme.org.id));
      expect(org).toMatchObject({ inviteLinkEnabled: true, inviteDomains: ["acme.test"] });
      expect((await audited("invite_link.changed", acme.admin)).changes).toEqual(
        expect.arrayContaining([
          { field: "Invite link", before: "Off", after: "On" },
          { field: "Domains", before: null, after: "acme.test" },
        ]),
      );

      expect(await people.resetInviteLink()).toMatchObject({ ok: true });
      const [reset] = await system().select().from(s.organizations).where(eq(s.organizations.id, acme.org.id));
      expect(reset!.inviteLinkToken).not.toBe(org!.inviteLinkToken);
      await audited("invite_link.reset", acme.admin);
    });

    it("refuses domains anyone can get an address at, and leaves the link as it was", async () => {
      await signInAs(acme.admin);
      expect(await people.setInviteLink(form({ enabled: "on", domains: "acme.test, @Gmail.com" }))).toEqual({
        ok: false,
        error: "gmail.com is a public email service, so anyone could join. Invite people by email instead.",
      });
      expect((await system().select().from(s.organizations).where(eq(s.organizations.id, acme.org.id)))[0]).toMatchObject({ inviteLinkEnabled: false, inviteDomains: [] });
      await notAudited("invite_link.changed");
    });

    it("can still be turned off where such a domain was saved before", async () => {
      await system().update(s.organizations).set({ inviteLinkEnabled: true, inviteDomains: ["gmail.com"] }).where(eq(s.organizations.id, acme.org.id));
      await signInAs(acme.admin);
      expect(await people.setInviteLink(form({ domains: "gmail.com" }))).toMatchObject({ ok: true });
      expect((await system().select().from(s.organizations).where(eq(s.organizations.id, acme.org.id)))[0]!.inviteLinkEnabled).toBe(false);
    });

    it("refuses a member resetting it", async () => {
      await signInAs(acme.member);
      await expectForbidden(await people.resetInviteLink(), "manage_members");
      await notAudited("invite_link.reset");
    });
  });

  describe("decideJoinRequest", () => {
    const ask = async () => (await system().insert(s.joinRequests).values({ organizationId: acme.org.id, name: "Ana", email: "ana@acme.test", teamId: team.id }).returning())[0]!;

    it("refuses a viewer", async () => {
      const req = await ask();
      await signInAs(acme.viewer);
      await expectForbidden(await people.decideJoinRequest(req.id, true), "manage_members");
      expect((await system().select().from(s.joinRequests).where(eq(s.joinRequests.id, req.id)))[0]!.status).toBe("pending");
    });

    it("approves for an admin: the person joins as a Member of the team, and it is audited", async () => {
      const req = await ask();
      await signInAs(acme.admin);
      expect(await people.decideJoinRequest(req.id, true)).toMatchObject({ ok: true });
      const [ana] = await system().select().from(s.users).where(and(eq(s.users.organizationId, acme.org.id), eq(s.users.email, "ana@acme.test")));
      expect(ana).toMatchObject({ role: "member", status: "active" });
      expect(await membersOf()).toEqual([{ userId: ana!.id, lead: false }]);
      expect(await audited("join_request.approved", acme.admin)).toMatchObject({ targetType: "person", targetId: ana!.id, data: { email: "ana@acme.test", team: "Checkout" } });
    });

    it("brings a removed person back without the teams and business unit admin flags they had (#187)", async () => {
      const [unit] = await system().insert(s.businessUnits).values({ organizationId: acme.org.id, name: "Payments" }).returning();
      const [old] = await system().insert(s.teams).values({ organizationId: acme.org.id, name: "Ledger" }).returning();
      await system().insert(s.teamMembers).values({ organizationId: acme.org.id, teamId: old!.id, userId: acme.member.id, lead: true });
      await system().insert(s.businessUnitAdmins).values({ organizationId: acme.org.id, unitId: unit!.id, userId: acme.member.id });
      await signInAs(acme.admin);
      await expect(people.removeMember(acme.member.id, form({}))).rejects.toThrow("NEXT_REDIRECT");
      // Removal by hand keeps both, for Restore.
      expect(await membersOf(old!.id)).toEqual([{ userId: acme.member.id, lead: true }]);
      const [req] = await system().insert(s.joinRequests).values({ organizationId: acme.org.id, name: acme.member.name, email: acme.member.email, teamId: team.id }).returning();
      expect(await people.decideJoinRequest(req!.id, true)).toMatchObject({ ok: true });
      expect(await user(acme.member.id)).toMatchObject({ status: "active", role: "member" });
      expect(await membersOf(old!.id)).toEqual([]);
      expect(await membersOf()).toEqual([{ userId: acme.member.id, lead: false }]);
      expect(await system().select().from(s.businessUnitAdmins).where(eq(s.businessUnitAdmins.userId, acme.member.id))).toEqual([]);
    });

    it("declines for an admin and audits it, adding nobody", async () => {
      const req = await ask();
      await signInAs(acme.admin);
      expect(await people.decideJoinRequest(req.id, false)).toMatchObject({ ok: true });
      expect(await system().select().from(s.users).where(eq(s.users.email, "ana@acme.test"))).toEqual([]);
      expect(await audited("join_request.declined", acme.admin)).toMatchObject({ targetId: null, targetName: "Ana" });
    });
  });

  describe("teams", () => {
    it("refuses a member creating a team", async () => {
      await signInAs(acme.member);
      await expectForbidden(await people.createTeam(form({ name: "Growth" })), "manage_members");
      expect(await system().select().from(s.teams).where(eq(s.teams.name, "Growth"))).toEqual([]);
    });

    it("creates and renames a team for an admin, auditing each", async () => {
      await signInAs(acme.admin);
      expect(await people.createTeam(form({ name: "Growth" }))).toMatchObject({ ok: true });
      const [growth] = await system().select().from(s.teams).where(eq(s.teams.name, "Growth"));
      expect(growth).toMatchObject({ organizationId: acme.org.id, unitId: null });
      expect(await audited("team.created", acme.admin)).toMatchObject({ targetType: "team", targetId: growth!.id, targetName: "Growth" });

      expect(await people.renameTeam(growth!.id, form({ name: "Growth & Ads" }))).toMatchObject({ ok: true });
      expect((await teamRow(growth!.id))!.name).toBe("Growth & Ads");
      expect(await audited("team.renamed", acme.admin)).toMatchObject({ targetId: growth!.id, changes: [{ field: "Name", before: "Growth", after: "Growth & Ads" }] });
    });

    it("refuses a member renaming a team", async () => {
      await signInAs(acme.member);
      await expectForbidden(await people.renameTeam(team.id, form({ name: "Mine" })), "manage_members");
      expect((await teamRow())!.name).toBe("Checkout");
    });

    it("lets a unit's admin create a team in their unit, and refuses one outside it", async () => {
      const [unit] = await system().insert(s.businessUnits).values({ organizationId: acme.org.id, name: "Payments" }).returning();
      await system().insert(s.businessUnitAdmins).values({ organizationId: acme.org.id, unitId: unit!.id, userId: acme.member.id });
      await signInAs(acme.member);
      expect(await people.createTeam(form({ name: "Cards", unitId: unit!.id }))).toMatchObject({ ok: true });
      expect(await audited("team.created", acme.member)).toMatchObject({ targetName: "Cards", data: { businessUnit: "Payments" } });
      await expectForbidden(await people.createTeam(form({ name: "Elsewhere" })), "manage_members");
      expect(await system().select().from(s.teams).where(eq(s.teams.name, "Elsewhere"))).toEqual([]);
    });

    it("adds a member, makes them lead and removes them for an admin, auditing each", async () => {
      await signInAs(acme.admin);
      expect(await people.addTeamMember(team.id, form({ userId: acme.member.id }))).toMatchObject({ ok: true });
      expect(await membersOf()).toEqual([{ userId: acme.member.id, lead: false }]);
      expect(await audited("team.member_added", acme.admin)).toMatchObject({ targetId: team.id, data: { personId: acme.member.id, lead: false } });

      expect(await people.setTeamLead(team.id, acme.member.id, true)).toMatchObject({ ok: true });
      expect(await membersOf()).toEqual([{ userId: acme.member.id, lead: true }]);
      expect(await audited("team.lead_changed", acme.admin)).toMatchObject({ targetId: team.id, data: { personId: acme.member.id, lead: true } });

      expect(await people.removeTeamMember(team.id, acme.member.id)).toMatchObject({ ok: true });
      expect(await membersOf()).toEqual([]);
      expect(await audited("team.member_removed", acme.admin)).toMatchObject({ targetId: team.id, data: { personId: acme.member.id } });
    });

    it("refuses a member adding themselves to a team", async () => {
      await signInAs(acme.member);
      await expectForbidden(await people.addTeamMember(team.id, form({ userId: acme.member.id })), "manage_members");
      expect(await membersOf()).toEqual([]);
    });

    it("sets the team's runs at once for an admin and audits it", async () => {
      await signInAs(acme.admin);
      expect(await people.setTeamRunLimit(team.id, form({ concurrentRuns: "3" }))).toMatchObject({ ok: true });
      expect((await teamRow())!.concurrentRuns).toBe(3);
      expect(await audited("team.run_limit_changed", acme.admin)).toMatchObject({ targetId: team.id, changes: [{ field: "Runs at once", before: "No limit", after: "3" }] });
    });

    it("refuses a member setting the team's runs at once", async () => {
      await signInAs(acme.member);
      await expectForbidden(await people.setTeamRunLimit(team.id, form({ concurrentRuns: "3" })), "manage_budgets");
      expect((await teamRow())!.concurrentRuns).toBeNull();
    });

    it("deletes a team for an admin and audits it", async () => {
      await signInAs(acme.admin);
      await expect(people.deleteTeam(team.id, form({}))).rejects.toThrow("NEXT_REDIRECT /admin/people/teams");
      expect(await teamRow()).toBeUndefined();
      expect(await audited("team.deleted", acme.admin)).toMatchObject({ targetType: "team", targetId: team.id, targetName: "Checkout" });
    });

    it("won't move a deleted team's workspace to a team that may not use its repository (#186)", async () => {
      const [payments] = await system().insert(s.businessUnits).values({ organizationId: acme.org.id, name: "Payments" }).returning();
      const [growth] = await system().insert(s.businessUnits).values({ organizationId: acme.org.id, name: "Growth" }).returning();
      await system().update(s.teams).set({ unitId: payments!.id }).where(eq(s.teams.id, team.id));
      const [other] = await system().insert(s.teams).values({ organizationId: acme.org.id, name: "Onboarding", unitId: growth!.id }).returning();
      await system().insert(s.repositoryOwners).values({ organizationId: acme.org.id, pattern: "acme/pay-*", unitId: payments!.id });
      const [ws] = await system().insert(s.workspaces).values({ organizationId: acme.org.id, name: "pay-api", repo: "acme/pay-api", teamId: team.id }).returning();
      await signInAs(acme.admin);
      expect(await people.deleteTeam(team.id, form({ [`ws:${ws!.id}`]: other!.id }))).toMatchObject({ ok: false, field: `ws:${ws!.id}`, error: expect.stringContaining("belongs to the Payments business unit") });
      expect(await teamRow()).toBeDefined();
      expect((await system().select().from(s.workspaces).where(eq(s.workspaces.id, ws!.id)))[0]!.teamId).toBe(team.id);
    });

    it("refuses a member deleting a team", async () => {
      await signInAs(acme.member);
      await expectForbidden(await people.deleteTeam(team.id, form({})), "manage_members");
      expect(await teamRow()).toBeDefined();
      await notAudited("team.deleted");
    });

    it("doesn't reach another organization's team", async () => {
      const [theirs] = await system().insert(s.teams).values({ organizationId: globex.org.id, name: "Theirs" }).returning();
      await signInAs(acme.admin);
      expect(await people.renameTeam(theirs!.id, form({ name: "Mine" }))).toMatchObject({ ok: false });
      expect((await teamRow(theirs!.id))!.name).toBe("Theirs");
    });
  });

  describe("custom roles", () => {
    it("refuses a member creating one", async () => {
      await signInAs(acme.member);
      await expectForbidden(await people.createRole(form({ name: "Reviewer", basedOn: "member", permissions: ["view_workspaces", "comment"] })), "manage_members");
      expect(await roleRows()).toEqual([]);
    });

    it("creates, updates and deletes one for an admin, auditing each", async () => {
      await signInAs(acme.admin);
      await expect(people.createRole(form({ name: "Reviewer", basedOn: "viewer", permissions: ["view_workspaces", "comment", "review_pull_requests"] }))).rejects.toThrow("NEXT_REDIRECT /admin/people/roles");
      const [role] = await roleRows();
      expect(role).toMatchObject({ name: "Reviewer", basedOn: "viewer" });
      expect(role!.permissions).toContain("review_pull_requests");
      expect(await audited("role.created", acme.admin)).toMatchObject({ targetType: "role", targetId: role!.id, targetName: "Reviewer", data: { basedOn: "viewer" } });

      await expect(people.updateRole(role!.id, form({ name: "Code reviewer", basedOn: "viewer", permissions: ["view_workspaces", "comment"] }))).rejects.toThrow("NEXT_REDIRECT /admin/people/roles");
      expect((await roleRows())[0]).toMatchObject({ name: "Code reviewer" });
      const updated = await audited("role.updated", acme.admin);
      expect(updated).toMatchObject({ targetId: role!.id, targetName: "Reviewer" });
      expect(updated.changes.map((c) => c.field)).toEqual(expect.arrayContaining(["Name", "Permissions removed"]));

      await expect(people.deleteRole(role!.id, form({}))).rejects.toThrow("NEXT_REDIRECT /admin/people/roles");
      expect(await roleRows()).toEqual([]);
      expect(await audited("role.deleted", acme.admin)).toMatchObject({ targetId: role!.id, targetName: "Code reviewer" });
    });

    it("moves the role's holders to a replacement when deleting it, and audits who moved", async () => {
      const [role] = await system().insert(s.roles).values({ organizationId: acme.org.id, name: "Reviewer", basedOn: "viewer", permissions: ["view_workspaces", "comment"] }).returning();
      await system().update(s.users).set({ role: role!.id }).where(eq(s.users.id, acme.viewer.id));
      await signInAs(acme.admin);
      expect(await people.deleteRole(role!.id, form({}))).toMatchObject({ ok: false, error: expect.stringContaining("Choose a role") });
      await expect(people.deleteRole(role!.id, form({ replacement: "member" }))).rejects.toThrow("NEXT_REDIRECT /admin/people/roles");
      expect((await user(acme.viewer.id)).role).toBe("member");
      expect(await audited("role.deleted", acme.admin)).toMatchObject({ targetId: role!.id, data: { moved: 1, movedTo: "Member", people: [acme.viewer.id] } });
    });

    it("refuses a member updating or deleting one", async () => {
      const [role] = await system().insert(s.roles).values({ organizationId: acme.org.id, name: "Reviewer", basedOn: "viewer", permissions: ["view_workspaces"] }).returning();
      await signInAs(acme.member);
      await expectForbidden(await people.updateRole(role!.id, form({ name: "Mine", basedOn: "viewer" })), "manage_members");
      await expectForbidden(await people.deleteRole(role!.id, form({})), "manage_members");
      expect((await roleRows())[0]).toMatchObject({ name: "Reviewer" });
    });
  });

  it("actAs (development only) records switching to someone else", async () => {
    await signInAs(acme.admin);
    expect(await people.actAs(acme.viewer.id)).toMatchObject({ ok: true });
    expect(await audited("sign_in.act_as", acme.admin)).toMatchObject({ targetType: "person", targetId: acme.viewer.id });
  });

  it("turns away someone signed in to another organization", async () => {
    await signInAs(globex.admin);
    await expect(people.createTeam(form({ name: "Growth" }))).rejects.toThrow(/NEXT_REDIRECT \/sign-in/);
    expect(await system().select().from(s.teams).where(eq(s.teams.name, "Growth"))).toEqual([]);
    harness.token = undefined;
  });
});
