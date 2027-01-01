/**
 * Proves every server action checks permissions on the server, whatever the UI shows,
 * and that sensitive ones write an audit event (#9).
 * New actions must be added to CALLS below, and to AUDITED or NOT_AUDITED, or the coverage tests fail.
 */
import { ForbiddenError, resolveRole, type Actor } from "@gustwork/core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  actor: null as unknown as Actor & { email: string; organizationId: string },
  writes: [] as string[],
  /** What enqueueDoctor answers: the time a report must be newer than. */
  doctorSince: 0,
  /** What every query returns. Empty by default; the audit tests return one row that fits any table. */
  rows: [] as unknown[] | (() => unknown[]),
  audits: [] as { action: string; data?: Record<string, unknown>; changes?: unknown[] }[],
  /** Everything passed to `.values(...)`, in order. */
  inserted: [] as unknown[],
  /** Everything passed to `.set(...)`, in order. */
  updated: [] as Record<string, unknown>[],
  /** Who `workspacePeople` says may open the workspace. */
  audience: [] as { id: string; name: string }[],
  /** Everything passed to notify() (@gustwork/notify/inbox), in order. */
  notified: [] as { event: string; to: readonly (string | null | undefined)[]; workspaceId: string; latest: string }[],
  /** When set, the team access and budget check (lib/policy.ts) refuses with this reason. */
  refuse: null as string | null,
  /** The models `modelOptions` says the workspace's team may use ("<providerId>::<model>"). */
  models: [] as string[],
  /** What a model was asked for, per call of `modelOptions` and `runTarget`: an agent, or only a review (gustwork#403). */
  uses: [] as string[],
  /** Writes made before the access and budget check ran, per call. */
  writesBeforeCheck: null as string[] | null,
  /** Every "Test connection" request: where it went and with which key. */
  listed: [] as { baseUrl: string; apiKey: string | null }[],
  /** Each model a connection test called the way an agent would, and why such a call fails when it does. */
  probed: [] as { baseUrl: string; apiKey: string; model: string }[],
  probeFails: null as Error | null,
  /** The team that owns every workspace (`assertWorkspace`); none by default. */
  workspaceTeam: null as string | null,
  /** The guest teams of every workspace (gustwork#221): one at the View level by default. */
  guests: [] as { teamId: string; teamName: string; level: "view" | "hand_off"; paths: string[] }[],
  /** The workspace's saved submodule repositories (gustwork#208). */
  submoduleRepos: [] as string[],
  pushFork: null as string | null,
  /** The ownership rule that manages every workspace (gustwork#218); none by default. */
  managedByRule: null as string | null,
  /** The ownership rules that give every team repositories; none by default. */
  teamRules: [] as string[],
  /** What `loadTeamAccess` returns: no teams by default. */
  teams: [] as import("@gustwork/core").TeamAccess[],
  /** What `loadRepoRules` returns: no repository belongs to a business unit by default. */
  repoRules: [] as import("@gustwork/core").RepoRule[],
  /** The code hosts the install reaches (gustwork#212): GitHub alone by default. */
  hosts: ["github"] as import("@gustwork/core").CodeHostKind[],
  /** The host another workspace uses the same repository path on (`repoOnOtherHost`). */
  repoElsewhere: null as import("@gustwork/core").CodeHostKind | null,
  /** The organization's policy (Admin → Policies); none by default. */
  policy: {} as import("@gustwork/core").OrgPolicy,
  /** The organization's answer to the setup question on plan approvals (gustwork#193); not answered by default. */
  planApprovals: null as number | null,
  /** The business unit of the workspace's team (`teamDefaultsOf`, gustwork#220); none by default. */
  teamUnit: null as string | null,
  /** Whether people can link a GitHub account on this install (`githubLinkAvailable`, gustwork#225). */
  canLink: true,
  /** Queued or running runs of the session being deleted (gustwork#223); none by default. */
  sessionRuns: 0,
  /** The legal hold every session and workspace is under (gustwork#223); none by default. */
  hold: null as import("@gustwork/core").LegalHold | null,
  /** The mail server in use (gustwork#235): saved ones by default. */
  smtp: { source: "stored", settings: { host: "smtp.acme.com", port: 587, security: "starttls", username: "apikey", password: "s3cret-Pa55", from: "Gustwork <gustwork@acme.com>" } } as import("@gustwork/core").EffectiveSmtp | null,
  /** Every email sent, and what the mail server answers (an error message) when set. */
  mails: [] as { to: unknown; subject: string }[],
  mailFails: null as string | null,
  /** How long each send takes, and the most sends in flight at once (gustwork#235 review). */
  mailDelayMs: 0,
  mailsAtOnce: { now: 0, peak: 0 },
}));

vi.mock("server-only", () => ({}));
/** "Add webhook" (HALL-148) asks GitHub; here GitHub always says yes. */
vi.mock("@/lib/github-webhook", () => ({ addAppWebhook: async () => "https://github.com/settings/apps/gustwork", appSettingsPage: async () => null, forgetWebhookCheck: () => {} }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn(), unstable_rethrow: () => {} }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, set: () => state.writes.push("cookie"), delete: () => {} }), headers: async () => new Headers() }));
vi.mock("@/lib/queue", () => ({ enqueueRun: async () => state.writes.push("enqueue"), enqueueDocsSync: async () => state.writes.push("enqueue"), enqueueBlueprintSync: async () => state.writes.push("enqueue"), enqueueEval: async () => state.writes.push("enqueue"), enqueueReadiness: async () => state.writes.push("enqueue"), enqueuePullRequestReady: async () => state.writes.push("enqueue"), enqueueDoctorAfterChange: async () => state.writes.push("enqueue"), enqueueDoctor: async () => (state.writes.push("enqueue"), state.doctorSince) }));
/** Recording and delivery have their own tests (packages/notify); here we check who the actions tell. */
vi.mock("@gustwork/notify/inbox", () => ({
  notify: async (_db: unknown, input: (typeof state.notified)[number]) => void state.notified.push(input),
  resolveNotifications: async () => {},
  loadSettings: async () => ({ channels: {}, timezone: null, workStart: 540, workEnd: 1080, quietOutsideWorkHours: true }),
}));
/** One reviewer, "correctness", with only its built-in version. */
/** The stored readiness report a fix's instructions are built from (their text has its own tests in packages/core). */
vi.mock("@/lib/provider-models", () => ({
  listProviderModels: async (_protocol: string, baseUrl: string, apiKey: string | null) => {
    state.listed.push({ baseUrl, apiKey });
    return ["m"];
  },
}));
vi.mock("@/lib/readiness", () => ({
  latestReadiness: async () => ({ report: { level: "supervised", gates: [], flaky: [], computedAt: "2026-12-02T00:00:00Z" }, createdAt: new Date() }),
}));
/** Reviewers (gustwork#220): the "correctness" preset, and "pci", saved in Gustwork and owned by the unit with id ID. */
const PCI_UNIT = "00000000-0000-4000-8000-000000000001";
vi.mock("@/lib/reviewer-evals", () => ({
  isRunnable: () => true,
  isReviewerName: (name: string) => /^[a-z0-9][a-z0-9-]*$/.test(name),
  builtinPrompt: async (name: string) => (name === "correctness" ? "p" : null),
  reviewerOwner: async (name: string) => ({ unitId: name === "pci" ? PCI_UNIT : null }),
  customReviewer: async (name: string) => (name === "pci" ? { id: PCI_UNIT, name, unitId: PCI_UNIT } : null),
  reviewerVersionList: async (name: string) =>
    name === "correctness" ? [{ key: "builtin", label: "Built-in", prompt: "p", note: "", createdAt: null, live: true }] : name === "pci" ? [{ key: PCI_UNIT, label: "v1", prompt: "p", note: "", createdAt: null, live: true }] : null,
}));
vi.mock("@/lib/reviewers", async () => {
  const { offeredReviewers } = await import("@gustwork/core");
  const all = [
    { name: "correctness", unitId: null },
    { name: "security", unitId: null },
    { name: "pci", unitId: PCI_UNIT },
  ];
  return {
    DEFAULT_REVIEWERS: ["correctness", "security"],
    reviewerPresets: async () => ["correctness", "security"],
    reviewerChoices: async () => all,
    reviewersFor: async (unitId: string | null) => offeredReviewers(all, unitId),
  };
});

/** A query builder that records writes and returns `state.rows` (no rows by default). */
/** DNS and the IdP's metadata, for verified domains and SAML (their parsing has its own tests in packages/auth). */
const CERT = "MII" + "A".repeat(120);
const IDP_METADATA = `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" entityID="http://www.okta.com/x"><md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol"><md:KeyDescriptor use="signing"><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${CERT}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor><md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://acme.okta.com/sso/new"/></md:IDPSSODescriptor></md:EntityDescriptor>`;
// The install's code host: GitHub, as before GitLab existed (the GitLab adapter has its own tests).
vi.mock("@/lib/code-host", async () => {
  const { codeHostLinks, codeHostTerms } = await import("@gustwork/core");
  const terms = codeHostTerms("github");
  return {
    codeHostKind: async () => "github",
    codeHostKinds: async () => state.hosts,
    repoOnOtherHost: async () => state.repoElsewhere,
    workspaceHostKind: async (ws?: { codeHost?: string | null }) => ws?.codeHost ?? "github",
    onHostOf: async (ws: { codeHost?: string | null }, others: { codeHost?: string | null }[]) => others.filter((w) => (w.codeHost ?? "github") === (ws.codeHost ?? "github")),
    hostTerms: async () => terms,
    notConnected: async () => null,
    assertConnected: async () => {},
    codeHost: async () => ({ kind: "github", web: "https://github.com", terms, links: codeHostLinks("github", ""), connected: true }),
    storedGitLab: async () => null,
    gitlabConnection: async () => null,
    gitlabWebhook: async () => null,
    gitlabForWebhook: async () => null,
  };
});
vi.mock("node:dns/promises", () => ({ resolveTxt: async () => [["gustwork-verification=tok"]] }));
vi.mock("@gustwork/egress/guard", async (orig) => ({
  ...(await orig<typeof import("@gustwork/egress/guard")>()),
  tenantUrlProblem: async () => null,
  tenantFetch: async () => new Response(IDP_METADATA),
}));
/** "Test connection": the model answers. The call itself has its own tests (packages/gateway/test/cloud.test.ts, lib/provider-input.test.ts). */
vi.mock("@gustwork/gateway", async (orig) => ({
  ...(await orig<typeof import("@gustwork/gateway")>()),
  probeAgent: async (r: { baseUrl: string; apiKey: string; model: string }) => {
    state.probed.push({ baseUrl: r.baseUrl, apiKey: r.apiKey, model: r.model });
    if (state.probeFails) throw state.probeFails;
  },
}));
/** Hosted GitHub installations (HALL-50) live behind database functions; here the organization holds installation 1. */
vi.mock("@gustwork/db", async (orig) => ({
  ...(await orig<typeof import("@gustwork/db")>()),
  organizationInstallations: async () => [{ installationId: 1, account: "x-corp", accountType: "Organization", suspendedAt: null, claimedAt: null, claimedByGithubLogin: null }],
  releaseInstallation: async () => true,
  /** Team Access has its own tests (packages/core/test/access.test.ts); here only the Routing warning reads it. */
  loadTeamAccess: async () => state.teams,
  /** Which environment is the default has its own tests (packages/core/test/team-defaults.test.ts, apps/worker/test/turns.test.ts). */
  defaultEnvironmentId: async () => "env-default",
  /** Repository ownership has its own tests (packages/core/test/repos.test.ts, apps/worker/test/code-search.test.ts). */
  loadRepoRules: async () => state.repoRules,
  /** Erasure has its own tests on a real database (packages/db/test/data.test.ts); here it only writes. */
  erasePersonalData: async () => (state.writes.push("erase"), { pseudonym: "Former member 000000", auditEvents: 0, messages: 0, comments: 0 }),
  /** Deleting a session and legal holds have their own tests on a real database (packages/db/test/holds.test.ts). */
  activeSessionRuns: async () => state.sessionRuns,
  sessionHold: async () => state.hold,
  workspaceHold: async () => state.hold,
  deleteSessionData: async () => (state.writes.push("delete-session"), { messages: 3, plans: 1, runs: 2 }),
}));
/** "Send test event" sends nothing from the tests (the adapters have their own, in packages/audit-stream). */
vi.mock("@/lib/sign-in-options", async (orig) => ({ ...(await orig<typeof import("@/lib/sign-in-options")>()), githubLinkAvailable: async () => state.canLink }));
vi.mock("@gustwork/audit-stream", () => ({ createSink: () => ({ send: async () => {} }) }));
/** Sending has its own tests against a mail server (packages/notify/test/smtp.test.ts); here it records, or fails like the server would. */
vi.mock("@gustwork/notify/smtp", () => ({
  smtpFor: async () => state.smtp,
  sendMail: async (_smtp: unknown, m: { to: unknown; subject: string }) => {
    const n = state.mailsAtOnce;
    n.peak = Math.max(n.peak, ++n.now);
    try {
      if (state.mailDelayMs) await new Promise((r) => setTimeout(r, state.mailDelayMs));
      if (state.mailFails) throw new Error(state.mailFails);
      state.mails.push(m);
    } finally {
      n.now--;
    }
  },
}));
/** Runs `fn` as a hosted install. */
async function hosted<T>(fn: () => Promise<T>): Promise<T> {
  const before = process.env.GUSTWORK_HOSTED;
  process.env.GUSTWORK_HOSTED = "1";
  try {
    return await fn();
  } finally {
    if (before === undefined) delete process.env.GUSTWORK_HOSTED;
    else process.env.GUSTWORK_HOSTED = before;
  }
}
vi.mock("@/lib/db", () => {
  const WRITES = new Set(["insert", "update", "delete", "execute", "transaction"]);
  const chain: object = new Proxy(() => {}, {
    get: (_t, prop) => (prop === "then" ? (resolve: (v: unknown) => void) => resolve(typeof state.rows === "function" ? state.rows() : state.rows) : (...args: unknown[]) => {
      if (WRITES.has(String(prop))) state.writes.push(String(prop));
      if (prop === "values") state.inserted.push(args[0]);
      if (prop === "set") state.updated.push(args[0] as Record<string, unknown>);
      if (prop === "transaction") return (args[0] as (tx: object) => unknown)(chain);
      return chain;
    }),
  });
  return { db: chain };
});

/** Workspace visibility has its own tests (packages/core/test/membership.test.ts); here every workspace is visible. */
/** The workspaces this person can open: what may be linked for a change across repositories (gustwork#213). */
vi.mock("@/lib/cli", () => ({
  visibleWorkspaces: async () => [
    { id: "ws", name: "API", repo: "acme/api" },
    { id: "ws-client", name: "Client", repo: "acme/client" },
    { id: "ws-api-2", name: "API again", repo: "acme/api" },
    { id: "ws-mobile", name: "Mobile", repo: "acme/mobile", codeHost: "gitlab" },
  ],
}));

