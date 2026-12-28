/**
 * gustwork#419: one team can't reach another team's work (docs/permissions.md).
 *
 * One organization with two teams, Acme and Globex, each in a business unit of its own. Somebody from
 * Acme calls everything the web app has with Globex's ids (sweep-calls.ts), and whatever it answers:
 *
 * - none of Globex's rows changed, and nothing written points at one;
 * - nothing of Globex's came back. Every text of theirs says so, except names the whole organization may read.
 *
 * What is allowed on purpose is in BY_DESIGN. Each file in cross-team/ is one person, so they run side by side.
 */
import { schema as s, type Db } from "@gustwork/db";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { startSweep } from "./sweep";
import { limits, sweepActions, sweepPages, sweepRoutes, type ByDesign, type Sweep, type Tally } from "./sweep-calls";
import { request } from "./sweep-request";
import { adder, hash, idsOf, seedSide, type Side } from "./sweep-seed";

const DAY = 86_400_000;

type Kind = "actions" | "routes" | "pages";
interface Person {
  /** A built-in role, or "custom": a member who also manages reviewers. */
  role: string;
  lead?: boolean;
  unitAdmin?: boolean;
  /** Acme's team is a guest of Globex's workspace, at the View level. */
  guest?: boolean;
  /** Not a person: Acme's service account, whose token works in one workspace. It has the API only. */
  service?: boolean;
  /** Also one of Globex's ids at a time. */
  each?: boolean;
  /** At least this many server actions, API routes and pages work for them with Acme's ids. If fewer do, the rest proves nothing. */
  works: Partial<Record<Kind, number>>;
}
const PEOPLE = {
  viewer: { role: "viewer", works: { actions: 25, routes: 30, pages: 45 } },
  lead: { role: "member", lead: true, each: true, works: { actions: 55, routes: 35, pages: 45 } },
  unitAdmin: { role: "member", unitAdmin: true, each: true, works: { actions: 110, routes: 40, pages: 45 } },
  reviewerManager: { role: "custom", each: true, works: { actions: 60, routes: 35, pages: 45 } },
  guest: { role: "member", guest: true, works: { actions: 50, routes: 35, pages: 45 } },
  serviceAccount: { role: "member", service: true, each: true, works: { routes: 25 } },
} as const satisfies Record<string, Person>;
export type Who = keyof typeof PEOPLE;

