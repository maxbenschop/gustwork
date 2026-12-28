import { describe, expect, it } from "vitest";
import {
  assessRisk,
  compareReviews,
  describeRoute,
  inboxStatus,
  ownersOf,
  parseCodeowners,
  patternRegex,
  priorityReasons,
  routeReview,
  ruleFor,
  sizeOf,
  stackInfo,
  type Rankable,
  type RoutingPerson,
  type RoutingTeam,
} from "../src/index";

describe("CODEOWNERS patterns", () => {
  const cases: [string, string, boolean][] = [
    ["*", "a/b/c.ts", true],
    ["*.js", "src/app.js", true],
    ["*.js", "src/app.ts", false],
    ["/docs/", "docs/a/b.md", true],
    ["/docs/", "src/docs/a.md", false],
    ["docs/", "src/docs/a.md", true], // only a trailing slash: a docs directory anywhere
    ["apps/", "apps/web/x.ts", true],
    ["docs/*", "docs/a.md", true],
    ["docs/*", "docs/a/b.md", false],
    ["payments/ledger", "payments/ledger/entry.rb", true],
    ["/payments/ledger/", "x/payments/ledger/entry.rb", false],
    ["**/logs", "deep/down/logs/x.log", true],
    ["/build/**", "build/a/b", true],
    ["a/**/b", "a/x/y/b", true],
    ["a/**/b", "a/b", true],
  ];
  for (const [pattern, path, want] of cases) {
    it(`${pattern} ${want ? "matches" : "doesn't match"} ${path}`, () => expect(patternRegex(pattern).test(path)).toBe(want));
  }

  it("lets the last matching rule win, including a rule with no owners", () => {
    const rules = parseCodeowners(`# comment
* @acme/platform
/payments/ @acme/payments   # inline comment
/payments/generated/
`);
    expect(ruleFor(rules, "README.md")?.owners).toEqual(["@acme/platform"]);
    expect(ruleFor(rules, "payments/ledger.rb")?.owners).toEqual(["@acme/payments"]);
    expect(ruleFor(rules, "payments/generated/x.rb")?.owners).toEqual([]);
  });

  it("ranks owners by how many changed files they own and keeps their main pattern", () => {
    const rules = parseCodeowners("* @acme/platform\n/payments/ledger/ @acme/payments ana@acme.com\n");
    expect(ownersOf(rules, ["payments/ledger/a.rb", "payments/ledger/b.rb", "README.md"])).toEqual([
      { owner: "@acme/payments", files: 2, pattern: "/payments/ledger/" },
      { owner: "ana@acme.com", files: 2, pattern: "/payments/ledger/" },
      { owner: "@acme/platform", files: 1, pattern: "*" },
    ]);
  });
});

describe("routeReview", () => {
  const person = (id: string, openReviews = 0, extra: Partial<RoutingPerson> = {}): RoutingPerson => ({ id, name: id, email: `${id}@acme.com`, openReviews, ...extra });
  const teams: RoutingTeam[] = [
    { id: "t1", name: "Payments", members: ["ana", "ben", "cy"] },
    { id: "t2", name: "Platform", members: ["dee", "eve"] },
  ];
  const owners = [{ owner: "@acme/payments", files: 3, pattern: "/payments/" }];

  it("assigns the least-loaded member of the owning team", () => {
    const people = [person("ana", 3), person("ben", 1), person("cy", 2)];
    expect(routeReview({ owners, people, teams, authorId: null })).toEqual({ reviewerId: "ben", reason: { kind: "team", team: "Payments", pattern: "/payments/" } });
  });

  it("never assigns the engineer who handed off, nor anyone away or at the cap", () => {
    const people = [person("ana", 0), person("ben", 0, { away: true }), person("cy", 5)];
    expect(routeReview({ owners, people, teams, authorId: "ana" }).reviewerId).toBeNull();
  });

  it("matches people by GitHub login or email", () => {
    const people = [person("ana", 4, { githubLogin: "AnaR" }), person("ben", 0)];
    expect(routeReview({ owners: [{ owner: "@anar", files: 1, pattern: "*.rb" }], people, teams, authorId: null })).toEqual({ reviewerId: "ana", reason: { kind: "owner", pattern: "*.rb" } });
    expect(routeReview({ owners: [{ owner: "ben@acme.com", files: 1, pattern: "*.rb" }], people, teams, authorId: null }).reviewerId).toBe("ben");
  });

  it("falls back to the rotation of the author's team without a code owner", () => {
    const people = [person("dee", 2), person("eve", 1), person("ana")];
    expect(routeReview({ owners: [], people, teams, authorId: "dee" })).toEqual({ reviewerId: "eve", reason: { kind: "rotation", team: "Platform" } });
  });

  it("leaves it unassigned when nobody fits", () => {
    expect(routeReview({ owners: [], people: [person("x")], teams, authorId: "x" })).toEqual({ reviewerId: null, reason: { kind: "none" } });
  });

  it("explains the route from the reader's side", () => {
    expect(describeRoute({ kind: "owner", pattern: "api/billing/" }, true)).toBe("You own api/billing/");
    expect(describeRoute({ kind: "team", team: "Payments", pattern: "api/billing/" }, true)).toBe("Payments owns api/billing/");
    expect(describeRoute({ kind: "rotation", team: "Payments" }, false)).toBe("Payments rotation");
  });
});

