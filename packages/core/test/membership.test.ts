import { describe, expect, it } from "vitest";
import {
  checkCanInvite,
  checkDecideJoinRequest,
  checkInvite,
  checkTransferOwnership,
  checkWorkspaceAccess,
  emailError,
  normalizeDomains,
  onlyTeamId,
  parseEmails,
  resolveRole,
  type Actor,
} from "../src/index";

const actor = (role: string, extra: Partial<Actor> = {}): Actor => ({ id: `u-${role}`, name: role, role: resolveRole(role), teams: [], leads: [], ...extra });

describe("workspaces belong to teams", () => {
  const payments = { teamId: "t-pay", teamName: "Payments" };
  it("team members see their team's workspaces", () => expect(checkWorkspaceAccess(actor("member", { teams: ["t-pay"] }), payments).allowed).toBe(true));
  it("viewers in the team see them too", () => expect(checkWorkspaceAccess(actor("viewer", { teams: ["t-pay"] }), payments).allowed).toBe(true));
  it("others don't, and are told whom to ask", () => {
    const d = checkWorkspaceAccess(actor("member", { teams: ["t-other"] }), payments);
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe("This workspace belongs to Payments. Ask one of its leads or an admin to add you.");
  });
  it("admins and owners see every workspace", () => {
    expect(checkWorkspaceAccess(actor("admin"), payments).allowed).toBe(true);
    expect(checkWorkspaceAccess(actor("owner"), payments).allowed).toBe(true);
  });
  it("a workspace without a team is for admins only", () => {
    expect(checkWorkspaceAccess(actor("admin"), { teamId: null }).allowed).toBe(true);
    expect(checkWorkspaceAccess(actor("member", { teams: ["t-pay"] }), { teamId: null }).allowed).toBe(false);
  });
  it("still needs View workspaces", () => {
    const noView = { ...actor("viewer", { teams: ["t-pay"] }), role: { ...resolveRole("viewer"), permissions: new Set<never>() } };
    expect(checkWorkspaceAccess(noView, payments).allowed).toBe(false);
  });
});

describe("inviting people", () => {
  it("starts people in the organization's only team, unless an identity provider fills it", () => {
    const none = new Set<string>();
    expect(onlyTeamId([{ id: "t1" }], none)).toBe("t1");
    expect(onlyTeamId([{ id: "t1" }], new Set(["t1"]))).toBeNull();
    expect(onlyTeamId([{ id: "t1" }, { id: "t2" }], none)).toBeNull();
    expect(onlyTeamId([], none)).toBeNull();
  });
  const member = resolveRole("member");
  it("admins invite anyone with a role they could assign", () => {
    expect(checkInvite(actor("admin"), member, []).allowed).toBe(true);
    expect(checkInvite(actor("admin"), resolveRole("owner"), []).allowed).toBe(false);
    expect(checkInvite(actor("owner"), resolveRole("owner"), []).allowed).toBe(true);
  });
  it("leads invite into their own team only", () => {
    const lead = actor("member", { teams: ["t1"], leads: ["t1"] });
    expect(checkInvite(lead, member, ["t1"]).allowed).toBe(true);
    expect(checkInvite(lead, resolveRole("viewer"), ["t1"]).allowed).toBe(true);
    expect(checkInvite(lead, member, []).reason).toBe("Leads can invite people into their own team only.");
    expect(checkInvite(lead, member, ["t1", "t2"]).allowed).toBe(false);
    expect(checkInvite(lead, resolveRole("admin"), ["t1"]).reason).toBe("Leads can invite people as Member or Viewer.");
  });
  it("a lead can't hand out permissions they don't hold", () => {
    const viewerLead = actor("viewer", { teams: ["t1"], leads: ["t1"] });
    expect(checkInvite(viewerLead, member, ["t1"]).allowed).toBe(false);
    expect(checkInvite(viewerLead, resolveRole("viewer"), ["t1"]).allowed).toBe(true);
  });
  it("members who lead nothing can't invite", () => {
    expect(checkInvite(actor("member", { teams: ["t1"] }), member, ["t1"]).reason).toBe("Admins can invite and remove people.");
    expect(checkCanInvite(actor("member")).allowed).toBe(false);
    expect(checkCanInvite(actor("member", { leads: ["t1"], teams: ["t1"] })).allowed).toBe(true);
  });
});

describe("join requests", () => {
  it("admins decide any request", () => expect(checkDecideJoinRequest(actor("admin"), { teamId: null }).allowed).toBe(true));
  it("leads decide requests for their team", () => {
    const lead = actor("member", { teams: ["t1"], leads: ["t1"] });
    expect(checkDecideJoinRequest(lead, { teamId: "t1" }).allowed).toBe(true);
    expect(checkDecideJoinRequest(lead, { teamId: "t2" }).allowed).toBe(false);
    expect(checkDecideJoinRequest(lead, { teamId: null }).allowed).toBe(false);
  });
});

describe("transferring ownership", () => {
  it("goes from the owner to an active admin", () => {
    expect(checkTransferOwnership(actor("owner"), { id: "a", role: "admin", status: "active" }).allowed).toBe(true);
    expect(checkTransferOwnership(actor("owner"), { id: "a", role: "member" }).allowed).toBe(false);
    expect(checkTransferOwnership(actor("owner"), { id: "a", role: "admin", status: "removed" }).allowed).toBe(false);
    expect(checkTransferOwnership(actor("owner"), { id: "u-owner", role: "admin" }).allowed).toBe(false);
  });
  it("only the owner can", () => expect(checkTransferOwnership(actor("admin"), { id: "a", role: "admin" }).reason).toBe("Only the owner can transfer ownership."));
});

describe("email addresses", () => {
  it("splits on commas, new lines and spaces, and dedupes", () => {
    expect(parseEmails("ana@acme.com, Ben@Acme.com\nana@acme.com  chris@acme.io").map((e) => e.email)).toEqual(["ana@acme.com", "ben@acme.com", "chris@acme.io"]);
  });
  it("accepts names with addresses", () => {
    expect(parseEmails('"Ana Ruiz" <ana@acme.com>, Ben Okafor <ben@acme.com>')).toEqual([
      { email: "ana@acme.com", error: null },
      { email: "ben@acme.com", error: null },
    ]);
  });
  it("says what's wrong", () => {
    expect(emailError("bob@acme")).toBe("bob@acme has no domain.");
    expect(emailError("bob")).toBe("bob is missing an @.");
    expect(emailError("@acme.com")).toBe("@acme.com has no name before the @.");
    expect(emailError("a@b@c.com")).toBe("a@b@c.com has more than one @.");
    expect(emailError("ana@acme.com")).toBeNull();
  });
  it("normalizes domains", () => expect(normalizeDomains("Acme.com, @acme.io acme, acme.com")).toEqual(["acme.com", "acme.io"]));
});