const BY_DESIGN: (ByDesign & { who: Who[] })[] = [
  { who: ["viewer", "lead", "unitAdmin", "reviewerManager", "guest"], what: /people\/actions\.ts actAs /, why: "Looking at Gustwork as somebody else is for development, and refuses in production." },
  { who: ["viewer", "lead", "unitAdmin", "reviewerManager", "guest"], what: /inbox\/actions\.ts unmuteSession .*: deleted notification_mutes/, why: "What somebody muted is theirs to unmute, also when they can't open it any more." },
  { who: ["lead", "unitAdmin", "reviewerManager"], what: /answered .*Acme Team can't use the (Hooli Models model provider|hooli-env environment)\./, why: "A refusal names the provider or environment it was sent the id of." },
  { who: ["unitAdmin"], what: /updateProviderRouting .*answered .*Hooli Models has another owner than Acme Models/, why: "The same, for a fallback." },
  { who: ["unitAdmin"], what: /addTeamMember \[their fd\.userId\]: added (team_members|audit_events)/, why: "A business unit's admin may add anyone in the organization to the unit's teams." },
  { who: ["unitAdmin"], what: /^\/admin\/audit\/export GET .*: added audit_events/, why: "The log says what they filtered their export on." },
  { who: ["reviewerManager"], what: /^\(app\)\/admin\/reviewers\/actions\.ts (createReviewer|createReviewerVersion|promoteReviewer|deleteReviewer|addEvalCases|deleteEvalSet) /, why: "The role manages every business unit's reviewers, and eval sets." },
  { who: ["reviewerManager"], what: /^(\/admin\/reviewers\/\[name\]|\/api\/v1\/admin\/\[resource\] GET) .*answered .*Hooli prompt/, why: "And reads their prompts." },
  { who: ["guest"], what: /^actions\.ts (addComment|addStrike|replyToThread|setThreadResolved|requestReview) .*: (added|changed) (comments|plan_reviews|notifications|messages|audit_events)/, why: "A guest team that may only view still comments on plans and asks for reviews." },
  { who: ["guest"], what: /reviews\/actions\.ts assignReview .*: changed pull_requests/, why: "And says who looks at a pull request." },
  { who: ["guest"], what: /inbox\/actions\.ts muteSession .*: (added notification_mutes|changed notifications)/, why: "And mutes a session for themselves." },
  { who: ["guest"], what: /^\/(runs|w)\/\S+ .*answered .*(Hooli Models|hooli-env)/, why: "A workspace says which model provider and environment it uses to everyone who can open it." },
];

export function crossTeam(who: Who) {
  const person: Person = PEOPLE[who];
  let token: string;
  let sweep: Sweep;

  async function seed(system: Db) {
    const policy = { unitModelEndpoints: ["*.example"], unitImages: ["ghcr.io/callers/*"], unitEgress: ["*.example"] };
    const [org] = await system.insert(s.organizations).values({ name: "Install", setupCompletedAt: new Date(), baseUrl: `https://${request.host}`, planApprovals: 0, policy }).returning();
    const add = adder(system, org!.id);
    await add(s.users, { name: "Olive Owner", email: "owner@install.test", role: "owner" });
    const custom = await add(s.roles, { name: "Reviewer manager", basedOn: "member", permissions: ["view_workspaces", "comment", "start_sessions", "write_plans", "approve_plans", "hand_off", "cancel_runs", "take_over_runs", "review_pull_requests", "view_usage", "manage_reviewers"] });
    const me = await add(s.users, { name: "Casey Caller", email: "casey@callers.test", role: person.role === "custom" ? custom.id : person.role });
    const own: Side = await seedSide(system, org!.id, { secret: "Acme", open: "Acme" }, me.id);
    const theirs: Side = await seedSide(system, org!.id, { secret: "Globex", open: "Initech", vault: "Hooli" });
    await add(s.teamMembers, { teamId: own.team, userId: me.id, lead: person.lead ?? false });
    if (person.unitAdmin) await add(s.businessUnitAdmins, { unitId: own.unit, userId: me.id });
    await add(s.workspaceGuests, { workspaceId: theirs.workspace, teamId: person.guest ? own.team : (await add(s.teams, { name: "Bystanders" })).id, level: "view" });
    // Left from when they could still open it.
    await add(s.notificationMutes, { userId: me.id, sessionId: theirs.planned });
    await add(s.notifications, { userId: me.id, event: "agent_question", tier: "needs_you", groupKey: "before", workspaceId: theirs.workspace, sessionId: theirs.planned, title: "Globex notice", latest: "Globex latest", href: "/" });
    await add(s.deviceCodes, { deviceCodeHash: hash("device"), userCode: "BCDF-GHJK", expiresAt: new Date(Date.now() + DAY) });
    request.org = org!.id;
    token = own.serviceToken;
    if (!person.service) {
      request.token = "casey-session-token".padEnd(43, "x");
      await add(s.authSessions, { userId: me.id, tokenHash: hash(request.token), expiresAt: new Date(Date.now() + DAY) });
      token = "gustwork_casey".padEnd(52, "x");
      await add(s.apiTokens, { userId: me.id, name: "laptop", tokenHash: hash(token), scopes: ["read", "write", "admin"], expiresAt: new Date(Date.now() + DAY) });
    }
    sweep = {
      own,
      theirs,
      each: person.each ?? false,
      limits: limits({
        // A guest sees the workspace they are a guest of, and still nothing the business unit owns.
        secret: person.guest ? /hooli/i : /globex|hooli/i,
        touches: new RegExp(["globex", "hooli", ...idsOf(theirs)].join("|"), "i"),
        byDesign: BY_DESIGN.filter((d) => d.who.includes(who)),
      }),
    };
  }

  beforeAll(() => startSweep(seed), 120_000);
  // Actions log what they refuse; thousands of stack traces take longer than the calls.
  beforeAll(() => void vi.spyOn(console, "error").mockImplementation(() => {}));

  const nothingWrong = async (kind: Kind, calls: () => Promise<Tally>) => {
    const { works } = await calls();
    expect(sweep.limits.found()).toEqual([]);
    expect(works.length, `only these work: ${works.join(", ")}`).toBeGreaterThanOrEqual(person.works[kind]!);
  };
  describe(`as ${who}`, { timeout: 300_000 }, () => {
    if (!person.service) it("server actions", () => nothingWrong("actions", () => sweepActions(sweep)));
    it("API routes", () => nothingWrong("routes", () => sweepRoutes(sweep, () => token)));
    if (!person.service) it("pages", () => nothingWrong("pages", () => sweepPages(sweep)));
    it("still needs every exception it has", () => expect(sweep.limits.unused()).toEqual([]));
  });
}
