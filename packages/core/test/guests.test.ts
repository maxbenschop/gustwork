import { describe, expect, it } from "vitest";
import {
  actingTeam,
  checkWorkspaceAccess,
  checkWorkspaceWork,
  codeownersScope,
  parsePathScope,
  parsePathScopes,
  pathInScopes,
  pathsOutside,
  resolveRole,
  sortGuests,
  suggestGuests,
  type Actor,
  type WorkspaceGuest,
} from "../src/index";

const actor = (role: string, teams: string[] = [], extra: Partial<Actor> = {}): Actor => ({ id: `u-${role}`, name: role, role: resolveRole(role), teams, leads: [], ...extra });
const guest = (teamId: string, teamName: string, level: WorkspaceGuest["level"], paths: string[] = []): WorkspaceGuest => ({ teamId, teamName, level, paths });

/** A platform monorepo owned by Platform, with Payments planning there and Fraud reading along. */
const mono = {
  teamId: "t-platform",
  teamName: "Platform",
  guests: [guest("t-pay", "Payments", "hand_off", ["services/payments/**"]), guest("t-fraud", "Fraud", "view")],
};

describe("seeing a workspace with guest teams", () => {
  it("lets every guest team's members in, at any level, and says why", () => {
    expect(checkWorkspaceAccess(actor("member", ["t-pay"]), mono)).toEqual({ allowed: true, reason: "You're in Payments, a guest team here" });
    expect(checkWorkspaceAccess(actor("viewer", ["t-fraud"]), mono).allowed).toBe(true);
  });

  it("keeps everyone else out, as before", () => {
    const d = checkWorkspaceAccess(actor("member", ["t-other"]), mono);
    expect(d.allowed).toBe(false);
    expect(d.reason).toMatch(/belongs to Platform/);
  });

  it("needs View workspaces, whatever the team", () => {
    const noView = { ...actor("member", ["t-pay"]), role: { ...resolveRole("member"), permissions: new Set<never>() } } as Actor;
    expect(checkWorkspaceAccess(noView, mono).allowed).toBe(false);
  });

  it("changes nothing for a workspace without guests", () => {
    for (const ws of [{ teamId: "t-platform" }, { teamId: "t-platform", guests: [] }]) {
      expect(checkWorkspaceAccess(actor("member", ["t-platform"]), ws).allowed).toBe(true);
      expect(checkWorkspaceAccess(actor("member", ["t-pay"]), ws).allowed).toBe(false);
      expect(checkWorkspaceWork(actor("member", ["t-platform"]), ws).allowed).toBe(true);
      expect(actingTeam(["t-platform"], ws)).toEqual({ teamId: "t-platform", guest: null });
      expect(actingTeam(["t-pay"], ws)).toEqual({ teamId: "t-platform", guest: null });
    }
  });
});

describe("starting work as a guest", () => {
  it("lets Plan and hand off guests start work; View guests read and comment only", () => {
    expect(checkWorkspaceWork(actor("member", ["t-pay"]), mono).allowed).toBe(true);
    const d = checkWorkspaceWork(actor("member", ["t-fraud"]), mono);
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe("Fraud is a guest here with View access, so you can read and comment but not start work. Ask an admin to give Fraud Plan and hand off.");
  });

  it("goes by the best level of the person's guest teams", () => {
    expect(checkWorkspaceWork(actor("member", ["t-fraud", "t-pay"]), mono).allowed).toBe(true);
  });

  it("never limits the owning team, admins or the owning unit's admins", () => {
    expect(checkWorkspaceWork(actor("member", ["t-platform", "t-fraud"]), mono).allowed).toBe(true);
    expect(checkWorkspaceWork(actor("admin", ["t-fraud"]), mono).allowed).toBe(true);
    expect(checkWorkspaceWork(actor("member", ["t-fraud"], { adminTeams: ["t-platform"] }), mono).allowed).toBe(true);
  });

  it("refuses people who can't see the workspace with the same reason as before", () => {
    expect(checkWorkspaceWork(actor("member", ["t-other"]), mono).reason).toMatch(/belongs to Platform/);
  });
});

describe("the team work is billed to", () => {
  it("is the owning team for its members, even when they are also in a guest team", () => {
    expect(actingTeam(["t-pay", "t-platform"], mono)).toEqual({ teamId: "t-platform", guest: null });
  });

  it("is the guest team for people who work here through one, with its paths", () => {
    expect(actingTeam(["t-pay"], mono)).toEqual({ teamId: "t-pay", guest: mono.guests[0] });
  });

  it("never is a View guest team", () => {
    expect(actingTeam(["t-fraud"], mono)).toEqual({ teamId: "t-platform", guest: null });
  });

  it("picks between two guest teams by lower-cased name in code point order, then id, as the database trigger does", () => {
    const ws = { teamId: null, guests: [guest("t-b", "beta", "hand_off"), guest("t-a2", "Alpha", "hand_off"), guest("t-a1", "alpha", "hand_off")] };
    expect(actingTeam(["t-b", "t-a2", "t-a1"], ws).teamId).toBe("t-a1");
    expect(sortGuests([guest("t-z", "Zeta", "view"), guest("t-e", "éclair", "view"), guest("t-a", "apple", "view")]).map((g) => g.teamName)).toEqual(["apple", "Zeta", "éclair"]);
  });

  it("is a guest team for its members in a workspace without an owning team", () => {
    expect(actingTeam(["t-pay"], { teamId: null, guests: mono.guests }).teamId).toBe("t-pay");
  });
});

