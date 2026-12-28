import { describe, expect, it } from "vitest";
import { accessFromForm, accessLabel, accessSummary, accessTeams, canUse, checkUse, fallbackGapSentence, fallbackGaps, usable, type TeamAccess } from "../src/index";

// Scenario 1 of the UX research: only Platform may use the "deploy" environment.
const platform: TeamAccess = { id: "platform", name: "Platform", access: {} };
const payments: TeamAccess = { id: "payments", name: "Payments", access: { environments: ["ruby"], models: ["anthropic"] } };
const design: TeamAccess = { id: "design", name: "Design", access: { environments: [] } };
const teams = [design, payments, platform];
/** Something the organization owns. */
const r = (id: string) => ({ id, unitId: null });

describe("team access", () => {
  it("lets everyone use everything when there are no teams", () => {
    expect(canUse([], [], "models", r("anything"))).toBe(true);
  });

  it("allows what any of your teams allows", () => {
    expect(canUse(teams, ["payments"], "environments", r("deploy"))).toBe(false);
    expect(canUse(teams, ["payments"], "environments", r("ruby"))).toBe(true);
    expect(canUse(teams, ["payments", "platform"], "environments", r("deploy"))).toBe(true);
    expect(canUse(teams, ["design"], "environments", r("ruby"))).toBe(false);
    // A kind a team doesn't limit is open.
    expect(canUse(teams, ["design"], "models", r("openai"))).toBe(true);
  });

  it("gives people outside a team only what every team allows", () => {
    expect(canUse(teams, [], "environments", r("ruby"))).toBe(false);
    expect(canUse(teams, [], "tools", r("prod-db"))).toBe(true);
    expect(canUse(teams, [], "models", r("anthropic"))).toBe(true);
    expect(canUse(teams, [], "models", r("openai"))).toBe(false);
  });

  it("doesn't take from people outside a team what the organization keeps from one unit", () => {
    const withUnit = [...teams, { id: "fraud", name: "Fraud", access: {}, unitId: "risk", unitAccess: { models: ["anthropic"], tools: [] } }];
    // Risk's teams get only what is shared with Risk...
    expect(canUse(withUnit, ["fraud"], "tools", r("prod-db"))).toBe(false);
    // ...people outside every team keep what every team's own list allows, as before the unit was limited.
    expect(canUse(withUnit, [], "tools", r("prod-db"))).toBe(true);
    expect(canUse(withUnit, [], "models", r("anthropic"))).toBe(true);
    expect(canUse(withUnit, [], "models", r("openai"))).toBe(false);
    // Never what a unit owns.
    expect(canUse(withUnit, [], "tools", { id: "risk-tools", unitId: "risk" })).toBe(false);
  });

  it("lets a workspace's team decide, whoever starts the run", () => {
    expect(accessTeams({ teamId: "payments" }, ["platform"])).toEqual(["payments"]);
    expect(canUse(teams, accessTeams({ teamId: "payments" }, ["platform"]), "environments", r("deploy"))).toBe(false);
    // A workspace without a team (admins only) falls back to the person's teams.
    expect(accessTeams({ teamId: null }, ["platform"])).toEqual(["platform"]);
    expect(accessTeams(null, [])).toEqual([]);
  });

  it("filters pickers", () => {
    const envs = [r("deploy"), r("ruby"), r("node")];
    expect(usable(envs, teams, ["payments"], "environments").map((e) => e.id)).toEqual(["ruby"]);
    expect(usable(envs, teams, ["platform"], "environments").map((e) => e.id)).toEqual(["deploy", "ruby", "node"]);
  });

  it("summarises access for the Access column", () => {
    expect(accessLabel(accessSummary(teams, "tools", r("prod-db")))).toBe("Everyone");
    expect(accessLabel(accessSummary(teams, "environments", r("deploy")))).toBe("Platform");
    expect(accessLabel(accessSummary(teams, "environments", r("ruby")))).toBe("2 teams");
    expect(accessLabel(accessSummary([design], "environments", r("ruby")))).toBe("No teams");
  });

  it("explains a refusal in a sentence", () => {
    expect(checkUse(teams, ["payments"], "environments", { id: "deploy", unitId: null, name: "deploy" })).toEqual({ allowed: false, reason: "Payments can't use the deploy environment." });
    expect(checkUse(teams, [], "models", { id: "openai", unitId: null, name: "OpenAI" }).reason).toBe("People outside a team can't use the OpenAI model provider.");
    expect(checkUse(teams, ["platform"], "environments", { id: "deploy", unitId: null, name: "deploy" }).allowed).toBe(true);
  });

  it("reads the Team > Access form", () => {
    const fd = new FormData();
    fd.append("modelsMode", "all");
    fd.append("models", "a"); // ignored: "Everything" wins
    fd.append("environmentsMode", "selected");
    fd.append("environments", "ruby");
    fd.append("environments", "ruby");
    fd.append("toolsMode", "selected");
    expect(accessFromForm((k) => fd.get(k) as string | null, (k) => fd.getAll(k).map(String))).toEqual({ models: null, environments: ["ruby"], tools: [] });
  });
});

describe("fallbackGaps", () => {
  const a = { id: "a", unitId: null, name: "Self-hosted" };
  const b = { id: "b", unitId: null, name: "Cloud" };
  it("names the teams that may use the primary provider but not its fallback", () => {
    const teams: TeamAccess[] = [
      { id: "t1", name: "Checkout", access: { models: ["a"] } },
      { id: "t2", name: "Search", access: { models: null } },
      { id: "t3", name: "Data", access: { models: ["b"] } },
      { id: "t4", name: "Retail team", access: { models: null }, unitId: "u1", unitAccess: { models: ["a"] } },
    ];
    expect(fallbackGaps(teams, a, [b])).toEqual([{ fallback: b, teams: ["Checkout", "Retail team"] }]);
  });
  it("is empty when every team that may use the primary may use the fallback too", () => {
    expect(fallbackGaps([{ id: "t2", name: "Search", access: {} }], a, [b])).toEqual([]);
  });
  it("names people outside a team when they may use the primary provider but not its fallback", () => {
    const teams: TeamAccess[] = [
      { id: "t1", name: "Checkout", access: { models: ["a"] } },
      { id: "t2", name: "Search", access: { models: null } },
    ];
    expect(fallbackGaps(teams, a, [b])).toEqual([{ fallback: b, teams: ["Checkout", "People outside a team"] }]);
    // Retail's unit isn't given A, so Retail can't use it; its own list still limits people outside a team.
    const retail: TeamAccess = { id: "t3", name: "Retail", access: { models: ["a"] }, unitId: "u1", unitAccess: { models: [] } };
    expect(fallbackGaps([retail], a, [b])).toEqual([{ fallback: b, teams: ["People outside a team"] }]);
    // With no teams at all, everyone may use everything.
    expect(fallbackGaps([], a, [b])).toEqual([]);
  });
  it("says who skips a fallback in one sentence", () => {
    expect(fallbackGapSentence({ fallback: b, teams: ["Checkout"] })).toBe("Checkout can't use Cloud, so its runs skip that fallback.");
    expect(fallbackGapSentence({ fallback: b, teams: ["People outside a team"] })).toBe("People outside a team can't use Cloud, so their runs skip that fallback.");
    expect(fallbackGapSentence({ fallback: b, teams: ["Checkout", "Data", "People outside a team"] })).toBe(
      "Checkout, Data and people outside a team can't use Cloud, so their runs skip that fallback.",
    );
  });
});
