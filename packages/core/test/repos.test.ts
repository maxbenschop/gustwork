import { describe, expect, it } from "vitest";
import { canUse, checkRepo, normalizeRepo, parseRepoPattern, repoMatches, repoOwner, repoResource, repoSharingFromForm, usableRepos, type RepoRule, type TeamAccess } from "../src/index";

/* gustwork#186: repositories owned by a business unit. */

const rules: RepoRule[] = [
  { pattern: "acme/payments-*", unitId: "payments" },
  { pattern: "acme/*", unitId: "platform" },
  { pattern: "acme/payments-shared", unitId: "risk" },
  { pattern: "acme/risk/*", unitId: "risk" },
];

const checkout: TeamAccess = { id: "checkout", name: "Checkout", access: {}, unitId: "payments", unitAccess: {} };
const fraud: TeamAccess = { id: "fraud", name: "Fraud", access: {}, unitId: "risk", unitAccess: { repos: ["other/lib", "shared/*"] } };
const web: TeamAccess = { id: "web", name: "Web", access: {} };
const teams = [checkout, fraud, web];
const unitName = (id: string) => ({ payments: "Payments", risk: "Risk", platform: "Platform" })[id] ?? id;

describe("repository names and patterns", () => {
  it("normalizes names the way code hosts compare them", () => {
    expect(normalizeRepo(" https://github.com/Acme/API.git ")).toBe("acme/api");
    expect(normalizeRepo("Acme/Group/Sub/")).toBe("acme/group/sub");
  });

  it("refuses what is not a repository or pattern, with a sentence", () => {
    expect(parseRepoPattern("Acme/Payments-*")).toBe("acme/payments-*");
    for (const bad of ["", "acme", "acme//x", "a\nb/c"]) expect(() => parseRepoPattern(bad)).toThrow(/Enter a repository like acme\/payments-api/);
  });

  it("matches * across any characters, slashes included", () => {
    expect(repoMatches("acme/payments-*", "acme/payments-api")).toBe(true);
    expect(repoMatches("acme/payments-*", "Acme/Payments-API")).toBe(true);
    expect(repoMatches("acme/payments-*", "acme/risk-engine")).toBe(false);
    expect(repoMatches("acme/risk/*", "acme/risk/team/engine")).toBe(true);
    expect(repoMatches("acme/a.b", "acme/aXb")).toBe(false);
  });
});

describe("who owns a repository", () => {
  it("is the organization's when no rule matches, and always without rules", () => {
    expect(repoOwner("other/lib", rules)).toBeNull();
    expect(repoOwner("acme/payments-api", [])).toBeNull();
  });

  it("prefers a full name over any pattern, and the pattern with more fixed text", () => {
    expect(repoOwner("acme/payments-shared", rules)).toBe("risk");
    expect(repoOwner("acme/payments-api", rules)).toBe("payments");
    expect(repoOwner("acme/dashboard", rules)).toBe("platform");
  });

  it("picks the same owner whatever order the rules come in", () => {
    const tie: RepoRule[] = [
      { pattern: "acme/*-api", unitId: "b" },
      { pattern: "acme/pay*", unitId: "a" },
    ];
    expect(repoOwner("acme/pay-api", tie)).toBe(repoOwner("acme/pay-api", [...tie].reverse()));
  });
});

describe("who may use a repository", () => {
  it("keeps a unit's repositories for its own teams", () => {
    expect(canUse(teams, ["checkout"], "repos", repoResource("acme/payments-api", rules))).toBe(true);
    expect(canUse(teams, ["fraud"], "repos", repoResource("acme/payments-api", rules))).toBe(false);
    expect(canUse(teams, ["web"], "repos", repoResource("acme/payments-api", rules))).toBe(false);
    expect(canUse(teams, [], "repos", repoResource("acme/payments-api", rules))).toBe(false);
  });

  it("gives a unit's teams the organization's repositories its Sharing lists, by name or pattern", () => {
    // Payments' Sharing is "everything": every organization repository.
    expect(canUse(teams, ["checkout"], "repos", repoResource("other/lib", rules))).toBe(true);
    expect(canUse(teams, ["fraud"], "repos", repoResource("other/lib", rules))).toBe(true);
    expect(canUse(teams, ["fraud"], "repos", repoResource("shared/ui", rules))).toBe(true);
    expect(canUse(teams, ["fraud"], "repos", repoResource("other/app", rules))).toBe(false);
    // Teams outside every unit, and people outside every team, keep every organization repository.
    expect(canUse(teams, ["web"], "repos", repoResource("other/app", rules))).toBe(true);
    expect(canUse(teams, [], "repos", repoResource("other/app", rules))).toBe(true);
  });

  it("explains a refusal in a sentence", () => {
    expect(checkRepo(teams, ["fraud"], "Acme/Payments-API", rules, unitName)).toEqual({ allowed: false, reason: "Fraud can't use acme/payments-api: it belongs to the Payments business unit." });
    expect(checkRepo(teams, ["fraud"], "other/app", rules, unitName)).toEqual({ allowed: false, reason: "Fraud can't use other/app: the organization doesn't share it with the Risk business unit." });
    expect(checkRepo(teams, [], "acme/risk/engine", rules, unitName).reason).toBe("A workspace without a team can't use acme/risk/engine: it belongs to the Risk business unit.");
    expect(checkRepo(teams, ["checkout"], "acme/payments-api", rules, unitName).allowed).toBe(true);
  });

  it("filters code search only when something limits repositories", () => {
    const indexed = ["acme/payments-api", "acme/risk/engine", "other/lib", "other/app"];
    expect(usableRepos(indexed, [web], ["web"], [])).toBeNull();
    expect(usableRepos(indexed, teams, ["fraud"], rules)).toEqual(["acme/risk/engine", "other/lib"]);
    expect(usableRepos(indexed, teams, ["checkout"], rules)).toEqual(["acme/payments-api", "other/lib", "other/app"]);
    // A list, even of everything, once rules exist: a repository indexed later is not searched unchecked.
    expect(usableRepos(["other/lib"], teams, ["web"], rules)).toEqual(["other/lib"]);
  });

  it("parses the Sharing form", () => {
    expect(repoSharingFromForm("all", "acme/x")).toBeNull();
    expect(repoSharingFromForm("selected", "Acme/X\n\n acme/y-* \nacme/x")).toEqual(["acme/x", "acme/y-*"]);
    expect(repoSharingFromForm("selected", "")).toEqual([]);
    expect(() => repoSharingFromForm("selected", "nope")).toThrow();
  });
});