describe("path scopes", () => {
  it("normalises what people type", () => {
    expect(parsePathScope("services/payments/")).toEqual({ scope: "services/payments/**" });
    expect(parsePathScope("/services/payments/**")).toEqual({ scope: "services/payments/**" });
    expect(parsePathScope("./libs/*.proto")).toEqual({ scope: "libs/*.proto" });
    expect(parsePathScope("  services\\payments  ")).toEqual({ scope: "services/payments" });
  });

  it("refuses paths that climb, empty parts and the whole repository", () => {
    for (const bad of ["", "../x", "services/../x", "a//b", "**", "/", "**/"]) expect(parsePathScope(bad)).toHaveProperty("error");
  });

  it("parses one per line or comma, without duplicates", () => {
    expect(parsePathScopes("services/payments/\nlibs/proto, services/payments/**\n\n")).toEqual({ scopes: ["services/payments/**", "libs/proto"] });
    expect(parsePathScopes("")).toEqual({ scopes: [] });
    expect(parsePathScopes(Array.from({ length: 51 }, (_, i) => `d${i}`).join("\n"))).toHaveProperty("error");
  });

  it("matches files under a directory, with or without **, and nothing next to it", () => {
    const scopes = ["services/payments/**", "libs/proto", "tools/*.sh"];
    expect(pathInScopes("services/payments/api/ledger.ts", scopes)).toBe(true);
    expect(pathInScopes("libs/proto/payments/v1.proto", scopes)).toBe(true);
    expect(pathInScopes("tools/build.sh", scopes)).toBe(true);
    expect(pathInScopes("tools/nested/build.sh", scopes)).toBe(false);
    expect(pathInScopes("services/payments-legacy/x.ts", scopes)).toBe(false);
    expect(pathInScopes("services/billing/invoice.ts", scopes)).toBe(false);
    expect(pathInScopes("README.md", scopes)).toBe(false);
    expect(pathsOutside(["services/payments/a.ts", "README.md"], scopes)).toEqual(["README.md"]);
  });

  it("allows everything without scopes", () => {
    expect(pathInScopes("anything/at/all", [])).toBe(true);
    expect(pathsOutside(["a", "b"], [])).toEqual([]);
  });
});

describe("suggestions from CODEOWNERS", () => {
  const teams = [
    { id: "t-platform", name: "Platform" },
    { id: "t-pay", name: "Payments" },
    { id: "t-web", name: "Web Team" },
    { id: "t-docs", name: "Docs" },
  ];
  const codeowners = [
    "# Everything else",
    "*                     @acme/platform",
    "/services/payments/   @acme/payments @ana",
    "/libs/proto/payments/ @acme/payments",
    "apps/web/             @acme/web-team",
    "*.md                  @acme/docs",
    "/vendor/              @acme/unknown-team someone@acme.com",
  ].join("\n");

  it("suggests the Gustwork teams CODEOWNERS names, with the paths they own, leaving out the owner and teams already added", () => {
    expect(suggestGuests(codeowners, teams, ["t-platform"])).toEqual([
      { teamId: "t-docs", teamName: "Docs", owner: "@acme/docs", paths: ["**/*.md"] },
      { teamId: "t-pay", teamName: "Payments", owner: "@acme/payments", paths: ["services/payments/**", "libs/proto/payments/**"] },
      { teamId: "t-web", teamName: "Web Team", owner: "@acme/web-team", paths: ["apps/web/**"] },
    ]);
    expect(suggestGuests(codeowners, teams, ["t-platform", "t-pay"]).map((s) => s.teamId)).toEqual(["t-docs", "t-web"]);
  });

  it("suggests nothing from an empty or unmatched file", () => {
    expect(suggestGuests("", teams, [])).toEqual([]);
    expect(suggestGuests("/x/ @other/nobody", teams, [])).toEqual([]);
  });

  it("turns CODEOWNERS patterns into scopes that match the same files", () => {
    expect(codeownersScope("*")).toBeNull();
    expect(codeownersScope("/services/payments/")).toBe("services/payments/**");
    expect(codeownersScope("docs/")).toBe("**/docs/**");
    expect(codeownersScope("*.md")).toBe("**/*.md");
    expect(pathInScopes("deep/in/README.md", [codeownersScope("*.md")!])).toBe(true);
  });
});