vi.mock("@/lib/access", () => ({
  isUuid: () => true,
  visibleWorkspaceIds: async () => null,
  assertWorkspace: async () => ({ id: "ws", repo: "acme/api", teamId: state.workspaceTeam, guests: state.guests, managedByRule: state.managedByRule ? "rule-id" : null, submoduleRepos: state.submoduleRepos, pushFork: state.pushFork, teamName: null, review: {}, commitSigningPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA== gustwork" }),
  workspaceOfSession: async () => "ws",
  workspaceOfPlan: async () => "ws",
  workspaceOfPlanVersion: async () => "ws",
  workspaceOfComment: async () => "ws",
  workspaceOfRun: async () => "ws",
  workspacePeople: async () => state.audience,
}));

/** Who the owners are, under the lock, has its own tests on a real database (admin/people/actions.test.ts). */
vi.mock("@/lib/owners", () => ({ lockOwners: async () => [state.actor.id] }));

/** Ownership rules (gustwork#218): the real refusals, with the rule lookups answered from `state`. */
vi.mock("@/lib/ownership", async () => {
  const { managedByRuleNote } = await import("@gustwork/core");
  const { UserError } = await import("@/lib/result");
  return {
    teamOwnershipRules: async () => state.teamRules,
    assertNotManagedByRule: async (ws: { managedByRule?: string | null }, field?: string) => {
      if (ws.managedByRule && state.managedByRule) throw new UserError(managedByRuleNote(state.managedByRule), field);
    },
  };
});

/** The real checks from @gustwork/core against an actor we choose; only the database lookup is replaced. */
vi.mock("@/lib/auth", async () => {
  const core = await import("@gustwork/core");
  return {
    ACT_AS_COOKIE: "gustwork_act_as",
    PATH_HEADER: "x-gustwork-path",
    actAsAllowed: () => true,
    currentUser: async () => state.actor,
    currentSession: async () => ({ sessionId: "s1", userId: state.actor.id, organizationId: state.actor.organizationId }),
    activeMember: async (id: string) => ({ id, name: "Nina", email: "nina@acme.com", organizationId: ID }),
    signInBrowser: async () => void state.writes.push("signed-in"),
    organization: async () => ({ id: state.actor.organizationId, name: "Acme", planApprovals: state.planApprovals }),
    customRoles: async () => [],
    authorize: async (p: Parameters<typeof core.check>[1]) => {
      core.assertAllowed(core.check(state.actor, p));
      return state.actor;
    },
    enforce: async (_actor: unknown, d: Parameters<typeof core.assertAllowed>[0]) => core.assertAllowed(d),
    // Business units (docs/business-units.md): the same checks, for something a unit may own.
    authorizeAnywhere: async (p: Parameters<typeof core.check>[1]) => {
      core.assertAllowed(core.checkAnywhere(state.actor, p));
      return state.actor;
    },
    enforceIn: async (actor: Actor, p: Parameters<typeof core.check>[1], owner: Parameters<typeof core.checkIn>[2]) => core.assertAllowed(core.checkIn(actor, p, owner)),
    authorizeIn: async (p: Parameters<typeof core.check>[1], owner: Parameters<typeof core.checkIn>[2]) => {
      core.assertAllowed(core.checkIn(state.actor, p, owner));
      return state.actor;
    },
  };
});

/**
 * Team access and budgets (lib/policy.ts) have their own tests in @gustwork/core (access, budgets).
 * Here the check is a switch, and records what the action had written before it was asked.
 */
vi.mock("@/lib/policy", async () => {
  const core = await import("@gustwork/core");
  return {
    orgPolicy: async () => state.policy,
    modelOptions: async (_actor: unknown, _ws: unknown, use = "agent") => (state.uses.push(use), { options: state.models.map((value) => ({ value, label: value })), restricted: false }),
    teamAccess: async () => state.teams,
    teamDefaultsOf: async () => ({ defaults: {}, unitId: state.teamUnit, name: null }),
    // One provider, with the model every form picks (`${ID}::m`).
    enabledProviders: async () => [{ id: "00000000-0000-4000-8000-000000000001", name: "Provider", unitId: null, models: ["m"], enabled: true }],
    runTarget: async (_actor: unknown, _ws: unknown, model: string | { providerId: string | null; model: string }, environmentId: string | null = null, use = "agent") => {
      state.uses.push(use);
      state.writesBeforeCheck = [...state.writes];
      if (state.refuse) throw new core.ForbiddenError(state.refuse);
      const m = typeof model === "string" ? { providerId: model.split("::")[0]!, model: model.split("::")[1]! } : model;
      return { providerId: m.providerId ?? ID, model: m.model, environmentId };
    },
  };
});

/** Captures audit events instead of writing them; runs the change against the fake database. */
vi.mock("@/lib/audit", async () => {
  const { db } = await import("@/lib/db");
  type Input = { action: string; data?: Record<string, unknown> } | null;
  return {
    audit: async (_who: unknown, input: Input) => void (input && state.audits.push(input)),
    auditAs: async (_org: unknown, _actor: unknown, input: Input) => void (input && state.audits.push(input)),
    withAudit: async (_who: unknown, write: (tx: unknown) => Promise<unknown>, event: Input | ((r: unknown) => Input)) => {
      const result = await write(db);
      const input = typeof event === "function" ? event(result) : event;
      if (input) state.audits.push(input);
      return result;
    },
  };
});

process.env.GUSTWORK_ATLASSIAN_CLIENT_ID = "cid";
process.env.GUSTWORK_ATLASSIAN_CLIENT_SECRET = "csecret";
const app = await import("./actions");
const people = await import("./(app)/admin/people/actions");
const join = await import("./(auth)/join/actions");
const security = await import("./(app)/admin/security/actions");
const account = await import("./(app)/account/actions");
const signIn = await import("./(auth)/actions");
const inbox = await import("./(app)/inbox/actions");
const reviews = await import("./(app)/reviews/actions");
const reviewers = await import("./(app)/admin/reviewers/actions");
const integrations = await import("./(app)/admin/integrations/actions");
const cli = await import("./cli/actions");
const setup = await import("./(app)/admin/setup/actions");
const system = await import("./(app)/admin/system/actions");
const groupMaps = await import("./(app)/admin/people/sign-in/actions");
const dataActions = await import("./(app)/admin/data/actions");
const streaming = await import("./(app)/admin/audit/streaming/actions");
const units = await import("./(app)/admin/people/units/actions");
const policies = await import("./(app)/admin/policies/actions");
const serviceAccounts = await import("./(app)/admin/people/service-accounts/actions");

const ID = "00000000-0000-4000-8000-000000000001";
/** The guest team every workspace has (`state.guests`). */
const GUEST_TEAM = "00000000-0000-4000-8000-0000000000aa";
/** What the reviewer and eval forms send. */
const EVAL_FIELDS = { prompt: "p", prs: "12", workspaceId: ID, evalSetId: ID, versions: "builtin", path: "a.ts", startLine: "1", endLine: "2", note: "n" };
const form = (fields: Record<string, string | string[]> = {}) => {
  const fd = new FormData();
  const all = { emails: "ana@acme.com", question: "q", model: `${ID}::m`, mode: "research", answer: "a", repo: "acme/api", name: "n", email: "a@b.c", role: "viewer", userId: ID, prNumber: "1", protocol: "openai", baseUrl: "http://x", models: "m", url: "http://x", image: "img", basedOn: "member", replacement: "viewer", issuer: "https://idp.example.com", clientId: "c", days: "7", groupsFrom: "okta", group: "eng", target: "role:viewer", domain: "acme.com", ...fields };
  for (const [k, v] of Object.entries(all)) for (const x of [v].flat()) fd.append(k, x);
  return fd;
};

/** The Email form on Admin → Security (gustwork#235). */
const emailForm = (fields: Record<string, string> = {}) =>
  form({ host: "smtp.acme.com", port: "", security: "starttls", username: "apikey", password: "n3w-Secret-99", from: "Gustwork <gustwork@acme.com>", url: "", ...fields });

type Call = () => Promise<unknown>;
const CALLS: Record<string, { call: Call; settings?: boolean }> = {
  createWorkspace: { call: () => app.createWorkspace(form()), settings: true },
  setWorkspaceTeam: { call: () => app.setWorkspaceTeam(ID, form({ teamId: ID })), settings: true },
  addWorkspaceGuest: { call: () => app.addWorkspaceGuest(ID, form({ teamId: ID, level: "view" })), settings: true },
  updateWorkspaceGuest: { call: () => app.updateWorkspaceGuest(ID, GUEST_TEAM, form({ level: "hand_off" })), settings: true },
  removeWorkspaceGuest: { call: () => app.removeWorkspaceGuest(ID, GUEST_TEAM), settings: true },
  updateWorkspace: { call: () => app.updateWorkspace(ID, form({ baseBranch: "release" })), settings: true },
  repoDefaultBranch: { call: () => app.repoDefaultBranch("acme/api", ""), settings: true },
  branchSuggestions: { call: () => app.branchSuggestions(ID, "rel") },
  deleteWorkspace: { call: () => app.deleteWorkspace(ID), settings: true },
  deleteSession: { call: () => app.deleteSession(ID), settings: true },
  setWorkspaceRetention: { call: () => app.setWorkspaceRetention(ID, form({ messages: "7" })), settings: true },
  connectDocsSource: { call: () => app.connectDocsSource(ID, form({ path: "docs" })), settings: true },
  resyncDocsSource: { call: () => app.resyncDocsSource(ID), settings: true },
  connectOAuthDocsSource: { call: () => app.connectOAuthDocsSource(ID, "confluence", form({ spaces: "ENG" })), settings: true },
  reconnectDocsSource: { call: () => app.reconnectDocsSource(ID), settings: true },
  disconnectDocsSource: { call: () => app.disconnectDocsSource(ID), settings: true },
  updateReviewSettings: { call: () => app.updateReviewSettings(ID, form({ reviewers: ["security"], requestChanges: "on" })), settings: true },
  setAutoReview: { call: () => app.setAutoReview(ID, form({ autoReview: "agent", model: "" })), settings: true },
  setCommitSettings: { call: () => app.setCommitSettings(ID, form({ authorName: "acme-bot", authorEmail: "bot@acme.com", signOff: "on" })), settings: true },
  setCiSettings: { call: () => app.setCiSettings(ID, form({ dontWait: "on", maxFixes: "2" })), settings: true },
  setReadySettings: { call: () => app.setReadySettings(ID, form({ whenGreen: "on" })), settings: true },
  setReviewCap: { call: () => app.setReviewCap(ID, form({ reviewCap: "3" })), settings: true },
  setRestackSettings: { call: () => app.setRestackSettings(ID, form({ mode: "merge" })), settings: true },
  setIssueStarters: { call: () => app.setIssueStarters(ID, form({ starters: "linked" })), settings: true },
  setCheckoutSettings: { call: () => app.setCheckoutSettings(ID, form({ paths: "services/payments", partial: "on" })), settings: true },
  setRepositorySettings: { call: () => app.setRepositorySettings(ID, form({ fork: "gustwork-bot/api" })), settings: true },
  createCommitSigningKey: { call: () => (vi.stubEnv("GUSTWORK_SECRET_KEY", Buffer.alloc(32, 7).toString("base64")), app.createCommitSigningKey(ID)), settings: true },
  removeCommitSigningKey: { call: () => app.removeCommitSigningKey(ID), settings: true },
  startSession: { call: () => app.startSession(ID, form()) },
  sendMessage: { call: () => app.sendMessage(ID, form()) },
  editQueuedMessage: { call: () => app.editQueuedMessage(ID, form()) },
  removeQueuedMessage: { call: () => app.removeQueuedMessage(ID) },
  askAboutPassage: { call: () => app.askAboutPassage(ID, "quote", "why?", `${ID}::m`) },
  answerQuestion: { call: () => app.answerQuestion(ID, form()) },
  revisePlan: { call: () => app.revisePlan(ID, form()) },
  handOff: { call: () => app.handOff(ID, form()) },
  requestReview: { call: () => app.requestReview(ID, form({ reviewer: ID })) },
  approvePlanVersion: { call: () => app.approvePlanVersion(ID) },
  requestChanges: { call: () => app.requestChanges(ID, form({ body: "Add a rollback step" })) },
  setApprovalRule: { call: () => app.setApprovalRule(ID, form({ requiredApprovals: "2" })), settings: true },
  reviewPullRequest: { call: () => app.reviewPullRequest(ID, form()) },
  cancelRun: { call: () => app.cancelRun(ID) },
  startHandoffAnyway: { call: () => app.startHandoffAnyway(ID, form({ reason: "Release blocker" })) },
  retryStackStep: { call: () => app.retryStackStep(ID, 2) },
  addressFeedback: { call: () => app.addressFeedback(ID, 1) },
  chooseAfterClose: { call: () => app.chooseAfterClose(ID, 2, "drop") },
  acceptPlanChange: { call: () => app.acceptPlanChange(ID, ID) },
  ignorePlanChange: { call: () => app.ignorePlanChange(ID, ID) },
  refreshBlueprints: { call: () => app.refreshBlueprints(ID) },
  runRepoBlueprint: { call: () => app.runRepoBlueprint(ID, form({ instructions: "upgrade react" })) },
  takeOverRun: { call: () => app.takeOverRun(ID) },
  handBackRun: { call: () => app.handBackRun(ID, form({ note: "fixed it" })) },
  openTerminal: { call: () => app.openTerminal(ID) },
  createSshAccess: { call: () => app.createSshAccess(ID) },
  keepSandbox: { call: () => app.keepSandbox(ID) },
  refreshReadiness: { call: () => app.refreshReadiness(ID) },
  startReadinessFix: { call: () => app.startReadinessFix(ID, form({ fix: "local_checks" })) },
  investigateDeploy: { call: () => app.investigateDeploy(ID, form()) },
  addComment: { call: () => app.addComment(ID, "quote", "body") },
  addStrike: { call: () => app.addStrike(ID, "quote") },
  replyToThread: { call: () => app.replyToThread(ID, "body") },
  editComment: { call: () => app.editComment(ID, "body") },
  deleteComment: { call: () => app.deleteComment(ID) },
  setThreadResolved: { call: () => app.setThreadResolved(ID, true) },
  confirmSecretKeySaved: { call: () => app.confirmSecretKeySaved(), settings: true },
  addProvider: { call: () => app.addProvider(form()), settings: true },
  updateProvider: { call: () => app.updateProvider(ID, form()), settings: true },
  testProviderConnection: { call: () => app.testProviderConnection(form()), settings: true },
  updateProviderRouting: { call: () => app.updateProviderRouting(ID, form()), settings: true },
  setProviderEnabled: { call: () => app.setProviderEnabled(ID, false), settings: true },
  deleteProvider: { call: () => app.deleteProvider(ID), settings: true },
  addMcpServer: { call: () => app.addMcpServer(form()), settings: true },
  updateMcpServer: { call: () => app.updateMcpServer(ID, form()), settings: true },
  deleteMcpServer: { call: () => app.deleteMcpServer(ID), settings: true },
  addEnvironment: { call: () => app.addEnvironment(form()), settings: true },
  updateEnvironment: { call: () => app.updateEnvironment(ID, form()), settings: true },
  setDefaultEnvironment: { call: () => app.setDefaultEnvironment(ID), settings: true },
  setEnvironmentHosts: { call: () => app.setEnvironmentHosts(ID, form({ allowedHosts: "pypi.org" })), settings: true },
  // No files in the form: whatever is stored is removed (saving contents has its own test below, with a secret key).
  setEnvironmentFiles: { call: () => app.setEnvironmentFiles(ID, form()), settings: true },
  setEnvironmentWarmPool: { call: () => app.setEnvironmentWarmPool(ID, form({ poolSize: "4", snapshotIntervalMinutes: "10" })), settings: true },
  setEnvironmentRate: { call: () => app.setEnvironmentRate(ID, form({ hourlyRateUsd: "0.4" })), settings: true },
  deleteEnvironment: { call: () => app.deleteEnvironment(ID), settings: true },
  setTeamAccess: { call: () => app.setTeamAccess(ID, form({ modelsMode: "selected", models: ID })), settings: true },
  // The form sets the default model (`${ID}::m`), which needs Manage models.
  setTeamDefaults: { call: () => app.setTeamDefaults(ID, form()), settings: true },
  createBudget: { call: () => app.createBudget(form({ scope: "org", amount: "2000", whenReached: "block", alertAt: ["80", "100"] })), settings: true },
  deleteBudget: { call: () => app.deleteBudget(ID), settings: true },
  setRunBudget: { call: () => app.setRunBudget(form({ runBudgetUsd: "25" })), settings: true },
  closeChargebackMonth: { call: () => app.closeChargebackMonth("2026-11"), settings: true },
  reopenChargebackMonth: { call: () => app.reopenChargebackMonth("2026-11"), settings: true },
  changeMemberRole: { call: () => people.changeMemberRole(ID, form()), settings: true },
  setMemberTeams: { call: () => people.setMemberTeams(ID, form()), settings: true },
  removeMember: { call: () => people.removeMember(ID, form({ runs: "cancel" })), settings: true },
  restoreMember: { call: () => people.restoreMember(ID), settings: true },
  transferOwnership: { call: () => people.transferOwnership(form({ confirm: "Thing" })), settings: true },
  createInvites: { call: () => people.createInvites(form({ emails: "new@acme.com" })), settings: true },
  resendInvite: { call: () => people.resendInvite(ID), settings: true },
  revokeInvite: { call: () => people.revokeInvite(ID), settings: true },
  setInviteLink: { call: () => people.setInviteLink(form({ enabled: "on", domains: "acme.com" })), settings: true },
  resetInviteLink: { call: () => people.resetInviteLink(), settings: true },
  decideJoinRequest: { call: () => people.decideJoinRequest(ID, true), settings: true },
  createTeam: { call: () => people.createTeam(form()), settings: true },
  createUnit: { call: () => units.createUnit(form({ costCentre: "CC-100" })), settings: true },
  updateUnit: { call: () => units.updateUnit(ID, form({ name: "Payments", costCentre: "CC-100" })), settings: true },
  deleteUnit: { call: () => units.deleteUnit(ID), settings: true },
  addUnitAdmin: { call: () => units.addUnitAdmin(ID, form()), settings: true },
  removeUnitAdmin: { call: () => units.removeUnitAdmin(ID, ID), settings: true },
  setTeamUnit: { call: () => units.setTeamUnit(ID, form({ unitId: ID })), settings: true },
  addTeamToUnit: { call: () => units.addTeamToUnit(ID, form({ teamId: ID })), settings: true },
  setUnitAccess: { call: () => units.setUnitAccess(ID, form({ modelsMode: "selected", models: ID })), settings: true },
  addUnitRepository: { call: () => units.addUnitRepository(ID, form({ pattern: "acme/payments-*" })), settings: true },
  removeUnitRepository: { call: () => units.removeUnitRepository(ID, ID), settings: true },
  setUnitRepoSharing: { call: () => units.setUnitRepoSharing(ID, form({ reposMode: "selected", repos: "acme/shared-*" })), settings: true },
  setTeamCostCentre: { call: () => units.setTeamCostCentre(ID, form({ costCentre: "CC-200" })), settings: true },
  setUnitRetention: { call: () => units.setUnitRetention(ID, form({ messages: "30" })), settings: true },
  setOrganizationPolicy: { call: () => policies.setOrganizationPolicy(form({ allowedModels: "claude-*", unitEgress: "*.npmjs.org", requiredReviewers: "security" })), settings: true },
  renameTeam: { call: () => people.renameTeam(ID, form()), settings: true },
  setTeamRunLimit: { call: () => people.setTeamRunLimit(ID, form({ concurrentRuns: "5" })), settings: true },
  setTeamReviewCap: { call: () => people.setTeamReviewCap(ID, form({ reviewCap: "3" })), settings: true },
  deleteTeam: { call: () => people.deleteTeam(ID, form()), settings: true },
  createServiceAccount: { call: () => serviceAccounts.createServiceAccount(form({ name: "Deploy", ownerTeamId: ID, scope: "deployments:write" })), settings: true },
  updateServiceAccount: { call: () => serviceAccounts.updateServiceAccount(ID, form({ name: "Deploy", ownerTeamId: ID, scope: "config:read" })), settings: true },
  setServiceAccountEnabled: { call: () => serviceAccounts.setServiceAccountEnabled(ID, false), settings: true },
  deleteServiceAccount: { call: () => serviceAccounts.deleteServiceAccount(ID), settings: true },
  createServiceAccountToken: { call: () => serviceAccounts.createServiceAccountToken(ID, form({ name: "CI", days: "90", reach: "all" })), settings: true },
  rotateServiceAccountToken: { call: () => serviceAccounts.rotateServiceAccountToken(ID, ID), settings: true },
  revokeServiceAccountToken: { call: () => serviceAccounts.revokeServiceAccountToken(ID, ID), settings: true },
  addTeamMember: { call: () => people.addTeamMember(ID, form()), settings: true },
  setTeamLead: { call: () => people.setTeamLead(ID, ID, true), settings: true },
  removeTeamMember: { call: () => people.removeTeamMember(ID, ID), settings: true },
  removeFromUnit: { call: () => people.removeFromUnit(ID, ID), settings: true },
  createRole: { call: () => people.createRole(form({ permissions: ["comment"] })), settings: true },
  updateRole: { call: () => people.updateRole(ID, form({ permissions: ["comment"] })), settings: true },
  deleteRole: { call: () => people.deleteRole(ID, form()), settings: true },
  signOutEverywhere: { call: () => people.signOutEverywhere(ID), settings: true },
  revokeMemberApiToken: { call: () => people.revokeMemberApiToken(ID, ID), settings: true },
  addOidcProvider: { call: () => security.addOidcProvider(form()), settings: true },
  updateGroupSettings: { call: () => groupMaps.updateGroupSettings(ID, form()), settings: true },
  setDomainRole: { call: () => groupMaps.setDomainRole(ID, form()), settings: true },
  removeDomainRole: { call: () => groupMaps.removeDomainRole(ID, "acme.com"), settings: true },
  addGroupMapping: { call: () => groupMaps.addGroupMapping(ID, form()), settings: true },
  removeGroupMapping: { call: () => groupMaps.removeGroupMapping(ID, ID), settings: true },
  setOidcProviderEnabled: { call: () => security.setOidcProviderEnabled(ID, true), settings: true },
  deleteOidcProvider: { call: () => security.deleteOidcProvider(ID), settings: true },
  setSessionLength: { call: () => security.setSessionLength(form()), settings: true },
  setGustworkUrl: { call: () => security.setGustworkUrl(form({ baseUrl: "https://gustwork.acme.com" })), settings: true },
  setSessionMaxDays: { call: () => security.setSessionMaxDays(form({ days: "3" })), settings: true },
  setDeprovisionRuns: { call: () => security.setDeprovisionRuns(form({ runs: "cancel" })), settings: true },
  setLegacyTokensUntil: { call: () => security.setLegacyTokensUntil(form({ date: "2027-03-01" })), settings: true },
  addSamlProvider: { call: () => security.addSamlProvider(form({ name: "Okta", providerId: ID, entityId: "http://www.okta.com/x", ssoUrl: "https://acme.okta.com/sso", cert: CERT })), settings: true },
  refreshSamlMetadata: { call: () => security.refreshSamlMetadata(ID), settings: true },
  addDomain: { call: () => security.addDomain(form({ domain: "acme.com" })), settings: true },
  checkDomain: { call: () => security.checkDomain(ID), settings: true },
  removeDomain: { call: () => security.removeDomain(ID), settings: true },
  setRequireSso: { call: () => security.setRequireSso(ID, true), settings: true },
  createScimToken: { call: () => security.createScimToken(form({ providerId: ID })), settings: true },
  revokeScimToken: { call: () => security.revokeScimToken(ID), settings: true },
  saveEmailSettings: { call: () => (vi.stubEnv("GUSTWORK_SECRET_KEY", Buffer.alloc(32, 7).toString("base64")), security.saveEmailSettings(emailForm())), settings: true },
  removeEmailSettings: { call: () => security.removeEmailSettings(), settings: true },
  sendTestEmail: { call: () => security.sendTestEmail(), settings: true },
  assignReview: { call: () => reviews.assignReview(ID, form({ userId: "" })) },
  snoozeReview: { call: () => reviews.snoozeReview(ID) },
  markReadyForReview: { call: () => reviews.markReadyForReview(ID) },
  saveReviewSettings: { call: () => reviews.saveReviewSettings(form({ githubLogin: "octocat" })) },
  createReviewer: { call: () => reviewers.createReviewer(form({ name: "pci-checks", prompt: "Check card data." })), settings: true },
  createReviewerVersion: { call: () => reviewers.createReviewerVersion("correctness", form(EVAL_FIELDS)), settings: true },
  deleteReviewer: { call: () => reviewers.deleteReviewer("pci"), settings: true },
  promoteReviewer: { call: () => reviewers.promoteReviewer("correctness", "builtin"), settings: true },
  createEvalSet: { call: () => reviewers.createEvalSet(form(EVAL_FIELDS)), settings: true },
  deleteEvalSet: { call: () => reviewers.deleteEvalSet(ID), settings: true },
  addEvalCases: { call: () => reviewers.addEvalCases(ID, form(EVAL_FIELDS)), settings: true },
  removeEvalCase: { call: () => reviewers.removeEvalCase(ID), settings: true },
  reimportEvalCase: { call: () => reviewers.reimportEvalCase(ID), settings: true },
  setCulprit: { call: () => reviewers.setCulprit(ID, form(EVAL_FIELDS)), settings: true },
  startEval: { call: () => reviewers.startEval("correctness", form(EVAL_FIELDS)), settings: true },
  labelComment: { call: () => reviewers.labelComment(ID, 0, "noise"), settings: true },
  mapSlackChannel: { call: () => integrations.mapSlackChannel(form({ channelId: "C0123ABCD", workspaceId: ID, defaultMode: "plan" })), settings: true },
  unmapSlackChannel: { call: () => integrations.unmapSlackChannel("C0123ABCD"), settings: true },
  mapTrackerProject: { call: () => integrations.mapTrackerProject(form({ tracker: "linear", project: "ENG", workspaceId: ID, in_review: "In Review" })), settings: true },
  unmapTrackerProject: { call: () => integrations.unmapTrackerProject("jira", "PAY"), settings: true },
  revokeApiToken: { call: () => integrations.revokeApiToken(ID) },
  approveDevice: { call: () => cli.approveDevice("BCDF-GHJK", form({ access: "write", days: "90" })) },
  denyDevice: { call: () => cli.denyDevice("BCDF-GHJK") },
  skipSetupStep: { call: () => setup.skipSetupStep("model"), settings: true },
  reopenSetupStep: { call: () => setup.reopenSetupStep("model"), settings: true },
  setPlanApprovals: { call: () => setup.setPlanApprovals(form({ approvals: "no" })), settings: true },
  setMonthlyBudget: { call: () => setup.setMonthlyBudget(form({ amount: "400" })), settings: true },
  setSetupHidden: { call: () => setup.setSetupHidden(true), settings: true },
  disconnectGitHub: { call: () => setup.disconnectGitHub(), settings: true },
  addGitHubWebhook: { call: () => (vi.stubEnv("GUSTWORK_SECRET_KEY", Buffer.alloc(32, 7).toString("base64")), setup.addGitHubWebhook()), settings: true },
  disconnectGitLab: { call: () => setup.disconnectGitLab(), settings: true },
  disconnectBitbucket: { call: () => setup.disconnectBitbucket(), settings: true },
  disconnectAzureDevOps: { call: () => setup.disconnectAzureDevOps(), settings: true },
  releaseGitHubInstallation: { call: () => hosted(() => setup.releaseGitHubInstallation(1)), settings: true },
  testProvider: { call: () => setup.testProvider(null, form()), settings: true },
  startFirstRun: { call: () => setup.startFirstRun(form({ task: "missing-test", workspace: ID })) },
  runSystemChecks: { call: () => system.runSystemChecks(), settings: true },
  setRetention: { call: () => dataActions.setRetention(form({ messages: "90", sandbox_logs: "7" })), settings: true },
  setDataSettings: { call: () => dataActions.setDataSettings(form({ storeModelCallBodies: "on", cardNumbers: "on", patterns: "CUST-\\d{6}" })), settings: true },
  erasePerson: { call: () => dataActions.erasePerson(ID, form({ content: "on" })), settings: true },
  placeLegalHold: { call: () => dataActions.placeLegalHold(form({ kind: "person", reason: "Case 2026-14" })), settings: true },
  releaseLegalHold: { call: () => dataActions.releaseLegalHold(ID), settings: true },
  addAuditStream: {
    call: () => {
      vi.stubEnv("GUSTWORK_SECRET_KEY", Buffer.alloc(32, 7).toString("base64"));
      return streaming.addAuditStream(form({ kind: "webhook", url: "https://siem.acme.com/hook" }));
    },
    settings: true,
  },
  setAuditStreamEnabled: { call: () => streaming.setAuditStreamEnabled(ID, false), settings: true },
  deleteAuditStream: { call: () => streaming.deleteAuditStream(ID), settings: true },
  testAuditStream: { call: () => streaming.testAuditStream(ID), settings: true },
  retryStreamFailures: { call: () => streaming.retryStreamFailures(ID, false), settings: true },
};
/** Owner only (manage_organization): what the organization keeps, where its audit log goes, and erasure. */
const DATA_SETTINGS = ["setRetention", "setDataSettings", "erasePerson", "addAuditStream", "setAuditStreamEnabled", "deleteAuditStream", "testAuditStream", "retryStreamFailures"];
const SIGN_IN_SETTINGS = [
  "addOidcProvider",
  "setOidcProviderEnabled",
  "deleteOidcProvider",
  "setSessionLength",
  "setGustworkUrl",
  "setSessionMaxDays",
  "setDeprovisionRuns",
  "setLegacyTokensUntil",
  "addSamlProvider",
  "refreshSamlMetadata",
  "addDomain",
  "checkDomain",
  "removeDomain",
  "setRequireSso",
  "createScimToken",
  "revokeScimToken",
  "updateGroupSettings",
  "setDomainRole",
  "removeDomainRole",
  "addGroupMapping",
  "removeGroupMapping",
  "saveEmailSettings",
  "removeEmailSettings",
  "sendTestEmail",
];
const OWN_NOTIFICATIONS = "acts only on the signed-in person's own notifications; every query is scoped to their id";
/** Actions that deliberately need no permission, with the reason. */
const UNGUARDED: Record<string, string> = {
  actAs: "chooses who you are in development; disabled in production",
  acceptInvite: "the invitee isn't a member yet; the invitation's token (stored hashed) is the credential",
  requestToJoin: "the person isn't a member yet; the invite link's token and its on/off switch are the credential",
  signOutSession: "acts only on the signed-in person's own sessions",
  signOutOtherSessions: "acts only on the signed-in person's own sessions",
  verifySetupCode: "before anyone exists: proven by the setup code from the server log",
  finishSetup: "before anyone exists: proven by the setup code from the server log",
  sendSignInLink: "signing in: sends a link only to the address's inbox",
  signInWithCode: "signing in: proven by the code from the inbox",
  signInWithLink: "signing in: proven by the link from the inbox",
  signOut: "ends the caller's own session",
  startPasskeySignIn: "signing in: only hands out a challenge",
  finishPasskeySignIn: "signing in: proven by a passkey's signature over that challenge",
  startPasskeyRegistration: "acts only on the signed-in person's own passkeys",
  finishPasskeyRegistration: "acts only on the signed-in person's own passkeys",
  renameMyPasskey: "acts only on the signed-in person's own passkeys; every query is scoped to their id",
  removeMyPasskey: "acts only on the signed-in person's own passkeys; every query is scoped to their id",
  unlinkGitHub: "acts only on the signed-in person's own GitHub link",
  markDone: OWN_NOTIFICATIONS,
  markNotDone: OWN_NOTIFICATIONS,
  markRead: OWN_NOTIFICATIONS,
  markUnread: OWN_NOTIFICATIONS,
  snooze: OWN_NOTIFICATIONS,
  muteSession: OWN_NOTIFICATIONS,
  unmuteSession: OWN_NOTIFICATIONS,
  saveNotificationSettings: OWN_NOTIFICATIONS,
};

const as = (role: string) => {
  state.actor = { id: `u-${role}`, name: role, email: `${role}@x`, organizationId: ID, role: resolveRole(role), teams: [], leads: [] };
};
beforeEach(() => {
  state.policy = {};
  state.workspaceTeam = null;
  state.guests = [{ teamId: GUEST_TEAM, teamName: "Guests", level: "view", paths: [] }];
  state.managedByRule = null;
  state.teamRules = [];
  state.submoduleRepos = [];
  state.pushFork = null;
  state.hosts = ["github"];
  state.repoElsewhere = null;
  state.teams = [];
  state.repoRules = [];
  state.refuse = null;
  state.models = [];
  state.uses = [];
  state.writesBeforeCheck = null;
  state.writes = [];
  state.rows = [];
  state.planApprovals = null;
  state.teamUnit = null;
  state.canLink = true;
  state.sessionRuns = 0;
  state.hold = null;
  state.audits = [];
  state.inserted = [];
  state.updated = [];
  state.audience = [];
  state.notified = [];
  state.listed = [];
  state.probed = [];
  state.probeFails = null;
  state.smtp = { source: "stored", settings: { host: "smtp.acme.com", port: 587, security: "starttls", username: "apikey", password: "s3cret-Pa55", from: "Gustwork <gustwork@acme.com>" } };
  state.mails = [];
  state.mailFails = null;
  state.mailDelayMs = 0;
  state.mailsAtOnce = { now: 0, peak: 0 };
});

/** Runs an action and returns the error it threw, if any. */
const attempt = async (call: Call) => {
  try {
    // Actions report failures as a result (lib/result.ts); the tests read them as the error they stand for.
    const r = (await call()) as { ok?: boolean; error?: string; forbidden?: boolean } | undefined;
    if (r && r.ok === false) return r.forbidden ? new ForbiddenError(r.error ?? "") : new Error(r.error);
    return null;
  } catch (e) {
    return e as Error;
  }
};

/** What a successful action returned. */
const data = <T,>(r: { ok: true; data: T } | { ok: false; error: string }): T => {
  if (!r.ok) throw new Error(r.error);
  return r.data;
};

/** Each audited action and the event it must record. */
const AUDITED: Record<string, string | string[]> = {
  mapSlackChannel: "slack.channel_mapped",
  unmapSlackChannel: "slack.channel_unmapped",
  mapTrackerProject: "tracker.project_mapped",
  unmapTrackerProject: "tracker.project_unmapped",
  addressFeedback: "run.feedback_requested",
  revokeApiToken: "cli.token_revoked",
  approveDevice: "cli.signed_in",
  signOutEverywhere: "sign_in.signed_out_everywhere",
  revokeMemberApiToken: "cli.token_revoked",
  addOidcProvider: "sso.provider_added",
  saveEmailSettings: "email.settings_changed",
  removeEmailSettings: "email.settings_removed",
  sendTestEmail: "email.test_sent",
  updateGroupSettings: "sso.groups_settings_changed",
  setDomainRole: "sso.domain_role_set",
  removeDomainRole: "sso.domain_role_removed",
  addGroupMapping: "sso.group_mapping_added",
  removeGroupMapping: "sso.group_mapping_removed",
  setOidcProviderEnabled: "sso.provider_enabled",
  deleteOidcProvider: "sso.provider_deleted",
  setSessionLength: "sign_in.settings_changed",
  setGustworkUrl: "sign_in.settings_changed",
  setSessionMaxDays: "sign_in.settings_changed",
  setDeprovisionRuns: "sign_in.settings_changed",
  setLegacyTokensUntil: "sign_in.settings_changed",
  addSamlProvider: "sso.provider_added",
  refreshSamlMetadata: "sso.metadata_refreshed",
  addDomain: "domain.added",
  checkDomain: "domain.verified",
  removeDomain: "domain.removed",
  setRequireSso: "domain.sso_required",
  createScimToken: "scim.token_created",
  revokeScimToken: "scim.token_revoked",
  createReviewer: "reviewer.created",
  createReviewerVersion: "reviewer.version_created",
  deleteReviewer: "reviewer.deleted",
  promoteReviewer: "reviewer.promoted",
  deleteEvalSet: "eval_set.deleted",
  startEval: "eval.started",
  createWorkspace: "workspace.created",
  handOff: "plan.handed_off",
  startFirstRun: "plan.handed_off",
  skipSetupStep: "setup.step_skipped",
  reopenSetupStep: "setup.step_reopened",
  setPlanApprovals: "organization.plan_approvals_chosen",
  setSetupHidden: "setup.checklist_hidden",
  disconnectGitHub: "github.app_disconnected",
  addGitHubWebhook: "github.webhook_added",
  disconnectGitLab: "gitlab.disconnected",
  disconnectBitbucket: "bitbucket.disconnected",
  disconnectAzureDevOps: "azure_devops.disconnected",
  releaseGitHubInstallation: "github.installation_released",
  requestReview: "plan.review_requested",
  approvePlanVersion: "plan.approved",
  requestChanges: "plan.changes_requested",
  setApprovalRule: "workspace.approvals_changed",
  reviewPullRequest: "run.review_started",
  runRepoBlueprint: "run.blueprint_started",
  startReadinessFix: "run.readiness_fix_started",
  cancelRun: "run.cancelled",
  startHandoffAnyway: "run.review_cap_override",
  takeOverRun: "run.taken_over",
  handBackRun: "run.handed_back",
  acceptPlanChange: "plan.handed_off",
  investigateDeploy: "run.investigation_started",
  // A question about tool calls; the form below sends no decision, which denies them.
  answerQuestion: "run.tool_calls_denied",
  retryStackStep: "run.retried",
  chooseAfterClose: "stack.after_close_chosen",
  addProvider: "provider.added",
  updateProvider: "provider.updated",
  setProviderEnabled: "provider.disabled",
  deleteProvider: "provider.deleted",
  updateProviderRouting: "provider.routing_changed",
  addMcpServer: "tool.added",
  updateMcpServer: "tool.updated",
  deleteMcpServer: "tool.deleted",
  addEnvironment: "environment.added",
  updateEnvironment: "environment.updated",
  setDefaultEnvironment: "environment.default_changed",
  setEnvironmentHosts: "environment.hosts_changed",
  setEnvironmentFiles: "environment.files_changed",
  setEnvironmentWarmPool: "environment.warm_pool_changed",
  setEnvironmentRate: "environment.rate_changed",
  deleteEnvironment: "environment.deleted",
  setWorkspaceTeam: "workspace.team_changed",
  addWorkspaceGuest: "workspace.guest_added",
  updateWorkspaceGuest: "workspace.guest_changed",
  removeWorkspaceGuest: "workspace.guest_removed",
  updateWorkspace: "workspace.updated",
  deleteWorkspace: "workspace.deleted",
  deleteSession: "session.deleted",
  setWorkspaceRetention: "workspace.retention_changed",
  setUnitRetention: "unit.retention_changed",
  placeLegalHold: "legal_hold.placed",
  releaseLegalHold: "legal_hold.released",
  updateReviewSettings: "workspace.review_changed",
  setAutoReview: "workspace.auto_review_changed",
  setCommitSettings: "workspace.commits_changed",
  setCiSettings: "workspace.ci_changed",
  setReadySettings: "workspace.ready_changed",
  setReviewCap: "workspace.review_cap_changed",
  setRestackSettings: "workspace.restack_changed",
  setIssueStarters: "workspace.issue_starters_changed",
  setCheckoutSettings: "workspace.checkout_changed",
  setRepositorySettings: "workspace.repositories_changed",
  createCommitSigningKey: "workspace.signing_key_created",
  removeCommitSigningKey: "workspace.signing_key_removed",
  connectDocsSource: "workspace.docs_connected",
  disconnectDocsSource: "workspace.docs_disconnected",
  setTeamAccess: "team.access_changed",
  setTeamDefaults: "team.defaults_changed",
  createBudget: "budget.created",
  deleteBudget: "budget.deleted",
  closeChargebackMonth: "chargeback.month_closed",
  reopenChargebackMonth: "chargeback.month_reopened",
  setRunBudget: "organization.run_budget_changed",
  setMonthlyBudget: "budget.created",
  setMemberTeams: "member.teams_changed",
  restoreMember: "member.restored",
  transferOwnership: "ownership.transferred",
  createInvites: "member.invited",
  resendInvite: "invite.resent",
  revokeInvite: "invite.revoked",
  setInviteLink: "invite_link.changed",
  resetInviteLink: "invite_link.reset",
  decideJoinRequest: "join_request.approved",
  changeMemberRole: "member.role_changed",
  removeMember: "member.removed",
  createTeam: "team.created",
  createUnit: "unit.created",
  updateUnit: "unit.updated",
  deleteUnit: "unit.deleted",
  addUnitAdmin: "unit.admin_added",
  removeUnitAdmin: "unit.admin_removed",
  setTeamUnit: "team.unit_changed",
  addTeamToUnit: "team.unit_changed",
  setUnitAccess: "unit.access_changed",
  addUnitRepository: "unit.repository_added",
  removeUnitRepository: "unit.repository_removed",
  setUnitRepoSharing: "unit.repo_sharing_changed",
  setTeamCostCentre: "team.cost_centre_changed",
  setOrganizationPolicy: "policy.changed",
  renameTeam: "team.renamed",
  setTeamRunLimit: "team.run_limit_changed",
  setTeamReviewCap: "team.review_cap_changed",
  // Its owner team's service accounts are disabled with it (the fake database returns one).
  deleteTeam: ["service_account.disabled", "team.deleted"],
  createServiceAccount: "service_account.created",
  updateServiceAccount: "service_account.changed",
  setServiceAccountEnabled: "service_account.disabled",
  deleteServiceAccount: "service_account.deleted",
  createServiceAccountToken: "service_account.token_created",
  rotateServiceAccountToken: "service_account.token_rotated",
  revokeServiceAccountToken: "service_account.token_revoked",
  addTeamMember: "team.member_added",
  setTeamLead: "team.lead_changed",
  removeTeamMember: "team.member_removed",
  removeFromUnit: "unit.member_removed",
  createRole: "role.created",
  updateRole: "role.updated",
  deleteRole: "role.deleted",
  setRetention: "retention.changed",
  setDataSettings: "data.settings_changed",
  erasePerson: "person.data_erased",
  addAuditStream: "audit_stream.created",
  setAuditStreamEnabled: "audit_stream.changed",
  deleteAuditStream: "audit_stream.deleted",
  testAuditStream: "audit_stream.tested",
  retryStreamFailures: "audit_stream.redelivered",
};
const EVAL_DATA = "eval sets are test data for reviewers: they change no setting and spend nothing until an eval starts, which is recorded";
/** Actions that don't write an audit event, with the reason. */
const NOT_AUDITED: Record<string, string> = {
  repoDefaultBranch: "reads a repository's default branch from the code host; saves nothing",
  branchSuggestions: "reads branch names from the code host; saves nothing",
  confirmSecretKeySaved: "hides a setup reminder; changes no access, data or settings",
  testProvider: "sends one test request with a key as typed; saves nothing (adding the provider is audited)",
  denyDevice: "refuses a CLI sign-in; nothing is handed out",
  createEvalSet: EVAL_DATA,
  addEvalCases: EVAL_DATA,
  removeEvalCase: EVAL_DATA,
  reimportEvalCase: EVAL_DATA,
  setCulprit: EVAL_DATA,
  labelComment: EVAL_DATA,
  openTerminal: "issues a credential (a sandbox_sessions row); the worker records its first use as run.sandbox_opened",
  createSshAccess: "issues a credential (a sandbox_sessions row); the worker records its first use as run.sandbox_opened",
  keepSandbox: "keeps a finished run's sandbox for an hour; who opens it is recorded",
  assignReview: "routes a review request; the review itself is recorded on GitHub",
  snoozeReview: "hides a review request from your own queue until tomorrow",
  markReadyForReview: "asks the worker to mark the pull request ready; the worker records pull_request.marked_ready once the code host did it",
  saveReviewSettings: "your own GitHub username and away dates",
  startSession: "asking questions lives on the session timeline",
  sendMessage: "asking questions lives on the session timeline",
  askAboutPassage: "asking questions lives on the session timeline",
  editQueuedMessage: "changes your own message before the agent has seen it",
  removeQueuedMessage: "takes back your own message before the agent has seen it",
  ignorePlanChange: "recorded on the run's timeline",
  revisePlan: "a new plan version is kept with the plan",
  refreshBlueprints: "re-reads the repo's blueprints; when they were last read is on the Blueprints tab",
  refreshReadiness: "recomputes a report from GitHub and Gustwork's runs; when it was computed is on the Readiness tab",
  runSystemChecks: "re-runs read-only health checks; when they last ran is on the System page",
  resyncDocsSource: "re-reads a source someone already connected; its status and last indexed time are on the Docs tab",
  connectOAuthDocsSource: "only sends the browser to Notion, Atlassian or Google to sign in; the callback (api/docs/oauth/callback) records workspace.docs_connected",
  reconnectDocsSource: "only sends the browser to sign in again; the callback records workspace.docs_reconnected",
  addComment: "comments are kept with the plan",
  addStrike: "comments are kept with the plan",
  replyToThread: "comments are kept with the plan",
  editComment: "comments are kept with the plan",
  deleteComment: "comments are kept with the plan",
  setThreadResolved: "comments are kept with the plan",
  testProviderConnection: "calls the model once and asks for the provider's model list; saves nothing",
};
/** Actions whose own "already exists" check must find nothing for the change to go ahead. */
const NEEDS_EMPTY_LOOKUP = new Set(["createTeam", "createUnit", "createRole", "addDomain", "setMonthlyBudget", "createReviewer"]);
/** Fields an action's lookups need to differ from ANY_ROW for the change to go ahead. */
const ACTIVE = { status: "active" };
const ROW_FOR: Record<string, Record<string, unknown>> = {
  // A public address (a tunnel's, say) saved under Security: GitHub can reach it.
  addGitHubWebhook: { baseUrl: "https://gustwork.acme.com" },
  // The step's row joined with its run, and the stack step `queueAddress` finds for the pull request.
  addressFeedback: {
    run: { id: ID, sessionId: ID, workspaceId: ID, status: "succeeded", providerId: ID, model: "m", environmentId: null },
    step: { runId: ID, position: 1, prNumber: 12, state: "changes_requested", branch: "gustwork/x/pr-1", title: "Add the refund table" },
    item: { runId: ID, position: 1, state: "changes_requested", detail: null },
  },
  updateProvider: { kind: "api", settings: {} },
  takeOverRun: { status: "running", sandboxId: "sb1" },
  signOutEverywhere: ACTIVE,
  revokeMemberApiToken: ACTIVE,
  setOidcProviderEnabled: { enabled: false, testedAt: new Date() },
  // A SAML provider set up from a metadata URL, whose IdP has since moved its sign-in URL.
  refreshSamlMetadata: { kind: "saml", issuer: "http://www.okta.com/x", saml: { entryPoint: "https://acme.okta.com/sso/old", certs: [CERT], metadataUrl: "https://acme.okta.com/metadata" } },
  // A domain whose TXT record (see the dns mock) is published.
  checkDomain: { domain: "acme.com", token: "tok", verifiedAt: null },
  setRequireSso: { domain: "acme.com", verifiedAt: new Date(), requireSso: false },
  revokeScimToken: { revokedAt: null },
  // A provider with no domain fallbacks yet, whose one rule maps the group "eng" to a role. Its one
  // known person has no groups, so saving a rule changes nobody and records only the rule change.
  setDomainRole: { domainRoles: [] },
  removeDomainRole: { domainRoles: [{ domain: "acme.com", role: "viewer" }] },
  addGroupMapping: { group: "eng", teamId: null, idpGroups: [], roleManagedBy: null, position: 0, domainRoles: [] },
  removeGroupMapping: { group: "eng", teamId: null, idpGroups: [], roleManagedBy: null, position: 0, domainRoles: [] },
  changeMemberRole: ACTIVE,
  setMemberTeams: ACTIVE,
  // Also stands in for a waiting message of theirs, which is taken back.
  removeMember: { ...ACTIVE, meta: {} },
  addTeamMember: ACTIVE,
  addUnitAdmin: ACTIVE,
  // The unit could use everything the organization has; the form limits it to one provider.
  setUnitAccess: { access: {} },
  // The unit could use every organization repository; the form limits it to a pattern.
  setUnitRepoSharing: { access: {} },
  removeUnitRepository: { pattern: "acme/payments-*", unitId: ID },
  setOrganizationPolicy: { policy: {} },
  setTeamLead: ACTIVE,
  removeTeamMember: ACTIVE,
  // Someone in one of the unit's teams.
  removeFromUnit: { ...ACTIVE, unitId: ID },
  // An invitation into the unit's team.
  resendInvite: { teamIds: [ID] },
  revokeInvite: { teamIds: [ID] },
  restoreMember: { status: "removed" },
  transferOwnership: { ...ACTIVE, role: "admin" },
  decideJoinRequest: { status: "pending", teamId: null },
  // No approvals required, and the version's earlier run failed, so it may be handed off.
  handOff: { status: "failed", requiredApprovals: 0 },
  startFirstRun: { status: "failed", requiredApprovals: 0 },
  // Not answered yet, so answering is a change.
  setPlanApprovals: { planApprovals: null },
  setRunBudget: { runBudgetUsd: null },
  requestReview: { createdBy: null, role: "admin" },
  approvePlanVersion: { createdBy: null },
  requestChanges: { createdBy: null },
  // A finished stack whose plan has a newer version that adds a step.
  acceptPlanChange: { blueprint: "implement-stack", branch: "gustwork/x", status: "succeeded", planVersionId: "v1", requiredApprovals: 0, number: 1, content: "### PR 1 — One\n### PR 2 — Two" },
  // An implementation run asking to approve one tool call.
  answerQuestion: { kind: "question", runId: ID, meta: { toolCalls: [{ server: "github", tool: "delete_branch", args: "{}" }] }, inputs: {}, branch: null },
  // A finished stack whose second step failed.
  retryStackStep: { blueprint: "implement-stack", branch: "gustwork/x", status: "failed", position: 2, state: "failed", providerId: ID, model: "m" },
  // A finished stack whose second pull request was closed by hand, waiting for a choice.
  chooseAfterClose: { blueprint: "implement-stack", branch: "gustwork/x", status: "failed", position: 2, state: "skipped", afterClose: "ask", number: 2 },
  // The form clears the prices, so there is a change to record.
  updateProviderRouting: { fallbacks: [], prices: { m: { input: 1, output: 2 } } },
  // The team allowed everything; the form limits it to one provider.
  setTeamAccess: { access: {} },
  // No defaults yet; the form sets the model.
  setTeamDefaults: { access: {}, defaults: {} },
  renameTeam: { name: "Old name" },
  setTeamRunLimit: { concurrentRuns: null },
  // The form changes the stored address and image.
  updateMcpServer: { url: "http://old" },
  updateEnvironment: { image: "old-image" },
  // No runs are queued or running in the workspace.
  deleteWorkspace: { n: 0 },
  deleteBudget: { b: { scope: "org", amountUsd: 2000, blocks: true }, team: null, provider: null },
  setRetention: { retention: {} },
  setDataSettings: { storeModelCallBodies: false, redaction: {} },
  setAuditStreamEnabled: { config: { kind: "webhook", url: "https://siem.acme.com" } },
  deleteAuditStream: { config: { kind: "webhook", url: "https://siem.acme.com" }, delivered: 3 },
  testAuditStream: { config: { kind: "webhook", url: "https://siem.acme.com" }, secretEnc: null },
  retryStreamFailures: { ids: [ID] },
};

/** For actions that compare two rows of the same table: changes to the row returned by the nth query. */
const QUERY_ROW: Record<string, (n: number) => Record<string, unknown>> = {
  // The stack's own plan version (the 5th lookup) is older than the one being accepted.
  acceptPlanChange: (n) => (n === 4 ? { version: 1 } : {}),
  // A valid repo blueprint, as the last sync stored it.
  runRepoBlueprint: () => ({ problems: [], source: "name: upgrade\nuse: implement\nsteps:\n  - { id: sandbox, kind: provision }\n" }),
};

/** One row that satisfies every lookup the audited actions make. */
const ANY_ROW = {
  id: ID,
  name: "Thing",
  title: "Checkout plan",
  email: "ana@acme.com",
  role: "member",
  organizationId: ID,
  planId: ID,
  sessionId: ID,
  workspaceId: ID,
  version: 2,
  content: "plan",
  repo: "acme/api",
  blueprint: "implement-plan",
  status: "queued",
  createdBy: "u-owner",
  enabled: true,
  image: "img",
  url: "http://x",
  allowedHosts: null,
  description: "",
  basedOn: "member",
  permissions: ["comment"],
  userId: ID,
  lead: false,
};
// A live token that was never rotated, and an account with scopes.
ROW_FOR.rotateServiceAccountToken = { expiresAt: new Date(Date.now() + 30 * 86_400_000), createdAt: new Date(), replacedBy: null, revokedAt: null, workspaceIds: null, scopes: [] };
ROW_FOR.updateServiceAccount = { scopes: [], ownerTeamId: ID };
ROW_FOR.deleteReviewer = { review: { reviewers: ["pci"] }, defaults: {} };
ROW_FOR.createServiceAccountToken = { scopes: ["deployments:write"], ownerTeamId: ID };
// investigateDeploy joins a deploy, its pull request and its run.
ROW_FOR.investigateDeploy = {
  d: { ...ANY_ROW, status: "rolled_back", environment: "production", logUrl: null, updatedAt: new Date(0) },
  pr: { ...ANY_ROW, number: 7, mergeSha: "a".repeat(40) },
  run: { ...ANY_ROW, planVersionId: ID },
};

/** Viewers can take part in threads. */
const VIEWER_CAN = ["branchSuggestions", "approveDevice", "denyDevice", "revokeApiToken", "addComment", "addStrike", "replyToThread", "editComment", "deleteComment", "setThreadResolved", "assignReview", "snoozeReview", "saveReviewSettings"];

describe("server actions", () => {
  it("every exported action is covered by this test", () => {
    const all = [app, people, join, security, account, signIn, inbox, reviews, reviewers, integrations, cli, setup, system, groupMaps, dataActions, streaming, units, policies, serviceAccounts].flatMap((m) => Object.keys(m));
    expect(all.filter((k) => !(k in UNGUARDED)).sort()).toEqual(Object.keys(CALLS).sort());
    expect(Object.keys(UNGUARDED).filter((k) => !all.includes(k))).toEqual([]);
  });

  describe("audit log", () => {
    it("every action says whether it is audited", () => {
      const undecided = Object.keys(CALLS).filter((k) => !(k in AUDITED) && !(k in NOT_AUDITED));
      expect(undecided).toEqual([]);
      expect(Object.keys(AUDITED).filter((k) => k in NOT_AUDITED)).toEqual([]);
    });

    for (const [name, action] of Object.entries(AUDITED)) {
      it(`${name} records ${action}`, async () => {
        as("owner");
        // Those actions find nothing in their "already exists" lookup, then insert and need the returned row.
        const row = { ...ANY_ROW, ...ROW_FOR[name] };
        let n = 0;
        state.rows = NEEDS_EMPTY_LOOKUP.has(name) ? () => (state.writes.length ? [row] : []) : name in QUERY_ROW ? () => [{ ...row, ...QUERY_ROW[name]!(n++) }] : [row];
        expect(await attempt(CALLS[name]!.call)).toBeNull();
        expect(state.audits.map((a) => a.action)).toEqual([action].flat());
      });
    }

    it("warns when a saved fallback is outside a team's Access, and saves it anyway", async () => {
      as("owner");
      const provider = (id: string, name: string) => ({ ...ANY_ROW, id, name, unitId: null, protocol: "openai", models: ["m"], fallbacks: [], prices: {} });
      const B = "00000000-0000-4000-8000-00000000000b";
      state.rows = [provider(ID, "Self-hosted"), provider(B, "Cloud")];
      state.teams = [{ id: "t1", name: "Checkout", access: { models: [ID] } }];
      const r = (await app.updateProviderRouting(ID, form({ fallback: `${B}::m`, prices: "" }))) as { ok: true; data: { warning?: string } };
      expect(data(r).warning).toBe("Routing for Self-hosted saved. Checkout and people outside a team can't use Cloud, so their runs skip that fallback.");
      expect(state.updated).toContainEqual({ fallbacks: [{ providerId: B, model: "m" }], prices: {} });
      // When every team may use the fallback, there is nothing to say.
      state.teams = [{ id: "t1", name: "Checkout", access: { models: [ID, B] } }];
      expect(data((await app.updateProviderRouting(ID, form({ fallback: `${B}::m`, prices: "" }))) as { ok: true; data: { warning?: string } }).warning).toBeUndefined();
    });

    it("signs a new account in when it accepts an invitation, but never an existing one", async () => {
      const { newInvite } = await import("@/lib/invites");
      const { token, mailed } = newInvite();
      // The first query (claiming the invitation) finds it; the second (an account with that email) finds none.
      let n = 0;
      state.rows = () => (n++ === 1 ? [] : [{ ...ANY_ROW, teamIds: [] }]);
      expect(await attempt(() => join.acceptInvite(token, mailed, form({ name: "Nina" })))).toBeNull();
      expect(state.writes).toContain("signed-in");
      state.writes = [];
      state.rows = [{ ...ANY_ROW, status: "active", teamIds: [] }];
      expect(await attempt(() => join.acceptInvite(token, mailed, form({ name: "Nina" })))).toBeNull();
      expect(state.writes).not.toContain("signed-in");
    });

    it("records who joined when an invitation is accepted, without the link", async () => {
      state.rows = [{ ...ANY_ROW, status: "active", teamIds: [] }];
      expect(await attempt(() => join.acceptInvite("secret-token", "", form({ name: "Nina" })))).toBeNull();
      expect(state.audits.map((a) => a.action)).toEqual(["member.joined"]);
      expect(state.audits[0]?.data).toMatchObject({ role: "Member", via: "invitation" });
      expect(JSON.stringify(state.audits)).not.toContain("secret-token");
    });

    it("records nothing when a workspace is saved with the team it already has", async () => {
      as("owner");
      state.rows = [ANY_ROW];
      expect(await attempt(() => app.setWorkspaceTeam(ID, form()))).toBeNull();
      expect(state.audits).toEqual([]);
    });

    it("records nothing when an environment's hosts are saved unchanged", async () => {
      as("owner");
      state.rows = [{ ...ANY_ROW, allowedHosts: ["pypi.org"] }];
      expect(await attempt(CALLS.setEnvironmentHosts!.call)).toBeNull();
      expect(state.audits).toEqual([]);
    });

    it("records an environment's config files by path, never by content, and stores the content encrypted", async () => {
      as("owner");
      vi.stubEnv("GUSTWORK_SECRET_KEY", Buffer.alloc(32, 7).toString("base64"));
      const { encryptSecret } = await import("@gustwork/db");
      // Stored: ~/.npmrc (which the form changes) and ~/.m2/settings.xml (which it leaves out).
      state.rows = [
        { ...ANY_ROW, path: "~/.npmrc", contentEnc: encryptSecret("registry=https://old.internal/\n") },
        { ...ANY_ROW, path: "~/.m2/settings.xml", contentEnc: encryptSecret("<settings/>\n") },
      ];
      const files = form({ filePath: ["~/.npmrc", "~/.config/pip/pip.conf"], fileContent: ["//npm.internal/:_authToken=registry-token-value", "[global]\r\nindex-url = https://pypi.internal/simple"] });
      expect(await attempt(() => app.setEnvironmentFiles(ID, files))).toBeNull();
      expect(state.audits).toEqual([
        expect.objectContaining({
          action: "environment.files_changed",
          changes: [
            { field: "Config files", before: "~/.npmrc, ~/.m2/settings.xml", after: "~/.npmrc, ~/.config/pip/pip.conf" },
            { field: "Contents of ~/.npmrc", before: "Set", after: "Replaced" },
          ],
        }),
      ]);
      expect(JSON.stringify(state.audits)).not.toContain("registry-token-value");
      const saved = state.inserted.flat() as { path: string; contentEnc: string }[];
      expect(saved.map((f) => f.path)).toEqual(["~/.npmrc", "~/.config/pip/pip.conf"]);
      expect(JSON.stringify(saved)).not.toContain("registry-token-value");
      const { decryptSecret } = await import("@gustwork/db");
      expect(saved.map((f) => decryptSecret(f.contentEnc))).toEqual(["//npm.internal/:_authToken=registry-token-value\n", "[global]\nindex-url = https://pypi.internal/simple\n"]);
    });

    it("records which of the ready for review settings changed", async () => {
      as("owner");
      expect(await attempt(() => app.setReadySettings(ID, form({ fixFindings: "on" })))).toBeNull();
      expect(state.audits).toEqual([
        expect.objectContaining({ action: "workspace.ready_changed", changes: [{ field: "Fix blocking findings once before asking for review", before: "Off", after: "On" }] }),
      ]);
    });

    it("writes and records nothing when the config files are saved unchanged, and refuses a path outside the rules", async () => {
      as("owner");
      vi.stubEnv("GUSTWORK_SECRET_KEY", Buffer.alloc(32, 7).toString("base64"));
      const { encryptSecret } = await import("@gustwork/db");
      state.rows = [{ ...ANY_ROW, path: "~/.npmrc", contentEnc: encryptSecret("registry=https://npm.internal/\n") }];
      expect(await attempt(() => app.setEnvironmentFiles(ID, form({ filePath: "~/.npmrc", fileContent: "registry=https://npm.internal/" })))).toBeNull();
      expect(state.audits).toEqual([]);
      expect(state.inserted).toEqual([]);
      expect(await app.setEnvironmentFiles(ID, form({ filePath: "~/../etc/passwd", fileContent: "x" }))).toMatchObject({ ok: false, field: "filePath" });
      expect(state.inserted).toEqual([]);
    });

    it("keeps only the last 4 characters of a provider key", async () => {
      as("owner");
      state.rows = [ANY_ROW];
      vi.stubEnv("GUSTWORK_SECRET_KEY", Buffer.alloc(32, 7).toString("base64"));
      await app.addProvider(form({ apiKey: ["sk", "ant", "api03", "supersecretvalue", "WXYZ"].join("-") }) /* assembled so secret scanners skip it */);
      expect(state.audits[0]?.data?.keyLast4).toBe("WXYZ");
      expect(JSON.stringify(state.audits)).not.toContain("supersecret");
    });
  });

  describe("Test connection (gustwork#403)", () => {
    const api = { baseUrl: "https://api.provider.com/v1", apiKey: "k" };

    it("calls the first model as an agent would, so a server that only lists its models doesn't pass", async () => {
      as("owner");
      expect(data(await app.testProviderConnection(form({ ...api, models: "gpt-5, gpt-5-mini" })))).toEqual({ models: ["m"], message: expect.stringMatching(/^Connected\. gpt-5 answered in /) });
      expect(await setup.testProvider(null, form({ ...api, models: "gpt-5, gpt-5-mini" }))).toMatchObject({ ok: true });
      expect(state.probed).toEqual([{ ...api, model: "gpt-5" }, { ...api, model: "gpt-5" }]);
      const { ModelCallError } = await import("@gustwork/gateway");
      state.probeFails = new ModelCallError(404, '{"detail":"Not Found"}');
      const why = expect.stringMatching(/ has no Responses API at this address \(HTTP 404\), and agents need it\. /);
      expect(await app.testProviderConnection(form(api))).toMatchObject({ ok: false, field: "baseUrl", error: why });
      expect(await setup.testProvider(null, form(api))).toEqual({ ok: false, message: why });
    });

    it("neither tries nor saves a key that no request can carry (gustwork#408)", async () => {
      as("owner");
      const broken = form({ ...api, apiKey: "sk-first-line\n# team key" });
      const said = { ok: false, field: "apiKey", error: expect.stringMatching(/^The API key has a line break or another character in it/) };
      expect(await app.testProviderConnection(broken)).toMatchObject(said);
      expect(await setup.testProvider(null, broken)).toEqual({ ok: false, message: said.error });
      expect(state.probed).toEqual([]);
      expect(await app.addProvider(broken)).toMatchObject(said);
      state.rows = [{ ...ANY_ROW, protocol: "openai", kind: "api", settings: {}, models: ["m"], ...api, apiKeyEnc: null }];
      expect(await app.updateProvider(ID, broken)).toMatchObject(said);
      expect(state.writes).toEqual([]);
    });

    it("only lists the models while none is named", async () => {
      as("owner");
      expect(data(await app.testProviderConnection(form({ ...api, models: "" })))).toEqual({ models: ["m"], message: "" });
      expect(state.probed).toEqual([]);
    });
  });

  describe("stored secrets stay with the server they were saved for", () => {
    const stored = async (secret: string) => {
      vi.stubEnv("GUSTWORK_SECRET_KEY", Buffer.alloc(32, 7).toString("base64"));
      const { encryptSecret } = await import("@gustwork/db");
      return encryptSecret(secret);
    };

    it("Test connection says that a key was saved with another GUSTWORK_SECRET_KEY, on both pages (gustwork#410)", async () => {
      as("owner");
      const old = await stored("stored-key");
      vi.stubEnv("GUSTWORK_SECRET_KEY", Buffer.alloc(32, 9).toString("base64"));
      state.rows = [{ ...ANY_ROW, name: "Anthropic", kind: "api", protocol: "anthropic", settings: {}, baseUrl: "https://api.provider.com/v1", enc: old, apiKeyEnc: old }];
      const why = expect.stringMatching(/^The saved key of Anthropic can't be decrypted with this install's GUSTWORK_SECRET_KEY\. Set the old GUSTWORK_SECRET_KEY as GUSTWORK_SECRET_KEY_PREVIOUS, .*docs\/security\.md, "Rotating keys"/);
      expect(await app.testProviderConnection(form({ providerId: ID, baseUrl: "https://api.provider.com/v1" }))).toMatchObject({ ok: false, error: why });
      expect(await setup.testProvider(null, form({ providerId: ID, models: "m" }))).toEqual({ ok: false, message: why });
      expect([...state.listed, ...state.probed]).toEqual([]);
    });

    it("Test connection never sends a stored key to another server", async () => {
      as("owner");
      state.rows = [{ ...ANY_ROW, kind: "api", settings: {}, baseUrl: "https://api.provider.com/v1", enc: await stored("stored-key") }];
      const moved = await app.testProviderConnection(form({ providerId: ID, baseUrl: "https://attacker.example/v1" }));
      expect(moved).toMatchObject({ ok: false, field: "apiKey" });
      expect([...state.listed, ...state.probed]).toEqual([]);
      // Same server, another path: the stored key is used.
      expect(await app.testProviderConnection(form({ providerId: ID, baseUrl: "https://api.provider.com/v2" }))).toMatchObject({ ok: true });
      // Another server with the key typed again: the typed key is used, never the stored one.
      expect(await app.testProviderConnection(form({ providerId: ID, baseUrl: "https://attacker.example/v1", apiKey: "typed-key" }))).toMatchObject({ ok: true });
      const calls = [
        { baseUrl: "https://api.provider.com/v2", apiKey: "stored-key" },
        { baseUrl: "https://attacker.example/v1", apiKey: "typed-key" },
      ];
      expect(state.listed).toEqual(calls);
      expect(state.probed).toEqual(calls.map((c) => ({ ...c, model: "m" })));
    });

    it("a Vertex AI provider saved for eu or us before gustwork#404 keeps its stored key when it is tested and edited", async () => {
      as("owner");
      const key = await stored('{"type":"service_account"}');
      state.rows = [{ ...ANY_ROW, kind: "vertex", protocol: "anthropic", settings: { region: "eu", project: "acme-prod", auth: "key" }, models: ["claude-sonnet-5-5"], baseUrl: "https://eu-aiplatform.googleapis.com", enc: key, apiKeyEnc: key }];
      const vertex = { kind: "vertex", protocol: "anthropic", baseUrl: "", region: "eu", project: "acme-prod", auth: "key", models: "claude-sonnet-5-5" };
      expect(await app.testProviderConnection(form({ ...vertex, providerId: ID }))).toMatchObject({ ok: true });
      expect(state.probed).toEqual([{ baseUrl: "https://aiplatform.eu.rep.googleapis.com", apiKey: '{"type":"service_account"}', model: "claude-sonnet-5-5" }]);
      expect(await app.updateProvider(ID, form(vertex))).toMatchObject({ ok: true });
      expect(state.updated).toContainEqual(expect.objectContaining({ baseUrl: "https://aiplatform.eu.rep.googleapis.com" }));
    });

    it("Test connection calls the endpoint a configuration file gave a cloud provider, as runs do, until the region changes", async () => {
      as("owner");
      const endpoint = "https://vpce-0a1b2c.bedrock-runtime.us-east-1.vpce.amazonaws.com";
      state.rows = [{ ...ANY_ROW, kind: "bedrock", protocol: "anthropic", settings: { region: "us-east-1", auth: "environment" }, models: ["m"], baseUrl: endpoint, enc: null }];
      const bedrock = { providerId: ID, kind: "bedrock", protocol: "", baseUrl: "", auth: "environment" };
      expect(await app.testProviderConnection(form({ ...bedrock, region: "us-east-1" }))).toMatchObject({ ok: true });
      expect(await app.testProviderConnection(form({ ...bedrock, region: "eu-west-1" }))).toMatchObject({ ok: true });
      expect(state.probed.map((c) => c.baseUrl)).toEqual([endpoint, "https://bedrock-runtime.eu-west-1.amazonaws.com"]);
    });

    it("a provider can't move to another server while keeping its stored key", async () => {
      as("owner");
      state.rows = [{ ...ANY_ROW, protocol: "openai", kind: "api", settings: {}, models: ["m"], baseUrl: "https://api.provider.com/v1", apiKeyEnc: await stored("stored-key") }];
      expect(await app.updateProvider(ID, form({ baseUrl: "https://attacker.example/v1" }))).toMatchObject({ ok: false, field: "apiKey" });
      expect(state.writes).toEqual([]);
      for (const fields of <Record<string, string>[]>[{ baseUrl: "https://api.provider.com/v2" }, { baseUrl: "https://attacker.example/v1", apiKey: "typed-key" }, { baseUrl: "https://attacker.example/v1", clearKey: "on" }]) {
        expect(await app.updateProvider(ID, form(fields))).toMatchObject({ ok: true });
      }
    });

    it("a provider's stored secret stays with its type, and a cloud provider says where its credentials come from", async () => {
      as("owner");
      const bedrock = { kind: "bedrock", protocol: "", baseUrl: "", region: "us-east-1", models: "us.anthropic.claude-sonnet-5-5-v1:0" };
      state.rows = [{ ...ANY_ROW, protocol: "anthropic", kind: "api", settings: {}, models: ["m"], baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com", apiKeyEnc: await stored("sk-ant-stored") }];
      // An Anthropic key is not quietly reused as an AWS secret access key.
      expect(await app.updateProvider(ID, form({ ...bedrock, auth: "key", accessKeyId: "AKIAIOSFODNN7EXAMPLE" }))).toMatchObject({ ok: false, field: "apiKey" });
      expect(state.writes).toEqual([]);
      // The worker's IAM role needs no secret, and drops the stored one.
      expect(await app.updateProvider(ID, form({ ...bedrock, auth: "environment" }))).toMatchObject({ ok: true });
      expect(await app.addProvider(form({ ...bedrock, auth: "key", accessKeyId: "AKIAIOSFODNN7EXAMPLE" }))).toMatchObject({ ok: false, field: "apiKey" });
      expect(await app.addProvider(form({ ...bedrock, auth: "key", accessKeyId: "AKIAIOSFODNN7EXAMPLE", apiKey: "secret" }))).toMatchObject({ ok: true });
      expect(await app.addProvider(form({ ...bedrock, region: "" }))).toMatchObject({ ok: false, field: "region" });
      // Credentials are only ever sent to the cloud's own addresses.
      expect(await app.addProvider(form({ kind: "azure_openai", protocol: "", baseUrl: "https://attacker.example", auth: "key", apiKey: "k" }))).toMatchObject({ ok: false, field: "baseUrl" });
    });

    it("hosted: a cloud provider can't use the worker's identity", async () => {
      as("owner");
      const bedrock = { kind: "bedrock", protocol: "", baseUrl: "", region: "us-east-1", models: "m" };
      await hosted(async () => {
        expect(await app.addProvider(form({ ...bedrock, auth: "environment" }))).toMatchObject({ ok: false, field: "auth" });
        // With a key of its own it gets past that check (sealing the key needs more of a hosted install than this test has).
        expect(await app.addProvider(form({ ...bedrock, auth: "key", accessKeyId: "AKIAIOSFODNN7EXAMPLE", apiKey: "secret" }))).not.toMatchObject({ field: "auth" });
      });
    });

    it("a tool server can't move to another server while keeping its stored credential", async () => {
      as("owner");
      state.rows = [{ ...ANY_ROW, url: "https://mcp.vendor.com/sse", authorizationEnc: await stored("Bearer stored") }];
      expect(await app.updateMcpServer(ID, form({ url: "https://attacker.example/sse" }))).toMatchObject({ ok: false, field: "authorization" });
      expect(state.writes).toEqual([]);
      for (const fields of <Record<string, string>[]>[{ url: "https://mcp.vendor.com/other" }, { url: "https://attacker.example/sse", authorization: "Bearer typed" }, { url: "https://attacker.example/sse", clearAuthorization: "on" }]) {
        expect(await app.updateMcpServer(ID, form(fields))).toMatchObject({ ok: true });
      }
    });

    it("a workspace with a queued run is not deleted", async () => {
      as("owner");
      state.rows = [{ ...ANY_ROW, n: 1 }];
      expect(await app.deleteWorkspace(ID)).toMatchObject({ ok: false, error: expect.stringContaining("still queued or running") });
      expect(state.writes).not.toContain("delete");
      expect(state.audits).toEqual([]);
    });

    describe("retention, deleting a session and legal holds (gustwork#223)", () => {
      const HOLD = { id: ID, kind: "session" as const, targetId: ID, targetName: "Dispute", reason: "Case 2026-14" };

      it("deletes a session, audited with its title and what went with it", async () => {
        as("owner");
        state.rows = [ANY_ROW];
        expect(await attempt(() => app.deleteSession(ID))).toBeNull();
        expect(state.writes).toContain("delete-session");
        expect(state.audits).toEqual([expect.objectContaining({ action: "session.deleted", target: { type: "session", id: ID, name: "Checkout plan" }, data: expect.objectContaining({ messages: 3, plans: 1, runs: 2 }) })]);
      });

      it("won't delete a session while one of its runs is queued or running", async () => {
        as("owner");
        state.rows = [ANY_ROW];
        state.sessionRuns = 1;
        expect(await app.deleteSession(ID)).toMatchObject({ ok: false, error: expect.stringContaining("A run is still queued or running in this session") });
        expect(state.writes).not.toContain("delete-session");
        expect(state.audits).toEqual([]);
      });

      it("won't delete a held session or workspace, and says why", async () => {
        as("owner");
        state.rows = [{ ...ANY_ROW, n: 0 }];
        state.hold = HOLD;
        expect(await app.deleteSession(ID)).toMatchObject({ ok: false, error: "This session is under the legal hold on the session Dispute (Case 2026-14), so it can't be deleted. An owner can release the hold on Admin → Data." });
        expect(await app.deleteWorkspace(ID)).toMatchObject({ ok: false, error: expect.stringMatching(/^This workspace is under the legal hold on the session Dispute/) });
        expect(state.writes).not.toContain("delete-session");
        expect(state.writes).not.toContain("delete");
        expect(state.audits).toEqual([]);
      });

      it("says only that there is a hold to someone who can't place one, who may be the person on hold (gustwork#417)", async () => {
        as("admin");
        state.rows = [{ ...ANY_ROW, n: 0 }];
        state.hold = HOLD;
        expect(await app.deleteSession(ID)).toMatchObject({ ok: false, error: "This session is under a legal hold, so it can't be deleted. An owner can release the hold on Admin → Data." });
        expect(await app.deleteWorkspace(ID)).toMatchObject({ ok: false, error: "This workspace is under a legal hold, so it can't be deleted. An owner can release the hold on Admin → Data." });
        expect(state.writes).not.toContain("delete-session");
        expect(state.writes).not.toContain("delete");
      });

      it("refuses a workspace period longer than the organization's unless it allows longer ones", async () => {
        as("owner");
        state.rows = [{ ...ANY_ROW, retention: { messages: 30 }, longer: false }];
        expect(await app.setWorkspaceRetention(ID, form({ messages: "90" }))).toMatchObject({ ok: false, field: "messages", error: expect.stringContaining("the organization keeps them 30 days") });
        expect(state.writes).toEqual([]);
        expect(await app.setWorkspaceRetention(ID, form({ messages: "7" }))).toMatchObject({ ok: true });
        expect(state.updated).toContainEqual({ retention: { messages: 7 } });
        state.rows = [{ ...ANY_ROW, retention: { messages: 30 }, longer: true }];
        expect(await app.setWorkspaceRetention(ID, form({ messages: "90" }))).toMatchObject({ ok: true });
      });

      it("needs a reason for a legal hold", async () => {
        as("owner");
        state.rows = [ANY_ROW];
        expect(await dataActions.placeLegalHold(form({ kind: "person", reason: "  " }))).toMatchObject({ ok: false, field: "reason" });
        expect(await dataActions.placeLegalHold(form({ kind: "everything", reason: "x" }))).toMatchObject({ ok: false, field: "kind" });
        expect(state.writes).toEqual([]);
        expect(await dataActions.placeLegalHold(form({ kind: "session", session: `https://gustwork.acme.com/w/${ID}/s/${ID}`, reason: "Case 2026-14" }))).toMatchObject({ ok: true });
        expect(state.audits).toEqual([expect.objectContaining({ action: "legal_hold.placed", data: expect.objectContaining({ kind: "session", reason: "Case 2026-14" }) })]);
      });
    });
  });

  describe("team access and budgets (#16)", () => {
    /** Every action that starts a run, and the row its lookups need to get as far as the check. */
    const STARTS_RUNS: Record<string, Record<string, unknown>> = {
      startSession: {},
      sendMessage: {},
      askAboutPassage: {},
      answerQuestion: { kind: "question", runId: ID, meta: {}, blueprint: "research", branch: null, providerId: ID, model: "m", inputs: {} },
      revisePlan: { kind: "comment", parentId: null, resolved: true },
      handOff: { status: "failed", requiredApprovals: 0 },
      retryStackStep: { blueprint: "implement-stack", branch: "gustwork/x", status: "failed", state: "failed", providerId: ID, model: "m" },
      acceptPlanChange: ROW_FOR.acceptPlanChange!,
      reviewPullRequest: {},
    };

    it("saves only an automatic review model the workspace's team may use", async () => {
      as("owner");
      state.models = ["p-1::small"];
      expect(await attempt(() => app.setAutoReview(ID, form({ autoReview: "all", model: "p-2::other" })))).toBeInstanceOf(ForbiddenError);
      expect(state.writes).toEqual([]);
      expect(await attempt(() => app.setAutoReview(ID, form({ autoReview: "all", model: "p-1::small" })))).toBeNull();
      expect(state.writes).toContain("update");
    });

    it("takes a model agents can't run on where only reviewers run (gustwork#403)", async () => {
      as("owner");
      await attempt(() => app.setAutoReview(ID, form({ autoReview: "all", model: "" })));
      await attempt(() => app.reviewPullRequest(ID, form({ prNumber: "7" })));
      await attempt(() => reviewers.startEval("correctness", form(EVAL_FIELDS)));
      expect(state.uses).toEqual(["review", "review", "review"]);
    });

    it("refuses an amount the database can't hold with a message on the field (gustwork#197)", async () => {
      as("owner");
      expect(await app.setRunBudget(form({ runBudgetUsd: "3000000000" }))).toMatchObject({ ok: false, field: "runBudgetUsd", error: expect.stringContaining("at most $2,147,483,647") });
      expect(await setup.setMonthlyBudget(form({ amount: "3000000000" }))).toMatchObject({ ok: false, field: "amount", error: expect.stringContaining("at most $2,147,483,647") });
      expect(state.writes).toEqual([]);
    });

    it("saves a CI fix cap only from 0 to the most the settings offer", async () => {
      as("owner");
      expect(await app.setCiSettings(ID, form({ maxFixes: "-1" }))).toMatchObject({ ok: false, field: "maxFixes" });
      expect(await app.setCiSettings(ID, form({ maxFixes: "1.5" }))).toMatchObject({ ok: false, field: "maxFixes" });
      expect(await app.setCiSettings(ID, form({ maxFixes: "99" }))).toMatchObject({ ok: false, field: "maxFixes" });
      expect(state.writes).toEqual([]);
      expect(await attempt(() => app.setCiSettings(ID, form({ maxFixes: "none" })))).toBeNull();
      expect(state.writes).toContain("update");
    });

    it("saves a review threshold and comment cap only inside their limits (gustwork#211)", async () => {
      as("owner");
      expect(await app.updateReviewSettings(ID, form({ minSeverity: "loud", maxComments: "10" }))).toMatchObject({ ok: false, field: "minSeverity" });
      for (const maxComments of ["-1", "1.5", "41", "many"]) {
        expect(await app.updateReviewSettings(ID, form({ minSeverity: "nit", maxComments }))).toMatchObject({ ok: false, field: "maxComments" });
      }
      expect(state.writes).toEqual([]);
      expect(await attempt(() => app.updateReviewSettings(ID, form({ minSeverity: "blocking", maxComments: "0" })))).toBeNull();
      // A form without the two fields still saves: the workspace keeps what it had.
      expect(await attempt(() => app.updateReviewSettings(ID, form({ requestChanges: "on" })))).toBeNull();
      expect(state.writes).toContain("update");
    });

    it("refuses an ignore list that would ignore every check, under its own field (gustwork#210)", async () => {
      as("owner");
      expect(await app.setCiSettings(ID, form({ maxFixes: "none", ignoreChecks: "coverage/*\n*" }))).toMatchObject({ ok: false, field: "ignoreChecks", error: expect.stringContaining("would ignore every check") });
      expect(await app.setCiSettings(ID, form({ maxFixes: "none", ignoreChecks: "x".repeat(201) }))).toMatchObject({ ok: false, field: "ignoreChecks" });
      expect(state.writes).toEqual([]);
      expect(await attempt(() => app.setCiSettings(ID, form({ maxFixes: "none", ignoreChecks: "coverage/*\n\nPreview Deploy\n" })))).toBeNull();
      expect(state.writes).toContain("update");
    });

    it("saves a restack mode only when it is one of the two (gustwork#205)", async () => {
      as("owner");
      expect(await app.setRestackSettings(ID, form({ mode: "squash" }))).toMatchObject({ ok: false, field: "mode" });
      expect(await app.setRestackSettings(ID, form({}))).toMatchObject({ ok: false, field: "mode" });
      expect(state.writes).toEqual([]);
      expect(await attempt(() => app.setRestackSettings(ID, form({ mode: "merge" })))).toBeNull();
      expect(state.writes).toContain("update");
    });

    it("saves who can start work from GitHub issues only as one of the two, or the organization's setting (gustwork#225)", async () => {
      as("owner");
      expect(await app.setIssueStarters(ID, form({ starters: "everyone" }))).toMatchObject({ ok: false, field: "starters" });
      expect(state.writes).toEqual([]);
      expect(await attempt(() => app.setIssueStarters(ID, form({ starters: "linked" })))).toBeNull();
      expect(await attempt(() => app.setIssueStarters(ID, form({ starters: "" })))).toBeNull();
      expect(state.writes).toContain("update");
    });

    it("refuses a linked account where nobody can link one, for a workspace and for the organization (gustwork#225)", async () => {
      as("owner");
      // Hosted, or a GitHub App without a client secret: the page disables the choice, and a posted form is refused too.
      state.canLink = false;
      state.rows = [{ ...ANY_ROW, policy: {} }];
      expect(await app.setIssueStarters(ID, form({ starters: "linked" }))).toMatchObject({ ok: false, field: "starters", error: expect.stringContaining("Nobody can link a GitHub account") });
      expect(await policies.setOrganizationPolicy(form({ issueStarters: "linked" }))).toMatchObject({ ok: false, field: "issueStarters", error: expect.stringContaining("Nobody can link a GitHub account") });
      expect(state.writes).toEqual([]);
      // The looser choice still saves.
      expect(await attempt(() => app.setIssueStarters(ID, form({ starters: "host" })))).toBeNull();
      expect(await attempt(() => policies.setOrganizationPolicy(form({ issueStarters: "host" })))).toBeNull();
    });

    it("saves a workspace's directories only when each is a plain directory in the repository", async () => {
      as("owner");
      expect(await app.setCheckoutSettings(ID, form({ paths: "services/payments\n../other" }))).toMatchObject({ ok: false, field: "paths" });
      expect(await app.setCheckoutSettings(ID, form({ paths: "/abs" }))).toMatchObject({ ok: false, field: "paths" });
      expect(await app.setCheckoutSettings(ID, form({ paths: "services/*" }))).toMatchObject({ ok: false, field: "paths" });
      expect(state.writes).toEqual([]);
      expect(await attempt(() => app.setCheckoutSettings(ID, form({ paths: "services/payments/\nlibs/shared", partial: "on" })))).toBeNull();
      expect(state.writes).toContain("update");
    });

    it("saves a workspace's submodule repositories only as repository names on the code host (gustwork#208)", async () => {
      as("owner");
      expect(await app.setCheckoutSettings(ID, form({ submodules: "https://github.com/acme/lib" }))).toMatchObject({ ok: false, field: "submodules" });
      expect(await app.setCheckoutSettings(ID, form({ submodules: "acme/lib\nacme/../secrets" }))).toMatchObject({ ok: false, field: "submodules" });
      expect(await app.setCheckoutSettings(ID, form({ submodules: "lib" }))).toMatchObject({ ok: false, field: "submodules" });
      expect(state.writes).toEqual([]);
      expect(await attempt(() => app.setCheckoutSettings(ID, form({ submodules: "acme/lib\nacme/shared.git", partial: "on" })))).toBeNull();
      expect(state.writes).toContain("update");
    });

    it("links only workspaces on another repository, and takes a fork that isn't the repository itself (gustwork#213)", async () => {
      as("owner");
      const linked = (...ids: string[]) => {
        const fd = new FormData();
        for (const id of ids) fd.append("linked", id);
        return fd;
      };
      expect(await app.setRepositorySettings(ID, linked("ws-api-2"))).toMatchObject({ ok: false, field: "linked" });
      // A workspace on another code host (gustwork#212): its pull requests can't be linked through this one's connection.
      expect(await app.setRepositorySettings(ID, linked("ws-client", "ws-mobile"))).toEqual({
        ok: false,
        field: "linked",
        error: "Mobile (acme/mobile) is on GitLab, and this workspace on GitHub. Link workspaces on the same code host: one change can't span two yet.",
      });
      expect(await app.setRepositorySettings(ID, form({ fork: "acme/api" }))).toMatchObject({ ok: false, field: "fork" });
      expect(await app.setRepositorySettings(ID, form({ fork: "not a repo" }))).toMatchObject({ ok: false, field: "fork" });
      expect(state.writes).toEqual([]);
      // A workspace this person can't open is not linked by naming its id.
      const fd = linked("ws-client", "ws-hidden");
      fd.set("fork", "gustwork-bot/api");
      expect(await attempt(() => app.setRepositorySettings(ID, fd))).toBeNull();
      expect(state.writes).toContain("update");
    });

    it("saves a commit author only with both a name and a valid email, and seals a new signing key", async () => {
      as("owner");
      expect(await app.setCommitSettings(ID, form({ authorName: "acme-bot", authorEmail: "" }))).toMatchObject({ ok: false, field: "authorEmail" });
      expect(await app.setCommitSettings(ID, form({ authorName: "acme-bot", authorEmail: "not an email" }))).toMatchObject({ ok: false, field: "authorEmail" });
      expect(state.writes).toEqual([]);
      vi.stubEnv("GUSTWORK_SECRET_KEY", Buffer.alloc(32, 7).toString("base64"));
      expect(await attempt(() => app.createCommitSigningKey(ID))).toBeNull();
      expect(JSON.stringify(state.audits)).not.toContain("PRIVATE KEY");
      expect(state.audits[0]?.data?.fingerprint).toMatch(/^SHA256:/);
    });

    it("covers every action that inserts a run", () => {
      // NOT_AUDITED and AUDITED name the actions; these are the ones that queue work for an agent.
      expect(Object.keys(STARTS_RUNS).every((k) => k in CALLS)).toBe(true);
    });

    for (const [name, row] of Object.entries(STARTS_RUNS)) {
      it(`${name} asks the access and budget check before writing anything, and stops when it refuses`, async () => {
        as("owner");
        let n = 0;
        state.rows = name in QUERY_ROW ? () => [{ ...ANY_ROW, ...row, ...QUERY_ROW[name]!(n++) }] : [{ ...ANY_ROW, ...row }];
        state.refuse = "Payments has used 100% of its $2,000 December budget.";
        const err = await attempt(CALLS[name]!.call);
        expect(err).toBeInstanceOf(ForbiddenError);
        expect(err?.message).toContain("Payments");
        expect(state.writesBeforeCheck).toEqual([]);
        expect(state.writes).toEqual([]);
      });
    }

    it("a requested review runs in the default environment (gustwork#323)", async () => {
      as("owner");
      state.rows = [{ ...ANY_ROW }];
      await attempt(() => app.reviewPullRequest(ID, form({ prNumber: "7" })));
      expect(state.inserted.find((v) => (v as { blueprint?: string }).blueprint)).toMatchObject({ blueprint: "review-pr", environmentId: "env-default" });
    });

    it("changing a team's access needs Manage models, environments and tools together", async () => {
      as("owner");
      state.actor = { ...state.actor, role: resolveRole("r", [{ id: "r", name: "Model admin", description: "", basedOn: "member", permissions: ["manage_models", "manage_members"] }]) };
      state.rows = [{ ...ANY_ROW, access: {} }];
      expect((await attempt(CALLS.setTeamAccess!.call))?.message).toMatch(/can't manage environments/);
      expect(state.writes).toEqual([]);
    });

    it("a Member can see usage but not create budgets", async () => {
      as("member");
      expect((await attempt(CALLS.createBudget!.call))?.message).toBe("Members can't manage budgets.");
    });

    it("keeps a budget's Slack webhook out of the audit log", async () => {
      as("owner");
      state.rows = [ANY_ROW];
      vi.stubEnv("GUSTWORK_SECRET_KEY", Buffer.alloc(32, 7).toString("base64"));
      const hook = ["https://hooks.slack.com/services", "T000", "B000", "supersecrettoken"].join("/");
      expect(await attempt(() => app.createBudget(form({ scope: "org", amount: "500", slackWebhook: hook })))).toBeNull();
      expect(state.audits[0]?.data?.slackWebhook).toBe(true);
      expect(JSON.stringify(state.audits)).not.toContain("supersecret");
    });

    it("refuses a webhook that isn't Slack's", async () => {
      as("owner");
      expect((await attempt(() => app.createBudget(form({ scope: "org", amount: "500", slackWebhook: "https://attacker.example/hook" }))))?.message).toMatch(/hooks\.slack\.com/);
    });
  });

  describe("a Viewer", () => {
    for (const [name, { call }] of Object.entries(CALLS)) {
      if (VIEWER_CAN.includes(name)) continue;
      it(`is refused ${name} before anything is written`, async () => {
        as("viewer");
        const err = await attempt(call);
        expect(err).toBeInstanceOf(ForbiddenError);
        expect(state.writes).toEqual([]);
      });
    }

    it("can't take part in review with a role that can't comment", async () => {
      as("viewer");
      state.actor = { ...state.actor, role: resolveRole("r", [{ id: "r", name: "Auditor", description: "", basedOn: "viewer", permissions: ["view_workspaces"] }]) };
      for (const name of ["assignReview", "snoozeReview", "saveReviewSettings"]) expect(await attempt(CALLS[name]!.call)).toBeInstanceOf(ForbiddenError);
      expect(state.writes).toEqual([]);
    });

    it("asks the worker to mark a draft ready, and refuses one that is ready, merged or closed already", async () => {
      as("owner");
      state.rows = [{ ...ANY_ROW, state: "open", draft: false }];
      expect(await reviews.markReadyForReview(ID)).toMatchObject({ ok: false, error: expect.stringContaining("already ready for review") });
      state.rows = [{ ...ANY_ROW, state: "merged", draft: true }];
      expect(await reviews.markReadyForReview(ID)).toMatchObject({ ok: false, error: expect.stringContaining("nothing to mark ready") });
      expect(state.writes).toEqual([]);
      // A draft: who asked is noted on the PR, and the worker is asked. Its answer here: the host refused.
      state.rows = [{ ...ANY_ROW, state: "open", draft: true, readyRequestedAt: null, readyError: "Resource not accessible by integration" }];
      expect(await reviews.markReadyForReview(ID)).toMatchObject({ ok: false, error: expect.stringContaining("didn't mark it ready: Resource not accessible by integration") });
      expect(state.writes).toEqual(["update", "enqueue"]);
      // And when the host did it.
      state.rows = [{ ...ANY_ROW, state: "open", draft: true, readyRequestedAt: null, readyError: null }];
      expect(await reviews.markReadyForReview(ID)).toEqual({ ok: true, data: { pending: false } });
    });

    it("can snooze only a review that waits on them", async () => {
      as("viewer");
      state.rows = [{ ...ANY_ROW, reviewerId: "u-someone-else" }];
      expect(await attempt(CALLS.snoozeReview!.call)).toBeInstanceOf(Error);
      expect(state.writes).toEqual([]);
      state.rows = [{ ...ANY_ROW, reviewerId: "u-viewer" }];
      expect(await attempt(CALLS.snoozeReview!.call)).toBeNull();
      expect(state.writes).toEqual(["update"]);
    });

    it("can comment", async () => {
      as("viewer");
      expect(await attempt(CALLS.addComment!.call)).toBeNull();
      expect(state.writes).toEqual(["insert"]);
    });

    it("can't edit or delete someone else's comment", async () => {
      as("viewer");
      state.rows = [{ id: ID, authorId: "someone-else", parentId: null, kind: "comment", mentions: [], deletedAt: null }];
      expect((await attempt(CALLS.editComment!.call))?.message).toBe("You can only edit your own comments.");
      expect((await attempt(CALLS.deleteComment!.call))?.message).toBe("You can only delete your own comments.");
      expect(state.writes).toEqual([]);
    });

    it("is told why in plain words", async () => {
      as("viewer");
      expect((await attempt(CALLS.handOff!.call))?.message).toBe("Viewers can't hand off to agents.");
    });
  });

  describe("PR stacks", () => {
    const question = { ...ANY_ROW, kind: "question", runId: ID, meta: {}, inputs: {}, content: "Keep the v1 endpoint?" };
    const stackRun = { blueprint: "implement-stack", branch: "gustwork/x", baseBranch: "main" };

    it("won't answer a stack's question while a newer run is working on that stack", async () => {
      as("owner");
      state.rows = [{ ...question, ...stackRun, status: "running" }];
      expect((await attempt(CALLS.answerQuestion!.call))?.message).toBe("A newer run is working on this stack. Answer once it stops.");
      expect(state.writes).toEqual([]);
    });

    it("answers a stack's question by continuing its newest run, under the row lock", async () => {
      as("owner");
      state.rows = [{ ...question, ...stackRun, status: "needs_human" }];
      expect(await attempt(CALLS.answerQuestion!.call)).toBeNull();
      expect(state.inserted[0]).toMatchObject({ blueprint: "implement-stack", branch: "gustwork/x", inputs: expect.objectContaining({ instructions: expect.stringMatching(/Answer \(from .+\): a/) }) });
      // Claims the question, starts the run with the stack as it stands, records it on the question and saves the answer in one transaction; then tells open pages.
      expect(state.writes).toEqual(["transaction", "update", "insert", "insert", "update", "insert", "enqueue", "execute"]);
    });

    it("sends an answer to a research question through the message queue, never straight into a run", async () => {
      as("owner");
      state.rows = [{ ...question, blueprint: "research", status: "needs_human", model: "m", providerId: ID, inputs: { question: "How do retries work?" } }];
      expect(data(await app.answerQuestion(ID, form()))).toEqual({ ok: true });
      // One insert: the answer, waiting its turn. dispatchQueued starts its run when no other turn is live.
      expect(state.inserted[0]).toMatchObject({
        role: "user",
        status: "queued",
        content: "a",
        meta: { queued: { mode: "research", model: "m", answers: ID, prompt: expect.stringMatching(/^How do retries work\?\n\nThe agent asked: Keep the v1 endpoint\?\nAnswer \(from .+\): a$/) } },
      });
      expect(state.inserted.some((v) => (v as { blueprint?: string }).blueprint)).toBe(false);
    });

    it("doesn't send a second answer: it says who answered first and writes nothing", async () => {
      as("owner");
      state.rows = [{ ...question, blueprint: "research", status: "needs_human", meta: { answeredById: ID }, name: "Ben" }];
      expect(data(await app.answerQuestion(ID, form()))).toEqual({ ok: false, answeredFirstBy: "Ben" });
      expect(state.writes).toEqual([]);
    });

    it("won't ignore a version of another plan", async () => {
      as("owner");
      let n = 0;
      // The run, then the version being ignored, its plan and session, then the run's own version.
      state.rows = () => [{ ...ANY_ROW, ...stackRun, status: "succeeded", planVersionId: "v1", planId: n++ === 4 ? "other-plan" : ID }];
      expect((await attempt(CALLS.ignorePlanChange!.call))?.message).toBe("That isn't a version of this stack's plan.");
      expect(state.writes).toEqual([]);
    });
  });

  describe("answers that grant something are audited (gustwork#217)", () => {
    const question = { ...ANY_ROW, kind: "question", runId: ID, inputs: {}, branch: null, content: "May I?" };
    const calls = [{ server: "github", tool: "delete_branch", args: '{"token":"ghp_secret"}' }];

    it("approving tool calls records the server and tool of each, never the arguments", async () => {
      as("owner");
      state.rows = [{ ...question, meta: { toolCalls: calls } }];
      expect(await attempt(() => app.answerQuestion(ID, form({ decision: "approve" })))).toBeNull();
      expect(state.audits).toEqual([expect.objectContaining({ action: "run.tool_calls_approved", data: expect.objectContaining({ calls: [{ server: "github", tool: "delete_branch" }], runId: ID }) })]);
      expect(JSON.stringify(state.audits)).not.toContain("ghp_secret");
    });

    it("approving a research run's tool calls is recorded too, with the queued answer", async () => {
      as("owner");
      state.rows = [{ ...question, blueprint: "research", model: "m", providerId: ID, meta: { toolCalls: calls } }];
      expect(await attempt(() => app.answerQuestion(ID, form({ decision: "approve" })))).toBeNull();
      expect(state.audits.map((a) => a.action)).toEqual(["run.tool_calls_approved"]);
    });

    it("an answer that continues an implementation is recorded as run.continued", async () => {
      as("owner");
      state.rows = [{ ...question, meta: {} }];
      expect(await attempt(CALLS.answerQuestion!.call)).toBeNull();
      expect(state.audits.map((a) => a.action)).toEqual(["run.continued"]);
    });

    it("a plain answer to a research question stays on the session timeline", async () => {
      as("owner");
      state.rows = [{ ...question, blueprint: "research", model: "m", providerId: ID, meta: {} }];
      expect(await attempt(CALLS.answerQuestion!.call)).toBeNull();
      expect(state.audits).toEqual([]);
    });

    it("an answer that lost the race records nothing", async () => {
      as("owner");
      state.rows = [{ ...question, meta: { toolCalls: calls, answeredById: ID }, name: "Ben" }];
      expect(await attempt(() => app.answerQuestion(ID, form({ decision: "approve" })))).toBeNull();
      expect(state.audits).toEqual([]);
    });

    it("retrying a step and choosing after a closed pull request say which step, and the run they started", async () => {
      as("owner");
      state.rows = [{ ...ANY_ROW, ...ROW_FOR.retryStackStep }];
      expect(await attempt(CALLS.retryStackStep!.call)).toBeNull();
      state.rows = [{ ...ANY_ROW, ...ROW_FOR.chooseAfterClose }];
      expect(await attempt(CALLS.chooseAfterClose!.call)).toBeNull();
      expect(state.audits).toEqual([
        expect.objectContaining({ action: "run.retried", data: expect.objectContaining({ position: 2, restack: false, runId: ID }) }),
        expect.objectContaining({ action: "stack.after_close_chosen", data: expect.objectContaining({ position: 2, choice: "drop", runId: ID }) }),
      ]);
    });

    it("refuses a guest team at the View level every stack action, restacks included (gustwork#221)", async () => {
      as("member");
      state.workspaceTeam = "owner-team";
      state.actor = { ...state.actor, teams: [GUEST_TEAM] };
      const restack = { ...ANY_ROW, ...ROW_FOR.retryStackStep, state: "needs_restack" };
      for (const [name, call] of [
        ["retryStackStep", CALLS.retryStackStep!.call],
        ["chooseAfterClose", CALLS.chooseAfterClose!.call],
        ["acceptPlanChange", () => app.acceptPlanChange(ID, ID)],
        ["ignorePlanChange", () => app.ignorePlanChange(ID, ID)],
      ] as const) {
        state.rows = [name === "chooseAfterClose" ? { ...ANY_ROW, ...ROW_FOR.chooseAfterClose } : restack];
        state.writes = [];
        const err = await attempt(call);
        expect(err, name).toBeInstanceOf(ForbiddenError);
        expect(err?.message, name).toMatch(/guest here with View access/);
        expect(state.writes, name).toEqual([]);
      }
      expect(state.audits).toEqual([]);

      // At Plan and hand off, the same person may.
      state.guests = [{ teamId: GUEST_TEAM, teamName: "Guests", level: "hand_off", paths: [] }];
      state.rows = [{ ...ANY_ROW, ...ROW_FOR.chooseAfterClose }];
      expect(await attempt(CALLS.chooseAfterClose!.call)).toBeNull();
    });
  });

  describe("mentions", () => {
    const comment = { ...ANY_ROW, id: ID, planVersionId: ID, parentId: null, authorId: "u-member", body: "a comment", mentions: [], resolved: false, anchor: "anchored" };

    it("notify people who can open the workspace", async () => {
      as("member");
      state.audience = [{ id: "ana", name: "Ana Ruiz" }];
      state.rows = [comment];
      expect(await attempt(() => app.addComment(ID, "quote", "@Ana Ruiz keep the v1 endpoint?"))).toBeNull();
      expect(state.notified).toEqual([expect.objectContaining({ event: "mention", to: ["ana"], workspaceId: "ws" })]);
    });

    it("never notify someone outside the workspace", async () => {
      as("member");
      state.audience = [{ id: "ana", name: "Ana Ruiz" }];
      state.rows = [comment];
      expect(await attempt(() => app.addComment(ID, "quote", "@Lee Outsider keep the v1 endpoint?"))).toBeNull();
      expect(state.inserted).toHaveLength(1);
      expect(state.notified).toEqual([]);
      expect(state.inserted[0]).toMatchObject({ mentions: [] });
    });

    it("don't notify a thread's author who has lost access about a reply", async () => {
      as("member");
      state.audience = [{ id: "u-member", name: "member" }];
      state.rows = [{ ...comment, authorId: "former-member" }];
      expect(await attempt(() => app.replyToThread(ID, "Batched it."))).toBeNull();
      expect(state.inserted).toHaveLength(1);
      expect(state.notified).toEqual([]);
    });
  });

  describe("notifications", () => {
    it("a review request tells each reviewer it needs them", async () => {
      as("owner");
      state.rows = [{ ...ANY_ROW, ...ROW_FOR.requestReview }];
      expect(await attempt(CALLS.requestReview!.call)).toBeNull();
      expect(state.notified).toEqual([expect.objectContaining({ event: "review_requested", to: [ID], workspaceId: "ws" })]);
    });

    it("an approval or a change request tells the version's author", async () => {
      as("owner");
      state.rows = [{ ...ANY_ROW, createdBy: "u-author" }];
      expect(await attempt(CALLS.approvePlanVersion!.call)).toBeNull();
      expect(await attempt(() => app.requestChanges(ID, form({ body: "Split step 3" })))).toBeNull();
      expect(state.notified.map((n) => [n.event, n.to, n.latest])).toEqual([
        ["plan_reviewed", ["u-author"], "owner approved Version 2"],
        ["plan_reviewed", ["u-author"], "owner requested changes to Version 2"],
      ]);
    });

    it("a new thread or strike tells the version's author, if they can open the workspace", async () => {
      as("member");
      state.audience = [{ id: "u-author", name: "Ana Ruiz" }];
      state.rows = [{ ...ANY_ROW, kind: "strike", quote: "q", body: "", createdBy: "u-author" }];
      expect(await attempt(CALLS.addStrike!.call)).toBeNull();
      expect(state.notified).toEqual([expect.objectContaining({ event: "plan_comment", to: ["u-author"] })]);
      state.notified = [];
      state.audience = [];
      expect(await attempt(CALLS.addStrike!.call)).toBeNull();
      expect(state.notified).toEqual([]);
    });
  });

  describe("a Member", () => {
    for (const [name, { call, settings }] of Object.entries(CALLS)) {
      if (!settings) continue;
      it(`can't change settings: ${name}`, async () => {
        as("member");
        expect(await attempt(call)).toBeInstanceOf(ForbiddenError);
        expect(state.writes).toEqual([]);
      });
    }

    it("can't write a plan when only asking is allowed by a custom role", async () => {
      state.actor = { ...state.actor, role: resolveRole("r", [{ id: "r", name: "Researcher", description: "", basedOn: "viewer", permissions: ["start_sessions"] }]) };
      expect(await attempt(() => app.startSession(ID, form({ mode: "plan" })))).toBeInstanceOf(ForbiddenError);
      expect(await attempt(() => app.startSession(ID, form({ mode: "research" })))).not.toBeInstanceOf(ForbiddenError);
    });
  });

  describe("a team lead", () => {
    const lead = () => {
      as("member");
      state.actor = { ...state.actor, teams: ["t1"], leads: ["t1"] };
    };
    it("can't invite people without choosing one of their teams", async () => {
      lead();
      expect(await attempt(() => people.createInvites(form()))).toBeInstanceOf(ForbiddenError);
      expect(state.writes).toEqual([]);
    });
    it("can't manage the shared invite link or roles", async () => {
      lead();
      expect(await attempt(CALLS.setInviteLink!.call)).toBeInstanceOf(ForbiddenError);
      expect(await attempt(CALLS.changeMemberRole!.call)).toBeInstanceOf(ForbiddenError);
      expect(state.writes).toEqual([]);
    });
  });

  /*
   * HALL-78 (docs/business-units.md): a business unit's admin manages what their unit owns and
   * nothing else. Every lookup below finds one row, owned by the unit and team called ID; the
   * admin is either that unit's or another's.
   */
  describe("a business unit admin", () => {
    const OTHER = "00000000-0000-4000-8000-000000000002";
    const adminOf = (unit: string) => {
      as("member");
      state.actor = { ...state.actor, adminOf: [unit], adminTeams: [unit] };
    };
    /** A team budget of the unit's, where the stored one in ROW_FOR is the organization's. */
    const UNIT_ROW: Record<string, Record<string, unknown>> = { deleteBudget: { b: { scope: "team", teamId: ID, amountUsd: 500, blocks: true }, team: "Thing", teamUnit: ID } };
    const rowsOwnedByUnit = (name: string) => {
      const row = { ...ANY_ROW, ...ROW_FOR[name], unitId: ID, teamId: ID, ...UNIT_ROW[name] };
      state.workspaceTeam = ID;
      // A new team: its unit is found, then no team with that name, then the inserted row.
      let n = 0;
      state.rows = name === "createTeam" ? () => (n++ === 1 ? [] : [row]) : NEEDS_EMPTY_LOOKUP.has(name) ? () => (state.writes.length ? [row] : []) : [row];
    };
    /** Adding something names its owner in the form; the rest find theirs in the row. */
    const IN_UNIT: Record<string, Call> = {
      createWorkspace: () => app.createWorkspace(form({ teamId: ID })),
      repoDefaultBranch: () => app.repoDefaultBranch("acme/api", ID),
      addProvider: () => app.addProvider(form({ unitId: ID })),
      addMcpServer: () => app.addMcpServer(form({ unitId: ID })),
      addEnvironment: () => app.addEnvironment(form({ unitId: ID })),
      createTeam: () => people.createTeam(form({ unitId: ID })),
      createBudget: () => app.createBudget(form({ scope: "team", teamId: ID, amount: "500" })),
      createReviewer: () => reviewers.createReviewer(form({ unitId: ID, name: "pci-checks", prompt: "Check card data." })),
      testProviderConnection: () => app.testProviderConnection(form({ unitId: ID })),
      // Its workspace moves to another team of the unit; without one it would become the organization's.
      deleteTeam: () => people.deleteTeam(ID, form({ [`ws:${ID}`]: OTHER })),
      // A guest team of the unit's own (gustwork#221); another unit's team is refused.
      updateWorkspaceGuest: () => ((state.guests = [{ teamId: ID, teamName: "Guests", level: "view", paths: [] }]), app.updateWorkspaceGuest(ID, ID, form({ level: "hand_off" }))),
      removeWorkspaceGuest: () => ((state.guests = [{ teamId: ID, teamName: "Guests", level: "view", paths: [] }]), app.removeWorkspaceGuest(ID, ID)),
      // gustwork#222: into the unit's team, as Viewer.
      createInvites: () => people.createInvites(form({ emails: "new@acme.com", teams: ID, role: "viewer" })),
      changeMemberRole: () => people.changeMemberRole(ID, form({ role: "viewer" })),
    };
    /** What the organization keeps: no unit admin may do these, in their own unit or anywhere. */
    const ORGANIZATION_ONLY = new Set<string>([
      // The unit itself, what the organization shares with it, the default environment and the policies.
      "confirmSecretKeySaved", "setDefaultEnvironment", "setUnitAccess", "addUnitRepository", "removeUnitRepository", "setUnitRepoSharing", "setOrganizationPolicy", "createUnit", "updateUnit", "deleteUnit", "addUnitAdmin", "removeUnitAdmin", "setTeamUnit", "addTeamToUnit",
      // People, invitations and roles.
      // Inviting into the unit's teams, their roles and taking people out of the unit are the unit's (gustwork#222).
      "setMemberTeams", "removeMember", "restoreMember", "transferOwnership", "setInviteLink", "resetInviteLink", "decideJoinRequest", "createRole", "updateRole", "deleteRole", "signOutEverywhere", "revokeMemberApiToken",
      // Service accounts (business unit admins may get them later).
      "createServiceAccount", "updateServiceAccount", "setServiceAccountEnabled", "deleteServiceAccount", "createServiceAccountToken", "rotateServiceAccountToken", "revokeServiceAccountToken",
      // The setup checklist.
      "skipSetupStep", "reopenSetupStep", "setPlanApprovals", "setMonthlyBudget", "setSetupHidden", "testProvider",
      // The organization's cap per run (gustwork#197).
      "setRunBudget",
      // Closing and reopening a month freezes or unfreezes the whole organization's chargeback (gustwork#224).
      "closeChargebackMonth",
      "reopenChargebackMonth",
      // Sign-in.
      "addOidcProvider", "updateGroupSettings", "setDomainRole", "removeDomainRole", "addGroupMapping", "removeGroupMapping", "setOidcProviderEnabled", "deleteOidcProvider", "setSessionLength", "setGustworkUrl", "setSessionMaxDays", "setDeprovisionRuns", "setLegacyTokensUntil", "addSamlProvider", "refreshSamlMetadata", "addDomain", "checkDomain", "removeDomain", "setRequireSso", "createScimToken", "revokeScimToken", "saveEmailSettings", "removeEmailSettings", "sendTestEmail",
      // Reviewers and their evals.
      "createReviewerVersion", "promoteReviewer", "createEvalSet", "deleteEvalSet", "addEvalCases", "removeEvalCase", "reimportEvalCase", "setCulprit", "startEval", "labelComment",
      // Integrations.
      "mapSlackChannel", "unmapSlackChannel", "mapTrackerProject", "unmapTrackerProject", "disconnectGitHub", "addGitHubWebhook", "disconnectGitLab", "disconnectBitbucket", "disconnectAzureDevOps", "releaseGitHubInstallation",
      // System, data and the audit log.
      "runSystemChecks", "setRetention", "setDataSettings", "erasePerson", "setUnitRetention", "placeLegalHold", "releaseLegalHold", "addAuditStream", "setAuditStreamEnabled", "deleteAuditStream", "testAuditStream", "retryStreamFailures",
    ]);

    it("every organization-only action is a settings action", () => {
      expect([...ORGANIZATION_ONLY].filter((k) => !CALLS[k]?.settings)).toEqual([]);
    });

    it("can't add anything to the organization, or to no team", async () => {
      adminOf(ID);
      for (const name of ["createWorkspace", "addProvider", "addMcpServer", "addEnvironment", "createTeam", "createBudget", "testProviderConnection"]) {
        rowsOwnedByUnit(name);
        expect(await attempt(CALLS[name]!.call), name).toBeInstanceOf(ForbiddenError);
      }
      expect(state.writes).toEqual([]);
    });

    it("can't put a workspace or docs source on another unit's repository, or one the organization doesn't share (gustwork#186)", async () => {
      const OTHER_UNIT = "00000000-0000-4000-8000-000000000003";
      const refused = async (call: Call) => {
        const error = await attempt(call);
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(ForbiddenError);
        expect(state.writes).toEqual([]);
        return error!.message;
      };
      adminOf(ID);
      rowsOwnedByUnit("createWorkspace");
      state.teams = [{ id: ID, name: "Checkout", access: {}, unitId: ID, unitAccess: { repos: ["acme/shared-*"] } }];
      state.repoRules = [{ pattern: "acme/risk-*", unitId: OTHER_UNIT }];
      expect(await refused(() => app.createWorkspace(form({ teamId: ID, repo: "acme/risk-engine" })))).toMatch(/^Checkout can't use acme\/risk-engine: it belongs to the .+ business unit\./);
      expect(await refused(() => app.createWorkspace(form({ teamId: ID, repo: "acme/billing" })))).toMatch(/^Checkout can't use acme\/billing: the organization doesn't share it with the .+ business unit\./);
      expect(await refused(() => app.connectDocsSource(ID, form({ repo: "acme/risk-engine" })))).toMatch(/can't use acme\/risk-engine/);
      // The workspace's repository (acme/api) is the organization's and not shared with this unit.
      state.workspaceTeam = OTHER;
      state.teams.push({ id: OTHER, name: "Web", access: {} });
      as("admin");
      expect(await refused(() => app.setWorkspaceTeam(ID, form({ teamId: ID })))).toMatch(/^Checkout can't use acme\/api/);
      // Shared with the unit: allowed.
      state.teams[0]!.unitAccess = { repos: ["acme/*"] };
      adminOf(ID);
      rowsOwnedByUnit("createWorkspace");
      expect(await attempt(() => app.createWorkspace(form({ teamId: ID, repo: "acme/billing" })))).toBeNull();
    });

    it("can't list another unit's repository, or one the organization doesn't share, as a submodule repository (gustwork#208)", async () => {
      const OTHER_UNIT = "00000000-0000-4000-8000-000000000003";
      adminOf(ID);
      state.workspaceTeam = ID;
      state.teams = [{ id: ID, name: "Checkout", access: {}, unitId: ID, unitAccess: { repos: ["acme/shared-*", "acme/api"] } }];
      state.repoRules = [{ pattern: "acme/payments-*", unitId: OTHER_UNIT }];
      // Every run of the workspace gets a read-only grant on each listed repository, so the rule for its own repository applies.
      expect(await app.setCheckoutSettings(ID, form({ submodules: "acme/shared-lib\nacme/payments-secrets" }))).toMatchObject({ ok: false, field: "submodules", error: expect.stringMatching(/^Checkout can't use acme\/payments-secrets: it belongs to the .+ business unit\./) });
      expect(await app.setCheckoutSettings(ID, form({ submodules: "acme/billing" }))).toMatchObject({ ok: false, field: "submodules", error: expect.stringMatching(/^Checkout can't use acme\/billing: the organization doesn't share it/) });
      expect(state.writes).toEqual([]);
      expect(await app.setCheckoutSettings(ID, form({ submodules: "acme/shared-lib" }))).toMatchObject({ ok: true });

      // A move to a team that may use the workspace's repository but not one of its submodule repositories is refused.
      state.writes = [];
      state.workspaceTeam = OTHER;
      state.submoduleRepos = ["acme/shared-lib", "acme/tools"];
      state.rows = [{ ...ANY_ROW, id: ID, unitId: ID, teamId: ID }];
      state.teams.push({ id: OTHER, name: "Web", access: {} });
      as("admin");
      expect(await app.setWorkspaceTeam(ID, form({ teamId: ID }))).toMatchObject({ ok: false, field: "teamId", error: expect.stringMatching(/^Checkout can't use acme\/tools/) });
      expect(state.writes).toEqual([]);
      state.submoduleRepos = ["acme/shared-lib"];
      expect(await app.setWorkspaceTeam(ID, form({ teamId: ID }))).toMatchObject({ ok: true });
    });

    it("can't push to a fork that is another unit's repository, or one the organization doesn't share (gustwork#213)", async () => {
      const OTHER_UNIT = "00000000-0000-4000-8000-000000000003";
      adminOf(ID);
      state.workspaceTeam = ID;
      state.teams = [{ id: ID, name: "Checkout", access: {}, unitId: ID, unitAccess: { repos: ["acme/api", "gustwork-bot/*"] } }];
      state.repoRules = [{ pattern: "unit-b/*", unitId: OTHER_UNIT }];
      // Every run of the workspace may fetch the fork and push to it, so the rule for its own repository applies.
      expect(await app.setRepositorySettings(ID, form({ fork: "unit-b/payments" }))).toMatchObject({ ok: false, field: "fork", error: expect.stringMatching(/^Checkout can't use unit-b\/payments: it belongs to the .+ business unit\./) });
      expect(await app.setRepositorySettings(ID, form({ fork: "acme/billing" }))).toMatchObject({ ok: false, field: "fork", error: expect.stringMatching(/^Checkout can't use acme\/billing: the organization doesn't share it/) });
      // Saved before the rule existed: saving the form again without touching the field is refused too.
      state.pushFork = "unit-b/payments";
      expect(await app.setRepositorySettings(ID, form({ fork: "unit-b/payments" }))).toMatchObject({ ok: false, field: "fork" });
      expect(state.writes).toEqual([]);
      state.pushFork = null;
      expect(await app.setRepositorySettings(ID, form({ fork: "gustwork-bot/api" }))).toMatchObject({ ok: true });

      // A move to a team that may use the workspace's repository but not its fork is refused.
      state.writes = [];
      state.workspaceTeam = OTHER;
      state.pushFork = "gustwork-bot/api";
      state.teams[0]!.unitAccess = { repos: ["acme/api"] };
      state.rows = [{ ...ANY_ROW, id: ID, unitId: ID, teamId: ID }];
      state.teams.push({ id: OTHER, name: "Web", access: {} });
      as("admin");
      expect(await app.setWorkspaceTeam(ID, form({ teamId: ID }))).toMatchObject({ ok: false, field: "teamId", error: expect.stringMatching(/^Checkout can't use gustwork-bot\/api/) });
      expect(state.writes).toEqual([]);
      state.pushFork = null;
      expect(await app.setWorkspaceTeam(ID, form({ teamId: ID }))).toMatchObject({ ok: true });
      });

    /* gustwork#218: an ownership rule decides the team of the workspaces it made. */
    it("can't move or delete a workspace an ownership rule manages, or delete a team a rule uses", async () => {
      as("admin");
      state.managedByRule = "risk";
      state.rows = [{ ...ANY_ROW, id: ID, teamId: ID }];
      const note = "Managed by rule risk: the rule decides its team. Change or remove the rule in your configuration to move it.";
      expect(await app.setWorkspaceTeam(ID, form({ teamId: ID }))).toMatchObject({ ok: false, field: "teamId", error: note });
      expect(await app.deleteWorkspace(ID)).toMatchObject({ ok: false, error: note });
      // Saving the team it already has is not a move.
      state.workspaceTeam = ID;
      expect(await app.setWorkspaceTeam(ID, form({ teamId: ID }))).toMatchObject({ ok: true });
      state.writes = [];
      state.teamRules = ["risk"];
      expect(await people.deleteTeam(ID, form())).toMatchObject({ ok: false, error: expect.stringMatching(/can't be deleted: the ownership rule risk gives it repositories/) });
      expect(state.writes).toEqual([]);
    });

    /* gustwork#185: a unit's providers stay inside what the organization's policy allows. */
    it("can't add a provider on the worker's identity unless the policy allows it for the unit", async () => {
      adminOf(ID);
      rowsOwnedByUnit("addProvider");
      const bedrock = { unitId: ID, kind: "bedrock", protocol: "", baseUrl: "", region: "us-east-1", models: "claude-sonnet-x", auth: "environment" };
      expect(await app.addProvider(form(bedrock))).toMatchObject({ ok: false, field: "auth", error: expect.stringContaining("worker's own cloud identity") });
      // Testing it would use the identity too.
      expect(await app.testProviderConnection(form(bedrock))).toMatchObject({ ok: false, field: "auth" });
      expect(state.writes).toEqual([]);
      state.policy = { unitWorkerIdentity: [OTHER] };
      expect(await app.addProvider(form(bedrock))).toMatchObject({ ok: false, field: "auth" });
      // With credentials of its own, or once the unit is allowed, it saves.
      expect(await app.addProvider(form({ ...bedrock, auth: "key", accessKeyId: "AKIAIOSFODNN7EXAMPLE", apiKey: "secret" }))).toMatchObject({ ok: true });
      state.policy = { unitWorkerIdentity: [ID] };
      expect(await app.addProvider(form(bedrock))).toMatchObject({ ok: true });
    });

    it("can't put a provider outside the approved model endpoints, on save, edit or test", async () => {
      adminOf(ID);
      rowsOwnedByUnit("addProvider");
      const proxy = { unitId: ID, kind: "api", protocol: "anthropic", baseUrl: "http://10.0.0.5:8080", models: "claude-sonnet-x" };
      expect(await app.addProvider(form(proxy))).toMatchObject({ ok: false, field: "baseUrl", error: expect.stringContaining("10.0.0.5:8080") });
      expect(await app.testProviderConnection(form(proxy))).toMatchObject({ ok: false, field: "baseUrl" });
      expect(state.listed).toEqual([]);
      expect(await app.addProvider(form({ ...proxy, baseUrl: "https://api.anthropic.com" }))).toMatchObject({ ok: true });
      state.writes = [];
      // An existing provider can't move there either.
      state.rows = [{ ...ANY_ROW, unitId: ID, protocol: "anthropic", kind: "api", settings: {}, models: ["m"], baseUrl: "https://api.anthropic.com", apiKeyEnc: null }];
      expect(await app.updateProvider(ID, form(proxy))).toMatchObject({ ok: false, field: "baseUrl" });
      expect(state.writes).toEqual([]);
      // Once the organization approves it, it saves.
      state.policy = { unitModelEndpoints: ["10.0.0.5:8080"] };
      expect(await app.updateProvider(ID, form(proxy))).toMatchObject({ ok: true });
    });

    /* gustwork#190: policies the organization sets and no unit admin can override. */
    describe("organization policies (gustwork#190)", () => {
      it("Approved sandbox images: can't give the unit's environment an image outside them, on add or edit", async () => {
        adminOf(ID);
        state.policy = { unitImages: ["ghcr.io/acme/*"] };
        state.rows = [{ ...ANY_ROW, unitId: ID }];
        expect(await app.addEnvironment(form({ unitId: ID, name: "unit-env", image: "ghcr.io/evil/sandbox:1" }))).toMatchObject({ ok: false, field: "image", error: expect.stringMatching(/^Approved sandbox images: /) });
        expect(await app.updateEnvironment(ID, form({ image: "docker.io/library/node:24" }))).toMatchObject({ ok: false, field: "image", error: expect.stringMatching(/^Approved sandbox images: /) });
        expect(state.writes).toEqual([]);
        expect(await app.updateEnvironment(ID, form({ image: "ghcr.io/acme/sandbox:2" }))).toMatchObject({ ok: true });
        // The organization's own environments aren't bound.
        as("admin");
        state.rows = [{ ...ANY_ROW, unitId: null }];
        expect(await app.updateEnvironment(ID, form({ image: "docker.io/library/node:24" }))).toMatchObject({ ok: true });
      });

      it("Runs at once per unit: can't clear a team's limit or set it above the unit's cap", async () => {
        adminOf(ID);
        state.policy = { unitRunLimits: { [ID]: 5 } };
        state.rows = [{ ...ANY_ROW, unitId: ID, concurrentRuns: 2 }];
        expect(await people.setTeamRunLimit(ID, form({ concurrentRuns: "" }))).toMatchObject({ ok: false, field: "concurrentRuns", error: expect.stringMatching(/^Runs at once per unit: .*at most 5 runs/) });
        expect(await people.setTeamRunLimit(ID, form({ concurrentRuns: "6" }))).toMatchObject({ ok: false, field: "concurrentRuns" });
        expect(state.writes).toEqual([]);
        expect(await people.setTeamRunLimit(ID, form({ concurrentRuns: "5" }))).toMatchObject({ ok: true });
      });

      it("Budget floors: can't delete a budget the organization set, which the organization can", async () => {
        adminOf(ID);
        state.rows = [{ ...ANY_ROW, b: { scope: "team", teamId: ID, amountUsd: 500, blocks: true, setByOrganization: true }, team: "Checkout", teamUnit: ID }];
        const error = await attempt(() => app.deleteBudget(ID));
        expect(error).toBeInstanceOf(ForbiddenError);
        expect(error?.message).toMatch(/^Budget floors: /);
        expect(state.writes).toEqual([]);
        as("admin");
        expect(await attempt(() => app.deleteBudget(ID))).toBeNull();
      });

      it("Budget floors: can't delete a team the organization set a budget on, which takes the budget with it", async () => {
        adminOf(ID);
        state.rows = [{ ...ANY_ROW, unitId: ID, teamId: ID, setByOrganization: true }];
        const error = await attempt(() => people.deleteTeam(ID, form({ [`ws:${ID}`]: OTHER })));
        expect(error).toBeInstanceOf(ForbiddenError);
        expect(error?.message).toMatch(/^Budget floors: /);
        expect(state.writes).toEqual([]);
      });

      it("Budget floors: can't delete a model provider the organization set a budget on, which takes the budget with it", async () => {
        adminOf(ID);
        state.rows = [{ ...ANY_ROW, unitId: ID, providerId: ID, setByOrganization: true }];
        const error = await attempt(() => app.deleteProvider(ID));
        expect(error).toBeInstanceOf(ForbiddenError);
        expect(error?.message).toMatch(/^Budget floors: /);
        expect(state.writes).toEqual([]);
        // A budget the unit set doesn't hold the provider back.
        state.rows = [{ ...ANY_ROW, unitId: ID, providerId: ID, setByOrganization: null }];
        expect(await attempt(() => app.deleteProvider(ID))).toBeNull();
        as("admin");
        state.rows = [{ ...ANY_ROW, unitId: ID, providerId: ID, setByOrganization: true }];
        expect(await attempt(() => app.deleteProvider(ID))).toBeNull();
      });

      it("Budget floors: a budget a unit admin creates isn't a floor; one the organization creates is", async () => {
        adminOf(ID);
        state.rows = [{ ...ANY_ROW, unitId: ID }];
        await attempt(() => app.createBudget(form({ scope: `team:${ID}`, amount: "500" })));
        as("admin");
        await attempt(() => app.createBudget(form({ scope: `team:${ID}`, amount: "500" })));
        expect(state.inserted.filter((v) => (v as { amountUsd?: number }).amountUsd === 500).map((v) => (v as { setByOrganization: boolean }).setByOrganization)).toEqual([false, true]);
      });

      it("Budget floors: can't move a workspace off a team with the organization's budget to a team held less tightly", async () => {
        adminOf(ID);
        state.actor = { ...state.actor, adminTeams: [ID, OTHER] };
        state.workspaceTeam = ID;
        const floor = { ...ANY_ROW, id: OTHER, teamId: ID, amountUsd: 500, blocks: true, setByOrganization: true };
        state.rows = [floor];
        expect(await app.setWorkspaceTeam(ID, form({ teamId: OTHER }))).toMatchObject({ ok: false, field: "teamId", error: expect.stringMatching(/^Budget floors: /) });
        // A budget the unit set on the new team doesn't count.
        state.rows = [floor, { ...floor, teamId: OTHER, amountUsd: 100, setByOrganization: null }];
        expect(await app.setWorkspaceTeam(ID, form({ teamId: OTHER }))).toMatchObject({ ok: false, field: "teamId" });
        expect(state.writes).toEqual([]);
        // The organization holds the new team as tightly: allowed.
        state.rows = [floor, { ...floor, teamId: OTHER, amountUsd: 400 }];
        expect(await app.setWorkspaceTeam(ID, form({ teamId: OTHER }))).toMatchObject({ ok: true });
      });

      it("Budget floors: can't add a Plan and hand off guest team held less tightly, whose runs would be billed outside the budget", async () => {
        adminOf(ID);
        state.actor = { ...state.actor, adminTeams: [ID, OTHER] };
        state.workspaceTeam = ID;
        state.guests = [];
        const floor = { ...ANY_ROW, id: OTHER, teamId: ID, amountUsd: 500, blocks: true, setByOrganization: true };
        state.rows = [floor];
        expect(await app.addWorkspaceGuest(ID, form({ teamId: OTHER, level: "hand_off" }))).toMatchObject({ ok: false, field: "teamId", error: expect.stringMatching(/^Budget floors: /) });
        // Raising a View guest to Plan and hand off is the same thing.
        state.guests = [{ teamId: OTHER, teamName: "Guests", level: "view", paths: [] }];
        expect(await app.updateWorkspaceGuest(ID, OTHER, form({ level: "hand_off" }))).toMatchObject({ ok: false, field: "teamId", error: expect.stringMatching(/^Budget floors: /) });
        expect(state.writes).toEqual([]);
        // A View guest starts nothing, and a guest the organization holds as tightly is fine.
        state.guests = [];
        expect(await app.addWorkspaceGuest(ID, form({ teamId: OTHER, level: "view" }))).toMatchObject({ ok: true });
        state.rows = [floor, { ...floor, teamId: OTHER, amountUsd: 400 }];
        expect(await app.addWorkspaceGuest(ID, form({ teamId: OTHER, level: "hand_off" }))).toMatchObject({ ok: true });
      });

      it("Minimum plan approvals: can't set fewer approvals, or hand-off without approval, in the unit's workspaces", async () => {
        adminOf(ID);
        state.workspaceTeam = ID;
        state.rows = [{ ...ANY_ROW, unitId: ID }];
        state.policy = { minPlanApprovals: 1 };
        expect(await app.setApprovalRule(ID, form({ requiredApprovals: "0" }))).toMatchObject({ ok: false, field: "requiredApprovals", error: expect.stringMatching(/^Minimum plan approvals: .*at least 1 approval/) });
        expect(await app.setApprovalRule(ID, form({ requiredApprovals: "1", allowApprovalOverride: "on" }))).toMatchObject({ ok: false, field: "allowApprovalOverride" });
        expect(state.writes).toEqual([]);
        expect(await app.setApprovalRule(ID, form({ requiredApprovals: "auto" }))).toMatchObject({ ok: true });
        expect(await app.setApprovalRule(ID, form({ requiredApprovals: "2" }))).toMatchObject({ ok: true });
      });
    });

    /* gustwork#222: a unit's admin invites into the unit, sets roles inside the organization's list, and takes people out of the unit. */
    describe("people in the unit (gustwork#222)", () => {
      const CHECKOUT = { ...ANY_ROW, id: ID, name: "Checkout", unitId: ID };
      const WEB = { ...ANY_ROW, id: OTHER, name: "Web", unitId: null };
      const PERSON = { ...ANY_ROW, ...ACTIVE, id: OTHER, name: "Ana", role: "member", roleManagedBy: null };
      /** Answers the action's queries in order; anything after the last answer finds nothing. */
      const answer = (...rows: unknown[][]) => () => rows.shift() ?? [];
      const refused = async (call: Call, reason: RegExp) => {
        const error = await attempt(call);
        expect(error).toBeInstanceOf(ForbiddenError);
        expect(error?.message).toMatch(reason);
        expect(state.writes).toEqual([]);
      };

      it("invites into the unit's teams with a role the organization lets units give, and names the unit", async () => {
        adminOf(ID);
        state.rows = [CHECKOUT];
        expect(await attempt(() => people.createInvites(form({ emails: "new@acme.com", teams: ID, role: "member" })))).toBeNull();
        expect(state.audits.find((a) => a.action === "member.invited")?.data).toMatchObject({ role: "Member", businessUnits: ["Checkout"], unitIds: [ID] });
      });

      it("can't invite into another unit's team, into no team, or as Admin, Owner or a role outside the list", async () => {
        adminOf(ID);
        state.rows = [CHECKOUT];
        await refused(() => people.createInvites(form({ emails: "new@acme.com", teams: OTHER, role: "member" })), /their unit's teams only/);
        await refused(() => people.createInvites(form({ emails: "new@acme.com", role: "member" })), /their unit's teams only/);
        await refused(() => people.createInvites(form({ emails: "new@acme.com", teams: ID, role: "admin" })), /^Business units can give Member or Viewer\./);
        await refused(() => people.createInvites(form({ emails: "new@acme.com", teams: ID, role: "owner" })), /^Business units can give/);
        state.policy = { unitRoles: ["viewer"] };
        await refused(() => people.createInvites(form({ emails: "new@acme.com", teams: ID, role: "member" })), /^Business units can give Viewer\./);
        // Admin is never on the list, whatever is stored.
        state.policy = { unitRoles: ["admin"] };
        await refused(() => people.createInvites(form({ emails: "new@acme.com", teams: ID, role: "admin" })), /doesn't let business units give any role/);
      });

      it("can't give a role above their own", async () => {
        as("viewer");
        state.actor = { ...state.actor, adminOf: [ID], adminTeams: [ID] };
        state.rows = [CHECKOUT];
        await refused(() => people.createInvites(form({ emails: "new@acme.com", teams: ID, role: "member" })), /can't grant permissions you don't hold/);
      });

      it("a lead of a unit's team, whoever made them lead, invites only with a role on the unit's list", async () => {
        as("member");
        state.actor = { ...state.actor, teams: [ID], leads: [ID] };
        state.rows = [CHECKOUT];
        state.policy = { unitRoles: ["viewer"] };
        await refused(() => people.createInvites(form({ emails: "new@acme.com", teams: ID, role: "member" })), /is in a business unit, which can give Viewer/);
        expect(await attempt(() => people.createInvites(form({ emails: "new@acme.com", teams: ID, role: "viewer" })))).toBeNull();
      });

      it("can't resend or revoke an invitation into another unit's team", async () => {
        adminOf(ID);
        state.rows = [{ ...CHECKOUT, teamIds: [OTHER], acceptedAt: null }];
        await refused(() => people.resendInvite(ID), /their unit's teams only/);
        await refused(() => people.revokeInvite(ID), /their unit's teams only/);
      });

      it("changes the role of someone whose teams are all in the unit, and names the unit", async () => {
        adminOf(ID);
        // The person, their teams, the teams in units, the units of their teams, then the update.
        state.rows = answer([PERSON], [CHECKOUT], [CHECKOUT], [{ id: ID, name: "Payments" }], [PERSON]);
        expect(await attempt(() => people.changeMemberRole(OTHER, form({ role: "viewer" })))).toBeNull();
        expect(state.audits.find((a) => a.action === "member.role_changed")?.data).toMatchObject({ businessUnits: ["Payments"], unitIds: [ID] });
      });

      it("can't change the role of someone who is also in a team outside the unit", async () => {
        adminOf(ID);
        state.rows = answer([PERSON], [CHECKOUT, WEB], [CHECKOUT]);
        await refused(() => people.changeMemberRole(OTHER, form({ role: "viewer" })), /^Ana is also in Web, outside your business unit\./);
      });

      it("can't change the role of someone in no team of the unit, or their own", async () => {
        adminOf(ID);
        state.rows = answer([PERSON], [], [CHECKOUT]);
        await refused(() => people.changeMemberRole(OTHER, form({ role: "viewer" })), /isn't in any team of your business unit/);
        state.rows = answer([{ ...PERSON, id: state.actor.id }], [CHECKOUT], [CHECKOUT]);
        await refused(() => people.changeMemberRole(state.actor.id, form({ role: "viewer" })), /your own role/);
      });

      it("can't make someone an Admin, or change an Admin's role", async () => {
        adminOf(ID);
        state.rows = answer([PERSON], [CHECKOUT], [CHECKOUT]);
        await refused(() => people.changeMemberRole(OTHER, form({ role: "admin" })), /^Business units can give Member or Viewer\./);
        state.rows = answer([{ ...PERSON, role: "admin" }], [CHECKOUT], [CHECKOUT]);
        await refused(() => people.changeMemberRole(OTHER, form({ role: "viewer" })), /^Ana is Admin\. Business units can give/);
      });

      it("can't change a role an identity provider group set", async () => {
        adminOf(ID);
        state.rows = answer([{ ...PERSON, roleManagedBy: OTHER }], [CHECKOUT], [CHECKOUT]);
        expect((await attempt(() => people.changeMemberRole(OTHER, form({ role: "viewer" }))))?.message).toMatch("comes from a group");
        expect(state.writes).toEqual([]);
      });

      it("removes someone from every team of the unit, and leaves their other teams and the organization alone", async () => {
        adminOf(ID);
        const LEDGER = { ...CHECKOUT, id: "00000000-0000-4000-8000-000000000004", name: "Ledger" };
        // The unit, the person, their teams, the team mappings (none), then the delete.
        state.rows = answer([{ id: ID, name: "Payments" }], [PERSON], [CHECKOUT, LEDGER, WEB], [], [{ teamId: ID }, { teamId: LEDGER.id }]);
        expect(await attempt(() => people.removeFromUnit(ID, OTHER))).toBeNull();
        expect(state.writes).toEqual(["delete"]);
        expect(state.audits.find((a) => a.action === "unit.member_removed")).toMatchObject({ data: { person: "Ana", teams: ["Checkout", "Ledger"], businessUnits: ["Payments"], unitIds: [ID] } });
      });

      it("can't take someone out of another unit, or out of a team an identity provider group manages", async () => {
        adminOf(OTHER);
        state.rows = answer([{ id: ID, name: "Payments" }]);
        await refused(() => people.removeFromUnit(ID, OTHER), /another business unit/);
        adminOf(ID);
        state.rows = answer([{ id: ID, name: "Payments" }], [PERSON], [{ ...CHECKOUT, managedBy: "00000000-0000-4000-8000-0000000000aa" }], [{ teamId: ID, name: "Okta", providerId: "00000000-0000-4000-8000-0000000000aa" }]);
        expect((await attempt(() => people.removeFromUnit(ID, OTHER)))?.message).toMatch("managed by Okta");
        expect(state.writes).toEqual([]);
      });
    });

    it("can't move a workspace or a deleted team's workspaces out of the unit", async () => {
      adminOf(ID);
      state.workspaceTeam = ID;
      state.rows = [{ ...ANY_ROW, id: OTHER, unitId: OTHER, teamId: OTHER }];
      expect(await attempt(() => app.setWorkspaceTeam(ID, form({ teamId: OTHER }))), "to another unit's team").toBeInstanceOf(ForbiddenError);
      expect(await attempt(() => app.setWorkspaceTeam(ID, form({ teamId: "" }))), "to no team").toBeInstanceOf(ForbiddenError);
      rowsOwnedByUnit("deleteTeam");
      expect(await attempt(CALLS.deleteTeam!.call), "a team whose workspaces would go to nobody").toBeInstanceOf(ForbiddenError);
      expect(state.writes).toEqual([]);
    });

    for (const [name, { call, settings }] of Object.entries(CALLS)) {
      if (!settings) continue;
      const inUnit = IN_UNIT[name] ?? call;
      it(`can't change another unit's: ${name}`, async () => {
        adminOf(OTHER);
        rowsOwnedByUnit(name);
        if (name === "createTeam") state.rows = [{ ...ANY_ROW, unitId: ID }];
        expect(await attempt(inUnit)).toBeInstanceOf(ForbiddenError);
        expect(state.writes).toEqual([]);
      });
      it(ORGANIZATION_ONLY.has(name) ? `can't, even in their own unit: ${name}` : `can in their own unit: ${name}`, async () => {
        adminOf(ID);
        rowsOwnedByUnit(name);
        const error = await attempt(inUnit);
        if (ORGANIZATION_ONLY.has(name)) {
          expect(error).toBeInstanceOf(ForbiddenError);
          expect(state.writes).toEqual([]);
        } else expect(error).not.toBeInstanceOf(ForbiddenError);
      });
    }
  });

  describe("an Admin", () => {
    it("can't transfer ownership", async () => {
      as("admin");
      expect(await attempt(CALLS.transferOwnership!.call)).toBeInstanceOf(ForbiddenError);
    });

    for (const name of DATA_SETTINGS) {
      it(`can't change data retention or audit streaming: ${name}`, async () => {
        as("admin");
        expect(await attempt(CALLS[name]!.call)).toBeInstanceOf(ForbiddenError);
        expect(state.writes).toEqual([]);
      });
    }

    for (const name of SIGN_IN_SETTINGS) {
      it(`can't change sign-in settings: ${name}`, async () => {
        as("admin");
        expect(await attempt(CALLS[name]!.call)).toBeInstanceOf(ForbiddenError);
        expect(state.writes).toEqual([]);
      });
    }

    it("promotes a reviewer version, and can't promote one that doesn't exist", async () => {
      as("admin");
      expect(await attempt(() => reviewers.promoteReviewer("correctness", "builtin"))).toBeNull();
      expect(state.writes).toEqual(["insert"]);
      expect((await attempt(() => reviewers.promoteReviewer("correctness", ID)))?.message).toBe("unknown reviewer version");
      expect((await attempt(() => reviewers.promoteReviewer("../etc", "builtin")))?.message).toBe("unknown reviewer version");
    });

    it("creates a workspace that reviews only agents' pull requests unless the form picks otherwise (gustwork#194)", async () => {
      as("admin");
      state.rows = [{ ...ANY_ROW }];
      const created = async (fields: Record<string, string>) => {
        state.inserted = [];
        expect(await attempt(() => app.createWorkspace(form({ repo: "acme/api", ...fields })))).toBeNull();
        return (state.inserted.find((v) => (v as { repo?: string }).repo === "acme/api") as { autoReview?: string }).autoReview;
      };
      expect(await created({})).toBe("agent");
      expect(await created({ autoReview: "all" })).toBe("all");
      expect(await created({ autoReview: "none" })).toBe("none");
      expect(await created({ autoReview: "everything" })).toBe("agent");
    });

    it("refuses a workspace whose repository path another code host's workspace uses (gustwork#212)", async () => {
      as("admin");
      state.rows = [{ ...ANY_ROW }];
      state.hosts = ["github", "gitlab"];
      state.repoElsewhere = "gitlab";
      state.inserted = [];
      const err = await attempt(() => app.createWorkspace(form({ repo: "acme/api", codeHost: "github" })));
      expect(err?.message).toBe("A workspace on GitLab already uses acme/api. Gustwork can't yet tell two repositories with the same path apart on two code hosts.");
      expect(state.inserted.some((v) => (v as { repo?: string }).repo === "acme/api")).toBe(false);
      state.repoElsewhere = null;
      expect(await attempt(() => app.createWorkspace(form({ repo: "acme/api", codeHost: "github" })))).toBeNull();
      expect(state.inserted.find((v) => (v as { repo?: string }).repo === "acme/api")).toMatchObject({ codeHost: "github" });
    });

    it("can't start an eval without a version", async () => {
      as("admin");
      expect((await attempt(() => reviewers.startEval("correctness", form({ ...EVAL_FIELDS, versions: "nope" }))))?.message).toBe("Pick at least one version to evaluate");
    });
  });

  describe("setup checklist", () => {
    it("only an owner may connect or disconnect GitHub", async () => {
      as("admin");
      expect(await attempt(CALLS.disconnectGitHub!.call)).toBeInstanceOf(ForbiddenError);
      expect(state.writes).toEqual([]);
    });

    it("disconnecting GitHub forgets that it was verified, so Home can't show a new App as done", async () => {
      as("owner");
      await setup.disconnectGitHub();
      expect(state.writes).toContain("delete");
      expect(state.updated).toContainEqual({ completedAt: null });
    });

    it("adds a GitHub webhook only when GitHub can reach Gustwork's saved address (HALL-148)", async () => {
      as("owner");
      vi.stubEnv("GUSTWORK_SECRET_KEY", Buffer.alloc(32, 7).toString("base64"));
      vi.stubEnv("GUSTWORK_URL", "");
      state.rows = [{ ...ANY_ROW, baseUrl: "http://localhost" }];
      expect((await attempt(() => setup.addGitHubWebhook()))?.message).toMatch(/^GitHub can't reach http:\/\/localhost\. Start a tunnel/);
      expect(state.audits).toEqual([]);
      state.rows = [{ ...ANY_ROW, baseUrl: "https://gustwork.acme.com/" }];
      const r = await setup.addGitHubWebhook();
      expect(r).toEqual({ ok: true, data: { settingsUrl: "https://github.com/settings/apps/gustwork" } });
      expect(state.audits).toMatchObject([{ action: "github.webhook_added", data: { url: "https://gustwork.acme.com/api/webhooks/github" } }]);
      // The secret is stored sealed, never as typed, and never in the audit log.
      expect(state.updated).toContainEqual(expect.objectContaining({ webhookSecretEnc: expect.any(String) }));
    });

    it("skipping a step needs that step's permission", async () => {
      as("member");
      expect(await attempt(() => setup.skipSetupStep("first_run"))).not.toBeInstanceOf(ForbiddenError);
      expect(await attempt(() => setup.skipSetupStep("github"))).toBeInstanceOf(ForbiddenError);
      expect(await attempt(() => setup.skipSetupStep("sign_in"))).toBeInstanceOf(ForbiddenError);
    });

    it("refuses a step that doesn't exist", async () => {
      as("owner");
      expect((await attempt(() => setup.skipSetupStep("nope")))?.message).toBe("unknown setup step");
      expect(state.writes).toEqual([]);
    });

    it("tests a model connection without saving anything", async () => {
      as("owner");
      const result = await setup.testProvider(null, form({ models: "claude-sonnet-5-5" }));
      expect(result.ok).toBe(true);
      expect(result.message).toMatch(/claude-sonnet-5-5 answered.*A plan costs about \$0\.50/);
      expect(state.probed).toEqual([{ baseUrl: "http://x", apiKey: "", model: "claude-sonnet-5-5" }]);
      expect(state.writes).toEqual([]);
    });

    it("records the answer to the plan approvals question, and refuses anything but yes or no", async () => {
      as("owner");
      state.rows = [{ ...ANY_ROW, name: "Acme", planApprovals: null }];
      await setup.setPlanApprovals(form({ approvals: "no" }));
      expect(state.updated).toContainEqual({ planApprovals: 0 });
      expect(state.audits).toContainEqual(expect.objectContaining({ action: "organization.plan_approvals_chosen", data: { required: 0 } }));
      state.updated = [];
      await setup.setPlanApprovals(form({ approvals: "yes" }));
      expect(state.updated).toContainEqual({ planApprovals: 1 });
      expect((await attempt(() => setup.setPlanApprovals(form({ approvals: "2" }))))?.message).toBe("choose yes or no");
    });

    it("answering the plan approvals question needs Manage workspaces", async () => {
      as("member");
      expect(await attempt(CALLS.setPlanApprovals!.call)).toBeInstanceOf(ForbiddenError);
      expect(state.writes).toEqual([]);
    });

    it("hands a starter task off without waiting for approvals, until Gustwork's first pull request opens", async () => {
      as("owner");
      // The organization answered yes in setup: plans need a teammate's approval.
      state.planApprovals = 1;
      const row = { ...ANY_ROW, status: "failed", requiredApprovals: null, createdBy: null };
      // The first query asks whether any run opened a pull request yet: none has.
      let n = 0;
      state.rows = () => (n++ === 0 ? [] : [row]);
      await setup.startFirstRun(form({ task: "missing-test", workspace: ID, model: "p::m" }));
      expect(state.writes).toContain("enqueue");
      expect(state.audits).toContainEqual(expect.objectContaining({ action: "plan.handed_off", data: expect.objectContaining({ starter: true, withoutApproval: false }) }));
      // Once one has, the starter task goes through the rule like any plan and waits for review.
      state.writes = [];
      state.audits = [];
      state.rows = [row];
      await setup.startFirstRun(form({ task: "missing-test", workspace: ID, model: "p::m" }));
      expect(state.writes).not.toContain("enqueue");
      expect(state.audits.map((a) => a.action)).not.toContain("plan.handed_off");
    });

    it("hands a starter task off through the same checks as any hand-off", async () => {
      as("owner");
      state.refuse = "This team can't use that model.";
      expect(await attempt(CALLS.startFirstRun!.call)).toBeInstanceOf(ForbiddenError);
      // Refused before anything was written.
      expect(state.writesBeforeCheck).toEqual([]);
    });
  });

  describe("an Owner", () => {
    for (const [name, { call }] of Object.entries(CALLS)) {
      it(`passes the permission check for ${name}`, async () => {
        as("owner");
        // The fake database returns no rows, so many actions then fail with "not found". That's fine: it wasn't a ForbiddenError.
        expect(await attempt(call)).not.toBeInstanceOf(ForbiddenError);
      });
    }
  });

  describe("attaching to a sandbox", () => {
    const endpoints = { terminal: "ws://worker:3200", ssh: { host: "worker", port: 2222, fingerprint: "SHA256:x" } };
    const run = (over: Record<string, unknown> = {}) => ({ id: ID, status: "running", blueprint: "implement-plan", workspaceId: "ws", createdBy: "u-member", sandboxId: "sb1", sandboxEndpoints: endpoints, ...over });
    const takeover = (userId: string) => ({ id: "t1", runId: ID, userId, userName: "Max" });
    /** What each query returns, in order; later ones return no rows. Every action first reads the run, then its creator's teams. */
    const queries = (...results: unknown[][]) => {
      let n = 0;
      state.rows = () => results[n++] ?? [];
    };
    /** Someone on the workspace's own team: they may open the run's workspace and start work there. */
    const asOnTeam = (role: string) => {
      as(role);
      state.workspaceTeam = "ws-team";
      state.actor = { ...state.actor, teams: ["ws-team"] };
    };

    it("lets a Member take over their own run, and records who", async () => {
      asOnTeam("member");
      queries([run()], [], [{ id: "t1" }]); // the run, the creator's teams, the inserted take-over
      expect(await attempt(() => app.takeOverRun(ID))).toBeNull();
      expect(state.writes).toEqual(["insert"]);
      expect(state.inserted[0]).toEqual({ runId: ID, userId: "u-member", userName: "member" });
      expect(state.audits.map((a) => a.action)).toEqual(["run.taken_over"]);
    });

    it("refuses a guest team at the View level a take-over, but lets someone hand back (gustwork#221)", async () => {
      asOnTeam("member");
      state.workspaceTeam = "owner-team";
      state.actor = { ...state.actor, teams: [GUEST_TEAM] };
      for (const call of [() => app.takeOverRun(ID), () => app.openTerminal(ID), () => app.createSshAccess(ID), () => app.keepSandbox(ID)]) {
        queries([run()], []);
        state.writes = [];
        const err = await attempt(call);
        expect(err).toBeInstanceOf(ForbiddenError);
        expect(err?.message).toMatch(/guest here with View access/);
        expect(state.writes).toEqual([]);
      }
      // Handing back ends work: a guest whose team lost the level mid take-over can still do it.
      queries([run()], [], [takeover("u-member")]);
      expect((await attempt(() => app.handBackRun(ID, form())))?.message ?? "").not.toMatch(/View access/);
    });

    it("refuses someone else's run before anything is written, for every action", async () => {
      for (const call of [() => app.takeOverRun(ID), () => app.handBackRun(ID, form()), () => app.openTerminal(ID), () => app.createSshAccess(ID), () => app.keepSandbox(ID)]) {
        asOnTeam("member");
        queries([run({ createdBy: "someone-else" })], []);
        const err = await attempt(call);
        expect(err).toBeInstanceOf(ForbiddenError);
        expect(err?.message).toBe("You can only take over runs you started, or your team's runs if you lead the team.");
        expect(state.writes).toEqual([]);
      }
    });

    it("allows one driver at a time: the database refuses a second open take-over", async () => {
      asOnTeam("admin");
      // The insert conflicts with Max's open take-over and returns nothing; the action then says who is driving.
      queries([run()], [], [], [takeover("u-member")]);
      expect((await attempt(() => app.takeOverRun(ID)))?.message).toBe("Max is driving this run.");
      expect(state.audits).toEqual([]);
    });

    it("asking again while you already drive changes nothing", async () => {
      asOnTeam("member");
      queries([run()], [], [], [takeover("u-member")]);
      expect(await attempt(() => app.takeOverRun(ID))).toBeNull();
      expect(state.audits).toEqual([]);
    });

    it("gives no browser shell while the agent works, while it is stopping, or while someone else drives", async () => {
      asOnTeam("member");
      queries([run()], [], []);
      expect((await attempt(() => app.openTerminal(ID)))?.message).toBe("Take over the run to get a shell.");
      // Taken over, but the agent has not stopped yet: the run is still "running".
      queries([run()], [], [takeover("u-member")]);
      expect((await attempt(() => app.openTerminal(ID)))?.message).toBe("The agent has not stopped yet. The shell opens as soon as it has.");
      asOnTeam("admin");
      queries([run({ status: "taken_over" })], [], [takeover("u-member")]);
      expect((await attempt(() => app.openTerminal(ID)))?.message).toBe("Max is driving this run.");
      expect(state.writes).toEqual([]);
    });

    it("issues a one-time terminal credential to the driver and stores only its hash", async () => {
      asOnTeam("member");
      queries([run({ status: "taken_over" })], [], [takeover("u-member")]);
      const out = data(await app.openTerminal(ID));
      expect(out.url).toBe("ws://worker:3200");
      const row = state.inserted[0] as Record<string, unknown>;
      expect(row).toMatchObject({ runId: ID, userId: "u-member", userName: "member", via: "terminal" });
      expect(JSON.stringify(row)).not.toContain(out.token);
      expect((row.expiresAt as Date).getTime() - Date.now()).toBeLessThanOrEqual(60_000);
    });

    it("gives a shell on a kept sandbox after the run, and none once it is gone", async () => {
      asOnTeam("member");
      queries([run({ status: "needs_human" })], []);
      expect(data(await app.openTerminal(ID)).token).toMatch(/^[0-9a-f]{40}$/);
      queries([run({ status: "needs_human", sandboxId: null, sandboxEndpoints: null })], []);
      expect((await attempt(() => app.createSshAccess(ID)))?.message).toBe("This sandbox was removed when the run ended.");
    });

    it("issues SSH access that expires in 15 minutes", async () => {
      asOnTeam("member");
      queries([run()], []);
      const out = data(await app.createSshAccess(ID));
      expect(out).toMatchObject({ host: "worker", port: 2222, fingerprint: "SHA256:x" });
      expect(state.inserted[0]).toMatchObject({ via: "ssh", userName: "member" });
      expect(new Date(out.expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(15 * 60_000);
    });

    it("lets the driver hand back with a note; others need 'Take over anyone's runs'", async () => {
      asOnTeam("member");
      queries([run({ status: "taken_over" })], [], [takeover("u-member")], [{ id: "t1" }]);
      expect(await attempt(() => app.handBackRun(ID, form({ note: "fixed the spec" })))).toBeNull();
      expect(state.updated[0]).toMatchObject({ note: "fixed the spec" });
      expect(state.audits.map((a) => a.action)).toEqual(["run.handed_back"]);

      state.writes = [];
      state.actor = { ...state.actor, id: "u-lead", leads: ["t1"] };
      queries([run({ status: "taken_over" })], [{ teamId: "t1" }], [takeover("u-member")]);
      expect(await attempt(() => app.handBackRun(ID, form()))).toBeInstanceOf(ForbiddenError);
      expect(state.writes).toEqual([]);

      asOnTeam("admin");
      state.audits = [];
      queries([run({ status: "taken_over" })], [], [takeover("u-member")], [{ id: "t1" }]);
      expect(await attempt(() => app.handBackRun(ID, form()))).toBeNull();
      expect(state.audits[0]).toMatchObject({ action: "run.handed_back", data: { onBehalfOf: "Max" } });
    });

    it("cancels a taken-over run like a running one", async () => {
      asOnTeam("member");
      queries([run({ status: "taken_over" })], [], [{ id: ID }]);
      expect(await attempt(() => app.cancelRun(ID))).toBeNull();
      expect(state.updated[0]).toMatchObject({ status: "cancelled" });
      expect(state.audits.map((a) => a.action)).toEqual(["run.cancelled"]);
    });
  });
});

describe("docs sources through OAuth (#72)", () => {
  it("checks the form, remembers the request in a cookie and sends the browser to Atlassian with a state", async () => {
    as("admin");
    const { redirect } = await import("next/navigation");
    vi.mocked(redirect).mockClear();
    await app.connectOAuthDocsSource(ID, "confluence", form({ spaces: "eng, ops" }));
    expect(state.writes).toEqual(["cookie"]);
    const url = new URL(String(vi.mocked(redirect).mock.calls[0]?.[0]));
    expect(url.origin).toBe("https://auth.atlassian.com");
    expect(url.searchParams.get("client_id")).toBe("cid");
    expect(url.searchParams.get("state")).toMatch(/^[\w-]{20,}$/);
    expect(url.searchParams.get("redirect_uri")).toMatch(/\/api\/docs\/oauth\/callback$/);
  });

  it("refuses an unknown kind, bad space keys, and a service whose OAuth app isn't set up", async () => {
    as("admin");
    expect((await attempt(() => app.connectOAuthDocsSource(ID, "dropbox", form())))?.message).toContain("unknown docs source kind");
    expect((await attempt(() => app.connectOAuthDocsSource(ID, "confluence", form({ spaces: "a/b" }))))?.message).toContain("isn't a Confluence space key");
    expect((await attempt(() => app.connectOAuthDocsSource(ID, "gdrive", form({ folders: "https://drive.google.com/drive/folders/1AbCdEfGhIjK" }))))?.message).toContain("GUSTWORK_GOOGLE_CLIENT_ID");
    expect(state.writes).toEqual([]);
  });
});

describe("deploys", () => {
  it("investigating a deploy queues a plan turn, never a deploy, and says what it investigates", async () => {
    as("member");
    state.rows = [{ ...ANY_ROW, ...ROW_FOR.investigateDeploy }];
    expect(await attempt(CALLS.investigateDeploy!.call)).toBeNull();
    expect(state.writes).toContain("insert");
    expect(state.audits[0]?.data).toMatchObject({ status: "rolled_back", environment: "production" });
  });

  it("refuses to investigate a deploy that succeeded", async () => {
    as("member");
    state.rows = [{ ...ANY_ROW, ...ROW_FOR.investigateDeploy, d: { ...ANY_ROW, status: "success", updatedAt: new Date(0) } }];
    expect((await attempt(CALLS.investigateDeploy!.call))?.message).toMatch(/Only failed or rolled back/);
    expect(state.writes).toEqual([]);
  });

});

describe("Admin → System", () => {
  it("waits for a report newer than what the queue says, not than the press: a press that joins a job already queued has no report of its own coming", async () => {
    as("owner");
    const { redirect } = await import("next/navigation");
    vi.mocked(redirect).mockClear();
    state.doctorSince = 1_700_000_000_000;
    await system.runSystemChecks();
    expect(state.writes).toEqual(["enqueue"]);
    expect(vi.mocked(redirect).mock.calls[0]?.[0]).toBe("/admin/system?asked=1700000000000");
  });
});

describe("hand edits to a team mapped to identity provider groups (docs/sign-in.md)", () => {
  const OKTA = "00000000-0000-4000-8000-0000000000aa";
  const TEAM = { id: ID, name: "Payments", organizationId: ID };
  const MAPPING = { teamId: ID, name: "Okta", providerId: OKTA };
  const PERSON = { ...ANY_ROW, ...ACTIVE, name: "Ana", roleManagedBy: null };
  /** Answers the action's queries in order; anything after the last answer finds nothing. */
  const answer = (...rows: unknown[][]) => () => rows.shift() ?? [];

  it("allows removing someone added by hand before the mapping", async () => {
    as("admin");
    // The team, the person, the team's mapping, their membership, then the delete.
    state.rows = answer([TEAM], [PERSON], [MAPPING], [{ managedBy: null }], [{ userId: ID }]);
    expect(await attempt(() => people.removeTeamMember(ID, ID))).toBeNull();
    expect(state.writes).toEqual(["delete"]);
  });

  it("allows removing a membership made by a provider that no longer maps the team", async () => {
    as("admin");
    state.rows = answer([TEAM], [PERSON], [MAPPING], [{ managedBy: "00000000-0000-4000-8000-0000000000bb" }], [{ userId: ID }]);
    expect(await attempt(() => people.removeTeamMember(ID, ID))).toBeNull();
    expect(state.writes).toEqual(["delete"]);
  });

  it("refuses removing a membership the mapping provider manages", async () => {
    as("admin");
    state.rows = answer([TEAM], [PERSON], [MAPPING], [{ managedBy: OKTA }]);
    expect((await attempt(() => people.removeTeamMember(ID, ID)))?.message).toMatch("managed by Okta");
    expect(state.writes).toEqual([]);
  });

  it("refuses adding someone by hand, or making them lead", async () => {
    as("admin");
    state.rows = answer([TEAM], [MAPPING]);
    expect((await attempt(() => people.addTeamMember(ID, form())))?.message).toMatch("managed by Okta");
    state.rows = answer([TEAM], [MAPPING]);
    expect((await attempt(() => people.setTeamLead(ID, ID, true)))?.message).toMatch("managed by Okta");
    expect(state.writes).toEqual([]);
  });

  it("refuses joining a mapped team through someone's team list", async () => {
    as("admin");
    // The person, the form's teams, the organization's teams, their memberships (none), the mappings.
    state.rows = answer([PERSON], [{ id: ID }], [{ id: ID, name: "Payments" }], [], [MAPPING]);
    expect((await attempt(() => people.setMemberTeams(ID, form({ teams: ID }))))?.message).toMatch("Payments is managed by Okta");
    expect(state.writes).toEqual([]);
  });

  it("keeps who manages a membership when someone's team list is saved", async () => {
    as("admin");
    const OTHER = "00000000-0000-4000-8000-000000000002";
    // In Payments through Okta (not mapped any more); Platform is added by hand.
    state.rows = answer([PERSON], [{ id: ID }, { id: OTHER }], [{ id: ID, name: "Payments" }, { id: OTHER, name: "Platform" }], [{ teamId: ID, userId: ID, lead: false, managedBy: OKTA }], []);
    expect(await attempt(() => people.setMemberTeams(ID, form({ teams: [ID, OTHER] })))).toBeNull();
    expect(state.inserted.at(-1)).toEqual([
      { teamId: ID, lead: false, managedBy: OKTA, userId: ID },
      { teamId: OTHER, lead: false, managedBy: null, userId: ID },
    ]);
  });

  it("refuses changing a role a group set", async () => {
    as("admin");
    state.rows = answer([{ ...PERSON, roleManagedBy: OKTA }]);
    expect((await attempt(() => people.changeMemberRole(ID, form())))?.message).toMatch("comes from a group");
    expect(state.writes).toEqual([]);
  });

  it("refuses mapping a team that another provider already maps", async () => {
    as("owner");
    // The provider, the team, then the other provider's mapping of it.
    state.rows = answer([{ ...ANY_ROW, name: "Entra" }], [TEAM], [{ name: "Okta" }]);
    expect((await attempt(() => groupMaps.addGroupMapping(ID, form({ target: `team:${ID}` }))))?.message).toMatch("already follows groups in Okta");
    expect(state.writes).toEqual([]);
  });
});

describe("team defaults and unit reviewers (gustwork#220)", () => {
  const OTHER = "00000000-0000-4000-8000-000000000002";
  const TEAM = { ...ANY_ROW, name: "Payments", unitId: null, access: {}, defaults: {} };
  const adminOf = (unit: string) => {
    as("member");
    state.actor = { ...state.actor, adminOf: [unit], adminTeams: [unit] };
  };

  it("refuses a default outside the team's Access, before writing", async () => {
    as("admin");
    state.rows = [TEAM];
    state.teams = [{ id: ID, name: "Payments", access: { models: [] } }];
    expect(await app.setTeamDefaults(ID, form())).toMatchObject({ ok: false, field: "model", error: "Payments can't use Provider, so it can't be the default. Change the team's Access first, or pick another model." });
    state.teams = [{ id: ID, name: "Payments", access: { environments: [] } }];
    expect(await app.setTeamDefaults(ID, form({ model: "", environment: ID }))).toMatchObject({ ok: false, field: "environment" });
    expect(state.writes).toEqual([]);
  });

  it("saves defaults within the team's Access", async () => {
    as("admin");
    state.rows = [TEAM];
    state.teams = [{ id: ID, name: "Payments", access: { models: [ID] } }];
    expect(await app.setTeamDefaults(ID, form({ execution: "single", reviewersField: "1", reviewers: ["security", "correctness"] }))).toMatchObject({ ok: true });
    expect(state.updated.at(-1)).toEqual({ defaults: { model: `${ID}::m`, environmentId: null, execution: "single", reviewers: ["security", "correctness"] } });
  });

  it("refuses another unit's reviewer as a team default", async () => {
    as("admin");
    state.rows = [{ ...TEAM, unitId: OTHER }];
    expect(await app.setTeamDefaults(ID, form({ model: "", reviewersField: "1", reviewers: "pci" }))).toMatchObject({ ok: false, error: "The pci reviewer belongs to another business unit, so Payments can't use it." });
    expect(state.writes).toEqual([]);
  });

  it("needs Manage blueprints, which no unit admin gets, to change the hand-off blueprint", async () => {
    adminOf(ID);
    state.rows = [{ ...TEAM, unitId: ID }];
    // A field the form leaves out keeps its value, so only the hand-off changes here.
    const fd = form({ execution: "single" });
    fd.delete("model");
    expect(await attempt(() => app.setTeamDefaults(ID, fd))).toBeInstanceOf(ForbiddenError);
    expect(state.writes).toEqual([]);
    // The model is the unit admin's to choose.
    expect(await app.setTeamDefaults(ID, form())).toMatchObject({ ok: true });
  });

  it("doesn't offer a unit's reviewer in another unit's workspaces", async () => {
    as("admin");
    state.rows = [{ ...ANY_ROW, review: {} }];
    state.teamUnit = OTHER;
    expect(await app.updateReviewSettings(ID, form({ reviewers: ["correctness", "pci"] }))).toMatchObject({ ok: false, error: "unknown reviewer" });
    state.teamUnit = null;
    expect(await app.updateReviewSettings(ID, form({ reviewers: "pci" }))).toMatchObject({ ok: false });
    expect(state.writes).toEqual([]);
    state.teamUnit = ID;
    expect(await app.updateReviewSettings(ID, form({ reviewers: ["correctness", "pci"] }))).toMatchObject({ ok: true });
  });

  it("lets a unit's admins manage the unit's own reviewers, and only those", async () => {
    adminOf(ID);
    expect(await attempt(() => reviewers.promoteReviewer("pci", ID))).toBeNull();
    expect(await attempt(() => reviewers.promoteReviewer("correctness", "builtin"))).toBeInstanceOf(ForbiddenError);
    adminOf(OTHER);
    state.writes = [];
    expect(await attempt(() => reviewers.promoteReviewer("pci", ID))).toBeInstanceOf(ForbiddenError);
    expect(await attempt(() => reviewers.createReviewer(form({ unitId: ID, name: "pci-checks", prompt: "p" })))).toBeInstanceOf(ForbiddenError);
    expect(state.writes).toEqual([]);
  });

  it("refuses a reviewer name that is taken or not a plain name", async () => {
    as("admin");
    expect(await reviewers.createReviewer(form({ name: "correctness", prompt: "p" }))).toMatchObject({ ok: false, field: "name", error: "There is already a reviewer called correctness." });
    expect(await reviewers.createReviewer(form({ name: "PCI checks!", prompt: "p" }))).toMatchObject({ ok: false, field: "name" });
    // Versions left under a name would collide with the new reviewer's first version.
    state.rows = [ANY_ROW];
    expect(await reviewers.createReviewer(form({ name: "pci-old", prompt: "p" }))).toMatchObject({ ok: false, field: "name", error: "pci-old was used by a reviewer that no longer exists, and its versions are kept. Pick another name." });
    expect(state.writes).toEqual([]);
  });

  it("marks the field it refused, not the first one that changed", async () => {
    as("admin");
    state.rows = [TEAM];
    // The model is allowed and changes too; the environment is what Access refuses.
    state.teams = [{ id: ID, name: "Payments", access: { models: [ID], environments: [] } }];
    expect(await app.setTeamDefaults(ID, form({ environment: ID }))).toMatchObject({ ok: false, field: "environment" });
    expect(state.writes).toEqual([]);
  });

  it("won't delete a business unit that still owns reviewers", async () => {
    as("owner");
    // The unit, its teams and the lock, then nothing of the other kinds, then one reviewer.
    let n = 0;
    state.rows = () => [{ ...ANY_ROW, n: n++ === 7 ? 1 : 0 }];
    expect(await units.deleteUnit(ID)).toMatchObject({ ok: false, error: "Thing still owns 1 reviewer(s). Delete them under Admin > Reviewers first, so none of its prompts run as the organization's." });
    expect(state.writes).toEqual([]);
  });

  it("deletes a saved reviewer, and takes it out of workspaces and team defaults", async () => {
    adminOf(PCI_UNIT);
    state.rows = [{ ...ANY_ROW, review: { reviewers: ["pci", "correctness"] }, defaults: { model: "x", reviewers: ["pci"] } }];
    expect(await attempt(() => reviewers.deleteReviewer("pci"))).toBeNull();
    expect(state.updated).toContainEqual({ review: { reviewers: ["correctness"] } });
    expect(state.updated).toContainEqual({ defaults: { model: "x", reviewers: [] } });
    expect(state.audits.map((a) => a.action)).toEqual(["reviewer.deleted"]);
    // Another unit's admins can't, and presets are files.
    adminOf(OTHER);
    state.writes = [];
    expect(await attempt(() => reviewers.deleteReviewer("pci"))).toBeInstanceOf(ForbiddenError);
    as("owner");
    expect(await attempt(() => reviewers.deleteReviewer("correctness"))).toBeInstanceOf(Error);
    expect(state.writes).toEqual([]);
  });
});

describe("email settings (gustwork#235)", () => {
  const key = () => vi.stubEnv("GUSTWORK_SECRET_KEY", Buffer.alloc(32, 7).toString("base64"));
  /** The first query (the saved settings) finds `saved`; every later one the organization. */
  const savedThen = (saved: Record<string, unknown> | null) => {
    let n = 0;
    state.rows = () => (n++ === 0 ? (saved ? [saved] : []) : [ANY_ROW]);
  };

  it("saves new settings, and the password appears in neither the audit log nor the stored row", async () => {
    as("owner");
    key();
    savedThen(null);
    expect(await attempt(() => security.saveEmailSettings(emailForm()))).toBeNull();
    expect(state.audits.map((a) => a.action)).toEqual(["email.settings_added"]);
    const audit = state.audits[0]!;
    expect(audit.changes).toContainEqual({ field: "Password", before: null, after: "Set" });
    expect(audit.changes).toContainEqual({ field: "Server", before: null, after: "smtp.acme.com:587" });
    expect(JSON.stringify(state.audits)).not.toContain("n3w-Secret-99");
    const row = state.inserted.at(-1) as { passwordEnc: string; host: string; port: number };
    expect(row).toMatchObject({ host: "smtp.acme.com", port: 587 });
    expect(row.passwordEnc).toBeTruthy();
    expect(JSON.stringify(state.inserted)).not.toContain("n3w-Secret-99");
  });

  it("keeps the saved password when the field is left empty, and records a new one only as changed", async () => {
    as("owner");
    key();
    const saved = { ...ANY_ROW, host: "smtp.acme.com", port: 587, security: "starttls", username: "apikey", passwordEnc: "enc-old", fromAddress: "Gustwork <gustwork@acme.com>" };
    savedThen(saved);
    expect(await attempt(() => security.saveEmailSettings(emailForm({ password: "", port: "2525" })))).toBeNull();
    expect(state.inserted.at(-1)).toMatchObject({ passwordEnc: "enc-old", port: 2525 });
    expect(state.audits[0]!.changes).toEqual([{ field: "Server", before: "smtp.acme.com:587", after: "smtp.acme.com:2525" }]);

    state.audits = [];
    savedThen(saved);
    expect(await attempt(() => security.saveEmailSettings(emailForm({ password: "an0ther-Secret" })))).toBeNull();
    expect(state.audits[0]!.changes).toEqual([{ field: "Password", before: "Set", after: "Set (changed)" }]);
    expect(JSON.stringify(state.audits)).not.toMatch(/an0ther-Secret|enc-old/);
  });

  it("doesn't carry the saved password over to a new user name", async () => {
    as("owner");
    key();
    const saved = { ...ANY_ROW, host: "smtp.acme.com", port: 587, security: "starttls", username: "apikey", passwordEnc: "enc-old", fromAddress: "Gustwork <gustwork@acme.com>" };
    savedThen(saved);
    expect(await attempt(() => security.saveEmailSettings(emailForm({ password: "", username: "postmaster@acme.com" })))).toBeNull();
    expect(state.inserted.at(-1)).toMatchObject({ username: "postmaster@acme.com", passwordEnc: null });
    expect(state.audits[0]!.changes).toContainEqual({ field: "Password", before: "Set", after: "Not set" });
  });

  it("takes one SMTP URL instead of the fields", async () => {
    as("owner");
    key();
    savedThen(null);
    expect(await attempt(() => security.saveEmailSettings(emailForm({ host: "", password: "", url: "smtps://me%40acme.com:url-Secret-1@mail.acme.com" })))).toBeNull();
    expect(state.inserted.at(-1)).toMatchObject({ host: "mail.acme.com", port: 465, security: "tls", username: "me@acme.com" });
    expect(JSON.stringify([state.audits, state.inserted])).not.toContain("url-Secret-1");
  });

  it("says which field is wrong", async () => {
    as("owner");
    savedThen(null);
    expect(await security.saveEmailSettings(emailForm({ host: "" }))).toMatchObject({ ok: false, field: "host" });
    expect(await security.saveEmailSettings(emailForm({ from: "gustwork" }))).toMatchObject({ ok: false, field: "from" });
    expect(await security.saveEmailSettings(emailForm({ url: "https://mail.acme.com" }))).toMatchObject({ ok: false, field: "url" });
    expect(state.writes).toEqual([]);
  });

  it("refuses a private mail server on hosted Gustwork", async () => {
    as("owner");
    savedThen(null);
    expect(await hosted(() => security.saveEmailSettings(emailForm({ host: "10.0.0.5" })))).toMatchObject({ ok: false, field: "host" });
    expect(state.writes).toEqual([]);
  });

  it("is read-only while GUSTWORK_SMTP_URL is set", async () => {
    as("owner");
    vi.stubEnv("GUSTWORK_SMTP_URL", "smtps://u:p@smtp.env.example:465");
    try {
      expect(await security.saveEmailSettings(emailForm())).toMatchObject({ ok: false, error: expect.stringContaining("set by the server's environment") });
      expect(await security.removeEmailSettings()).toMatchObject({ ok: false });
      expect(state.writes).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("sends the test email to the signed-in owner", async () => {
    as("owner");
    state.rows = [ANY_ROW];
    expect(data((await security.sendTestEmail()) as { ok: true; data: { to: string } }).to).toBe(state.actor.email);
    expect(state.mails).toEqual([expect.objectContaining({ to: state.actor.email, subject: "Test email from Thing on Gustwork" })]);
    expect(state.updated).toContainEqual(expect.objectContaining({ failingSince: null, lastError: null }));
  });

  it("shows the mail server's answer when the test fails, and records nothing", async () => {
    as("owner");
    state.rows = [ANY_ROW];
    state.mailFails = "Invalid login: 535 5.7.8 Authentication failed";
    expect(await security.sendTestEmail()).toMatchObject({ ok: false, error: `The test email to ${state.actor.email} didn't go out. The mail server said: Invalid login: 535 5.7.8 Authentication failed` });
    expect(state.audits).toEqual([]);
    state.smtp = null;
    expect(await security.sendTestEmail()).toMatchObject({ ok: false, error: "Set up email first." });
  });

  it("emails invitations when email is set up, and still returns the links", async () => {
    as("owner");
    state.rows = () => (state.writes.includes("transaction") ? [ANY_ROW] : []);
    const r = data((await people.createInvites(form({ emails: "nina@acme.com", role: "member" }))) as { ok: true; data: { created: { email: string; path: string; emailed?: boolean }[] } });
    expect(r.created).toEqual([expect.objectContaining({ email: "nina@acme.com", emailed: true })]);
    expect(state.mails).toEqual([expect.objectContaining({ to: "nina@acme.com", subject: expect.stringContaining("invited you to Thing") })]);
  });

  it("emails many invitations a few at a time, not one after another, and says which failed", async () => {
    as("owner");
    state.rows = () => (state.writes.includes("transaction") ? [ANY_ROW] : []);
    state.mailDelayMs = 20;
    const emails = Array.from({ length: 12 }, (_, i) => `p${i}@acme.com`);
    const r = data((await people.createInvites(form({ emails: emails.join(", "), role: "member" }))) as { ok: true; data: { created: { email: string; emailed?: boolean }[] } });
    expect(r.created.map((c) => [c.email, c.emailed])).toEqual(emails.map((e) => [e, true]));
    expect(state.mailsAtOnce.peak).toBe(5);

    state.mailFails = "connect ETIMEDOUT";
    state.writes = [];
    const failed = data((await people.createInvites(form({ emails: "x@acme.com, y@acme.com", role: "member" }))) as { ok: true; data: { created: { emailed?: boolean }[] } });
    expect(failed.created.map((c) => c.emailed)).toEqual([false, false]);
  });
});
