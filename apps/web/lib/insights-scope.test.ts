import { resolveRole, type Actor } from "@gustwork/core";
import { describe, expect, it } from "vitest";
import { insightsScope } from "./insights-scope";

const actor = (role: string, teams: string[] = []): Actor => ({ id: "u1", name: "Sam", role: resolveRole(role), teams, leads: [] });
const input = {
  teams: [
    { id: "t1", name: "Payments" },
    { id: "t2", name: "Search" },
  ],
  workspaces: [
    { id: "w1", name: "API", teamId: "t1" },
    { id: "w2", name: "Index", teamId: "t2" },
    { id: "w3", name: "Ops", teamId: null },
  ],
};

describe("insightsScope", () => {
  it("lets admins see every team, and workspaces without one", () => {
    const s = insightsScope(actor("admin"), input);
    expect(s).toMatchObject({ everyone: true, workspaceIds: null });
    expect(s.teams).toHaveLength(2);
    expect(insightsScope(actor("admin"), { ...input, team: "none" }).workspaceIds).toEqual(["w3"]);
    expect(insightsScope(actor("admin"), { ...input, team: "t2" }).workspaceIds).toEqual(["w2"]);
  });

  it("keeps members to their own teams' workspaces, whatever the filters ask", () => {
    const me = actor("member", ["t1"]);
    expect(insightsScope(me, input)).toMatchObject({ everyone: false, workspaceIds: ["w1"], teams: [{ id: "t1", name: "Payments" }] });
    // Another team, a workspace of another team, or "no team": all fall back to their own.
    expect(insightsScope(me, { ...input, team: "t2" })).toMatchObject({ team: null, workspaceIds: ["w1"] });
    expect(insightsScope(me, { ...input, workspace: "w2" })).toMatchObject({ workspace: null, workspaceIds: ["w1"] });
    expect(insightsScope(me, { ...input, team: "none" })).toMatchObject({ team: null, workspaceIds: ["w1"] });
  });

  it("shows nothing to a member without a team", () => {
    expect(insightsScope(actor("member"), input)).toMatchObject({ workspaceIds: [], teams: [], workspaces: [] });
  });

  it("drops a workspace that isn't in the chosen team", () => {
    expect(insightsScope(actor("admin"), { ...input, team: "t1", workspace: "w2" })).toMatchObject({ team: "t1", workspace: null, workspaceIds: ["w1"] });
  });
});