describe("size, risk and findings", () => {
  it("sizes by changed lines", () => {
    expect(sizeOf(30, 20)).toBe("S");
    expect(sizeOf(212, 40)).toBe("M");
    expect(sizeOf(400, 0)).toBe("L");
  });

  it("is high for a migration and lists every reason", () => {
    const r = assessRisk({ files: ["db/migrate/20261201_add.rb", "app/payments/payout.rb"], additions: 40, deletions: 2 });
    expect(r.level).toBe("high");
    expect(r.reasons).toEqual(["Touches a migration", "Tests not changed", "Touches sensitive code (app/payments/payout.rb)"]);
  });

  it("is low when tests change and nothing sensitive is touched", () => {
    expect(assessRisk({ files: ["src/format.ts", "src/format.test.ts"], additions: 10, deletions: 1 })).toEqual({
      level: "low",
      reasons: ["No risk signals: tests changed, no migrations or sensitive paths"],
    });
  });

  it("is medium for missing tests or AI findings, high for blocking ones", () => {
    expect(assessRisk({ files: ["src/a.ts"], additions: 1, deletions: 0 }).level).toBe("medium");
    expect(assessRisk({ files: ["src/a.ts", "src/a.test.ts"], additions: 1, deletions: 0, aiFindings: 2 }).reasons).toEqual(["AI review found 2 issues"]);
    expect(assessRisk({ files: ["src/a.ts", "src/a.test.ts"], additions: 1, deletions: 0, aiFindings: 2, aiBlocking: 1 }).level).toBe("high");
    expect(assessRisk({ files: ["a.ts", "a.test.ts"], additions: 900, deletions: 200 }).reasons).toContain("Over 1,000 lines changed");
  });

  it("counts an AI review that isn't complete as a reason to look, not as one that found nothing (gustwork#400)", () => {
    const pr = { files: ["src/a.ts", "src/a.test.ts"], additions: 1, deletions: 0 };
    expect(assessRisk({ ...pr, aiFindings: null, aiBlocking: 0, aiReview: "**Review incomplete.**" })).toEqual({ level: "medium", reasons: ["AI review is incomplete"] });
    expect(assessRisk({ ...pr, aiFindings: null, aiBlocking: 1, aiReview: "**Review incomplete.**" }).reasons).toEqual(["AI review found a blocking issue"]);
    // Not posted yet, and complete without findings.
    expect(assessRisk({ ...pr, aiFindings: null, aiBlocking: null, aiReview: null }).level).toBe("low");
    expect(assessRisk({ ...pr, aiFindings: 0, aiBlocking: 0, aiReview: "No findings from security." }).level).toBe("low");
  });
});

describe("the queue", () => {
  it("knows whose move it is", () => {
    expect(inboxStatus({ state: "open" })).toBe("needs_review");
    expect(inboxStatus({ state: "changes_requested" })).toBe("waiting_on_author");
    expect(inboxStatus({ state: "approved", headSha: "a", approvedSha: "a" })).toBe("approved");
    expect(inboxStatus({ state: "approved", headSha: "b", approvedSha: "a" })).toBe("re_review");
    expect(inboxStatus({ state: "merged" })).toBe("done");
  });

  it("makes only the lowest open PR of a stack next, and counts what it blocks", () => {
    const pr = (id: string, pos: number, status: "needs_review" | "approved" | "done", total = 4) => ({ id, runId: "r", stackPosition: pos, stackTotal: total, status, runActive: true });
    const info = stackInfo([pr("a", 1, "done"), pr("b", 2, "needs_review"), pr("c", 3, "needs_review")]);
    expect(info.get("a")).toEqual({ next: false, blocking: 0 });
    // c is open above b; PR 4 isn't opened yet but also waits on b.
    expect(info.get("b")).toEqual({ next: true, blocking: 2 });
    expect(info.get("c")).toEqual({ next: false, blocking: 1 });
    expect(stackInfo([{ id: "x", runId: "s", stackPosition: 1, stackTotal: 1, status: "needs_review", runActive: true }]).get("x")).toEqual({ next: true, blocking: 0 });
  });

  it("stops counting unopened PRs once the run can no longer open them", () => {
    // Item 3 needed no changes (skipped, so no PR), or the run failed or was stopped after PR 2.
    const pr = (id: string, pos: number, status: "needs_review" | "approved", runActive: boolean) => ({ id, runId: "r", stackPosition: pos, stackTotal: 3, status, runActive });
    const finished = stackInfo([pr("a", 1, "approved", false), pr("b", 2, "needs_review", false)]);
    expect(finished.get("b")).toEqual({ next: true, blocking: 0 });
    expect(finished.get("a")).toEqual({ next: false, blocking: 1 });
    // While the run is still going, PR 3 may yet open on top of b.
    expect(stackInfo([pr("a", 1, "approved", true), pr("b", 2, "needs_review", true)]).get("b")).toEqual({ next: true, blocking: 1 });
  });

  it("ranks blockers, then past SLA, then high risk, then small PRs", () => {
    const h = 3_600_000;
    const items: (Rankable & { id: string })[] = [
      { id: "small", blocking: 0, waitingMs: h, risk: "low", size: "S" },
      { id: "large", blocking: 0, waitingMs: 2 * h, risk: "medium", size: "L" },
      { id: "risky", blocking: 0, waitingMs: h, risk: "high", size: "L" },
      { id: "late", blocking: 0, waitingMs: 5 * h, risk: "low", size: "L" },
      { id: "stack", blocking: 2, waitingMs: 0, risk: "low", size: "M" },
    ];
    expect([...items].sort(compareReviews).map((i) => i.id)).toEqual(["stack", "late", "risky", "small", "large"]);
    expect(priorityReasons(items[4]!)).toEqual(["Blocks 2 pull requests stacked on it"]);
    expect(priorityReasons(items[3]!)).toEqual(["Over SLA: waiting 5h, the target is 4h"]);
    expect(priorityReasons(items[1]!)).toEqual(["Waiting 2h"]);
  });
});
