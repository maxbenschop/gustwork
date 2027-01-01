/**
 * HALL-63, docs/config-as-code.md: configuration as code against a real Postgres (PGlite with
 * Gustwork's migrations and row-level security). Two organizations stand in for two installs:
 * what is exported from one and applied to the empty other must leave both the same.
 */
import { randomBytes } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import { CONFIG_SECTIONS, ForbiddenError, configPermission, configToYaml, parseConfig, parseConfigItem, resolveRole, summarizeConfigPlan, type Config } from "@gustwork/core";
import { beforeAll, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ org: "", pg: null as unknown, synced: [] as string[] }));

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined, getAll: () => [], set: () => {}, delete: () => {}, has: () => false }),
  headers: async () => new Headers({ host: "gustwork.test" }),
}));
/** The request's handle, scoped to `state.org`, over PGlite as gustwork_app (so row-level security applies). */
vi.mock("@/lib/db", async () => {
  const { contextDb } = await import("@gustwork/db");
  const { pglitePool } = await import("@gustwork/db/testing");
  const pool = { connect: () => pglitePool(state.pg as PGlite).connect() };
  return { db: contextDb(() => state.org, pool), currentOrganizationId: async () => state.org, requestOrganizationId: async () => state.org };
});

/** Blueprint syncs the apply asks a worker for, instead of pg-boss. */
vi.mock("@/lib/queue", () => ({ enqueueBlueprintSync: async (id: string) => void state.synced.push(id) }));

process.env.GUSTWORK_SECRET_KEY = randomBytes(32).toString("base64");

const { migratedPglite, pgliteSystemDb } = await import("@gustwork/db/testing");
const { schema: s, openSecret } = await import("@gustwork/db");
const { eq } = await import("drizzle-orm");
const { applyConfigFor, applyConfigItem, exportConfig, exportDefaultConfig, planConfigFor } = await import("./config");
type Actor = Parameters<typeof exportConfig>[0];

let system: ReturnType<typeof pgliteSystemDb>;
let acme: Actor;
let globex: Actor;

/** A new organization with one person holding `role`; calls made as them run for that organization. */
async function person(orgName: string, role: string, organizationId?: string): Promise<Actor> {
  const org = organizationId ?? (await system.insert(s.organizations).values({ name: orgName, setupCompletedAt: new Date() }).returning())[0]!.id;
  const [u] = await system.insert(s.users).values({ organizationId: org, name: `${orgName} ${role}`, email: `${role}-${randomBytes(3).toString("hex")}@example.com`, role }).returning();
  return { id: u!.id, name: u!.name, email: u!.email, organizationId: org, role: resolveRole(role), teams: [], leads: [] };
}
/** Runs `fn` as `actor`, in their organization. */
const as = <T>(actor: Actor, fn: () => Promise<T>) => ((state.org = actor.organizationId), fn());
const events = (org: string) => system.select().from(s.auditEvents).where(eq(s.auditEvents.organizationId, org));

const SECRETS = { "anthropic-key": "sk-ant-test-0001", "sentry-token": "Bearer sentry-0001", "payments-hook": "https://hooks.slack.com/services/T0/B0/x" };
const YAML = `
version: 1
providers:
  - name: Anthropic
    protocol: anthropic
    baseUrl: https://api.anthropic.com
    models: [claude-sonnet-5-5, claude-opus-5-5]
    prices: { claude-opus-5-5: { input: 5, output: 25 } }
    fallbacks: [{ provider: Bedrock, model: claude-sonnet-5-5 }]
    apiKey: { secretRef: anthropic-key }
  - name: Bedrock
    protocol: anthropic
    baseUrl: https://bedrock.internal.example
    models: [claude-sonnet-5-5]
    enabled: false
environments:
  - name: default
    image: ghcr.io/acme/sandbox:latest
    default: true
  - name: ruby
    image: ghcr.io/acme/ruby:3.4
    description: Ruby 3.4
    allowedHosts: [RubyGems.org, "https://index.rubygems.org/"]
    poolSize: 0
    hourlyRateUsd: 0.4
mcpServers:
  - name: sentry
    url: https://mcp.sentry.dev/mcp
    description: Errors
    authorization: { secretRef: sentry-token }
roles:
  - name: Release manager
    description: Hands off and cancels
    basedOn: viewer
    permissions: [hand_off, cancel_any_run]
teams:
  - name: Payments
    access: { models: [Anthropic], environments: [default, ruby], tools: [] }
  - name: Platform
budgets:
  - { scope: org, amountUsd: 2000, alertAt: [50, 100], notifyAdmins: true }
  - { scope: team, name: Payments, amountUsd: 500, blocks: true, slackWebhook: { secretRef: payments-hook } }
  - { scope: provider, name: Bedrock, amountUsd: 100 }
reviewers:
  - name: security
    prompt: Review this pull request for security problems only.
`;

beforeAll(async () => {
  const pg = await migratedPglite();
  state.pg = pg;
  system = pgliteSystemDb(pg);
  acme = await person("Acme", "owner");
  globex = await person("Globex", "owner");
}, 120_000);

describe("configuration as code", () => {
  let exported: Config;

  it("an install with nothing set up exports empty sections", async () => {
    const empty = await as(acme, () => exportConfig(acme));
    expect(empty).toEqual({ providers: [], environments: [], mcpServers: [], roles: [], teams: [], budgets: [], reviewers: [], ownershipRules: [], workspaces: [] });
  });

  it("plans without changing anything, then applies everything as one audit event", async () => {
    const desired = parseConfig(YAML);
    const plan = await as(acme, () => planConfigFor(acme, desired, SECRETS));
    expect(plan.errors).toEqual([]);
    expect(summarizeConfigPlan(plan)).toBe("12 to create, 0 to update, 0 to delete");
    expect(await system.select().from(s.providers)).toEqual([]);
    expect(await events(acme.organizationId)).toEqual([]);

    await as(acme, () => applyConfigFor(acme, desired, SECRETS));
    const log = await events(acme.organizationId);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ action: "config.applied", source: "cli", actorId: acme.id, summary: "Applied configuration: 12 created, 0 updated, 0 deleted" });
    expect(log[0]!.changes).toContainEqual({ field: "Provider Anthropic", before: null, after: "Created" });
    expect(JSON.stringify(log[0])).not.toMatch(/sk-ant-test|sentry-0001|hooks\.slack/);
  });

  it("stores names as ids, hosts normalized, and secrets encrypted with the organization's key", async () => {
    const provs = await system.select().from(s.providers).where(eq(s.providers.organizationId, acme.organizationId));
    const anthropic = provs.find((p) => p.name === "Anthropic")!;
    const bedrock = provs.find((p) => p.name === "Bedrock")!;
    expect(anthropic.fallbacks).toEqual([{ providerId: bedrock.id, model: "claude-sonnet-5-5" }]);
    expect(anthropic.apiKeyEnc).not.toContain("sk-ant");
    expect(await as(acme, async () => openSecret((await import("@/lib/db")).db, acme.organizationId, anthropic.apiKeyEnc!))).toBe(SECRETS["anthropic-key"]);
    expect(bedrock).toMatchObject({ enabled: false, apiKeyEnc: null });

    const envs = await system.select().from(s.environments).where(eq(s.environments.organizationId, acme.organizationId));
    expect(envs.find((e) => e.name === "ruby")).toMatchObject({ allowedHosts: ["rubygems.org", "index.rubygems.org"], poolSize: 0, hourlyRateUsd: 0.4, isDefault: false });
    expect(envs.find((e) => e.name === "default")).toMatchObject({ allowedHosts: null, poolSize: 2, isDefault: true });

    const [payments] = await system.select().from(s.teams).where(eq(s.teams.name, "Payments"));
    expect(payments!.access).toEqual({ models: [anthropic.id], environments: expect.arrayContaining(envs.map((e) => e.id)), tools: [] });
    const [platform] = await system.select().from(s.teams).where(eq(s.teams.name, "Platform"));
    expect(platform!.access).toEqual({ models: null, environments: null, tools: null });

    const rows = await system.select().from(s.budgets).where(eq(s.budgets.organizationId, acme.organizationId));
    expect(rows.find((b) => b.scope === "team")).toMatchObject({ teamId: payments!.id, amountUsd: 500, blocks: true });
    expect(rows.find((b) => b.scope === "provider")).toMatchObject({ providerId: bedrock.id, alertAt: [80, 100] });

    const [live] = await system.select().from(s.reviewerLive).where(eq(s.reviewerLive.organizationId, acme.organizationId));
    const [version] = await system.select().from(s.reviewerVersions).where(eq(s.reviewerVersions.id, live!.versionId!));
    expect(version).toMatchObject({ reviewer: "security", version: 1, note: "Applied from configuration", createdBy: acme.id });
  });

  it("is idempotent: applying the same file again changes and records nothing, with or without the secrets", async () => {
    for (const secrets of [SECRETS, {}]) {
      const plan = await as(acme, () => applyConfigFor(acme, parseConfig(YAML), secrets));
      expect(plan.changes).toEqual([]);
    }
    expect(await events(acme.organizationId)).toHaveLength(1);
  });

  it("exports no secrets, only references named after what they belong to", async () => {
    exported = await as(acme, () => exportConfig(acme));
    const yaml = configToYaml(exported);
    expect(yaml).not.toMatch(/sk-ant-test|sentry-0001|hooks\.slack/);
    expect(yaml).toContain("secretRef: provider-anthropic-api-key");
    expect(yaml).toContain("secretRef: tool-server-sentry-authorization");
    expect(yaml).toContain("secretRef: budget-team-payments-slack-webhook");
    // The file itself is a no-op against the install it came from.
    expect((await as(acme, () => planConfigFor(acme, parseConfig(yaml)))).changes).toEqual([]);
  });

  it("export from one install, apply to an empty one: the second ends up the same", async () => {
    const yaml = configToYaml(exported);
    const missing = await as(globex, () => planConfigFor(globex, parseConfig(yaml)));
    expect(missing.missingSecrets).toEqual(["budget-team-payments-slack-webhook", "provider-anthropic-api-key", "tool-server-sentry-authorization"]);
    await expect(as(globex, () => applyConfigFor(globex, parseConfig(yaml)))).rejects.toThrow(/GUSTWORK_CONFIG_SECRET_PROVIDER_ANTHROPIC_API_KEY/);
    expect(await system.select().from(s.providers).where(eq(s.providers.organizationId, globex.organizationId))).toEqual([]);

    const secrets = { "provider-anthropic-api-key": SECRETS["anthropic-key"], "tool-server-sentry-authorization": SECRETS["sentry-token"], "budget-team-payments-slack-webhook": SECRETS["payments-hook"] };
    await as(globex, () => applyConfigFor(globex, parseConfig(yaml), secrets));
    expect(await as(globex, () => exportConfig(globex))).toEqual(exported);
    expect((await as(globex, () => planConfigFor(globex, parseConfig(yaml), secrets))).changes).toEqual([]);
    // Nothing leaked across: Acme is as it was.
    expect(await as(acme, () => exportConfig(acme))).toEqual(exported);
  });

  it("updates and deletes what the file changes, and leaves absent sections alone", async () => {
    const next = parseConfig(
      YAML.replace("models: [claude-sonnet-5-5, claude-opus-5-5]", "models: [claude-sonnet-5-5]")
        .replace("  - name: Platform\n", "")
        .replace("  - { scope: provider, name: Bedrock, amountUsd: 100 }\n", "")
        .replace("amountUsd: 2000", "amountUsd: 2500")
        .replace(/reviewers:[\s\S]*$/, "reviewers: []\n"),
    );
    const { roles: _roles, mcpServers: _tools, ...partial } = next;
    const plan = await as(acme, () => applyConfigFor(acme, partial, { ...SECRETS, "anthropic-key": "sk-ant-test-0002" }));
    expect(plan.changes.map((c) => `${c.action} ${c.section} ${c.name}`)).toEqual([
      "update providers Anthropic",
      "delete teams Platform",
      "update budgets org",
      "delete budgets provider:Bedrock",
      "delete reviewers security",
    ]);
    expect(plan.changes[0]!.fields).toEqual([
      { field: "models", before: "claude-sonnet-5-5, claude-opus-5-5", after: "claude-sonnet-5-5" },
      { field: "apiKey", before: "Set", after: "Replaced" },
    ]);
    const after = await as(acme, () => exportConfig(acme));
    expect(after.roles).toEqual(exported.roles);
    expect(after.mcpServers).toEqual(exported.mcpServers);
    expect(after.teams!.map((t) => t.name)).toEqual(["Payments"]);
    expect(after.reviewers).toEqual([]);
    const [live] = await system.select().from(s.reviewerLive).where(eq(s.reviewerLive.organizationId, acme.organizationId));
    expect(live!.versionId).toBeNull(); // back to the built-in prompt; the saved version stays
    const log = await events(acme.organizationId);
    expect(log).toHaveLength(2);
    expect(log.find((e) => e.summary.includes("2 updated"))!.changes).toContainEqual({ field: "Provider Anthropic: stored key", before: "Set", after: "Replaced" });
  });

  it("promotes a saved reviewer version with the same prompt instead of saving it again", async () => {
    await as(acme, () => applyConfigFor(acme, { reviewers: parseConfig(YAML).reviewers }));
    expect(await system.select().from(s.reviewerVersions).where(eq(s.reviewerVersions.organizationId, acme.organizationId))).toHaveLength(1);
    await expect(as(acme, () => applyConfigFor(acme, parseConfig("version: 1\nreviewers: [{ name: no-such-reviewer, prompt: x }]")))).rejects.toThrow(/no reviewer called no-such-reviewer/);
  });

  it("refuses to remove a reviewer saved in Gustwork, which has no file to fall back to (gustwork#220)", async () => {
    const org = acme.organizationId;
    await system.insert(s.customReviewers).values({ organizationId: org, name: "pci", createdBy: acme.id });
    const [v] = await system.insert(s.reviewerVersions).values({ organizationId: org, reviewer: "pci", version: 1, prompt: "Check card data.", note: "First version", createdBy: acme.id }).returning();
    await system.insert(s.reviewerLive).values({ organizationId: org, reviewer: "pci", versionId: v!.id, promotedBy: acme.id });
    try {
      await expect(as(acme, () => applyConfigFor(acme, parseConfig("version: 1\nreviewers: []")))).rejects.toThrow(/reviewer pci was created under Admin > Reviewers/);
      const [live] = await system.select().from(s.reviewerLive).where(eq(s.reviewerLive.reviewer, "pci"));
      expect(live!.versionId).toBe(v!.id);
    } finally {
      await system.delete(s.reviewerLive).where(eq(s.reviewerLive.reviewer, "pci"));
      await system.delete(s.reviewerVersions).where(eq(s.reviewerVersions.reviewer, "pci"));
      await system.delete(s.customReviewers).where(eq(s.customReviewers.name, "pci"));
    }
  });

  it("refuses what the settings pages refuse", async () => {
    const refuses = async (yaml: string, why: RegExp, secrets = {}) => expect(as(acme, () => applyConfigFor(acme, parseConfig(yaml), secrets))).rejects.toThrow(why);
    // A stored key only goes to the server it was saved for.
    await refuses(YAML.replace("https://api.anthropic.com", "https://evil.example"), /points to another server/);
    await refuses(YAML.replace("allowedHosts: [RubyGems.org,", "allowedHosts: [\"registry:port\","), /Environment ruby: .*port must be a number/);
    await refuses("version: 1\nbudgets: [{ scope: org, amountUsd: 5, slackWebhook: { secretRef: hook } }]", /hooks\.slack\.com/, { hook: "https://example.com/x" });

    // A key that no request can carry, as a secret of two lines is (gustwork#408).
    await refuses("version: 1\nproviders: [{ name: Local, protocol: openai, baseUrl: https://llm.internal.example, models: [m], apiKey: { secretRef: k } }]", /provider Local: its API key has a line break or another character in it/, { k: "sk-first-line\n# team key" });

    // A role people hold, and a team sign-in fills, can't be deleted from under them.
    const [role] = await system.select().from(s.roles).where(eq(s.roles.organizationId, acme.organizationId));
    await system.insert(s.users).values({ organizationId: acme.organizationId, name: "Dana", email: "dana@example.com", role: role!.id });
    await refuses("version: 1\nroles: []", /1 person holds it/);
    // Someone removed from the organization still holds it: restoring them keeps their role.
    await system.update(s.users).set({ status: "removed" }).where(eq(s.users.email, "dana@example.com"));
    await refuses("version: 1\nroles: []", /1 person holds it \(removed from the organization/);
    const [team] = await system.select().from(s.teams).where(eq(s.teams.organizationId, acme.organizationId));
    const [idp] = await system.insert(s.identityProviders).values({ organizationId: acme.organizationId, name: "Okta", issuer: "https://okta.example", clientId: "c" }).returning();
    await system.insert(s.groupMappings).values({ organizationId: acme.organizationId, providerId: idp!.id, group: "eng", teamId: team!.id });
    await refuses("version: 1\nteams: []", /sign-in group mapping/);
    expect(await events(acme.organizationId)).toHaveLength(3); // refused applies record nothing
  });

  it("holds people to their permissions, as the web app does", async () => {
    const member = await person("Acme", "member", acme.organizationId);
    await expect(as(member, () => exportConfig(member))).rejects.toBeInstanceOf(ForbiddenError);
    await expect(as(member, () => planConfigFor(member, { teams: [] }))).rejects.toThrow("Members can't manage members and roles.");
    await expect(as(member, () => applyConfigFor(member, parseConfig(YAML), SECRETS))).rejects.toBeInstanceOf(ForbiddenError);
    // An admin can't hand out an owner-only permission through a role... nor a role they couldn't build in the UI.
    const admin = await person("Acme", "admin", acme.organizationId);
    const limited = { ...admin, role: resolveRole("r", [{ id: "r", name: "People admin", description: "", basedOn: "viewer", permissions: ["manage_members"] }]) };
    await expect(as(limited, () => applyConfigFor(limited, { roles: [{ name: "Sneaky", description: "", basedOn: "viewer", permissions: ["view_workspaces", "manage_models"] }] }))).rejects.toThrow(/can't grant permissions you don't hold/);
    await expect(as(limited, () => applyConfigItem(limited, "teams", "Payments", parseConfigItem("teams", "Payments", { access: { models: [] } })))).rejects.toThrow(/can't manage models/);
    // Refusals are in the audit log.
    expect((await events(acme.organizationId)).filter((e) => e.action === "access.denied").length).toBeGreaterThanOrEqual(4);
  });

  it("the admin API's single objects go through the same plan", async () => {
    const before = (await events(acme.organizationId)).filter((e) => e.action === "config.applied").length;
    const created = await as(acme, () => applyConfigItem(acme, "mcpServers", "linear", parseConfigItem("mcpServers", "linear", { url: "https://mcp.linear.app/mcp", authorization: { secretRef: "k" } }), { k: "Bearer lin" }));
    expect(created.changes).toEqual([expect.objectContaining({ action: "create", name: "linear" })]);
    // Sending the same again is not a change, and the neighbours keep their keys.
    const again = await as(acme, () => applyConfigItem(acme, "mcpServers", "linear", parseConfigItem("mcpServers", "linear", { url: "https://mcp.linear.app/mcp", authorization: { secretRef: "k" } }), { k: "Bearer lin" }));
    expect(again).toMatchObject({ changes: [], notes: [] });
    const tools = await system.select().from(s.mcpServers).where(eq(s.mcpServers.organizationId, acme.organizationId));
    expect(tools.map((t) => [t.name, !!t.authorizationEnc]).sort()).toEqual([["linear", true], ["sentry", true]]);

    await as(acme, () => applyConfigItem(acme, "mcpServers", "linear", null));
    await expect(as(acme, () => applyConfigItem(acme, "mcpServers", "linear", null))).rejects.toMatchObject({ status: 404 });
    expect((await events(acme.organizationId)).filter((e) => e.action === "config.applied").length).toBe(before + 2);
  });

  it("two applies of the same file at once create everything once: the second finds nothing left to do", async () => {
    const initech = await person("Initech", "owner");
    const file = "version: 1\nproviders: [{ name: Local, protocol: openai, baseUrl: https://llm.internal.example, models: [m] }]\nenvironments: [{ name: base, image: ghcr.io/acme/base:1 }]";
    const plans = await Promise.all([as(initech, () => applyConfigFor(initech, parseConfig(file))), as(initech, () => applyConfigFor(initech, parseConfig(file)))]);
    expect(plans.map((p) => p.changes.length).sort()).toEqual([0, 2]);
    expect(await system.select().from(s.providers).where(eq(s.providers.organizationId, initech.organizationId))).toHaveLength(1);
    expect(await events(initech.organizationId)).toHaveLength(1);
    expect((await as(initech, () => exportConfig(initech))).providers).toHaveLength(1);
  });

  it("a cloud provider is stored with its kind and settings, and exports to a file that plans cleanly", async () => {
    const umbrella = await person("Umbrella", "owner");
    const file = "version: 1\nproviders:\n  - { name: Bedrock, kind: bedrock, region: eu-west-1, models: ['eu.anthropic.claude-sonnet-5-5-v1:0'] }\n  - { name: Azure, kind: azure_openai, baseUrl: 'https://umbrella.openai.azure.com', auth: key, models: [gpt-prod], apiKey: { secretRef: azure } }";
    await as(umbrella, () => applyConfigFor(umbrella, parseConfig(file), { azure: "azure-key" }));
    const rows = await system.select().from(s.providers).where(eq(s.providers.organizationId, umbrella.organizationId));
    expect(rows.find((p) => p.name === "Bedrock")).toMatchObject({ kind: "bedrock", protocol: "anthropic", baseUrl: "https://bedrock-runtime.eu-west-1.amazonaws.com", settings: { region: "eu-west-1", auth: "environment" }, apiKeyEnc: null });
    expect(rows.find((p) => p.name === "Azure")).toMatchObject({ kind: "azure_openai", protocol: "openai", settings: { auth: "key" }, apiKeyEnc: expect.any(String) });
    const yaml = configToYaml(await as(umbrella, () => exportConfig(umbrella, ["providers"])));
    expect(yaml).toContain("kind: bedrock");
    expect(yaml).not.toContain("bedrock-runtime");
    expect((await as(umbrella, () => planConfigFor(umbrella, parseConfig(yaml)))).changes).toEqual([]);
  });

  it("a new default environment through the admin API takes over from the previous one", async () => {
    const put = (name: string, body: object) => as(acme, () => applyConfigItem(acme, "environments", name, parseConfigItem("environments", name, body)));
    const plan = await put("ruby", { image: "ghcr.io/acme/ruby:3.4", description: "Ruby 3.4", allowedHosts: ["rubygems.org", "index.rubygems.org"], poolSize: 0, hourlyRateUsd: 0.4, default: true });
    expect(plan.changes.map((c) => `${c.action} ${c.name}`).sort()).toEqual(["update default", "update ruby"]);
    const defaults = async () => (await system.select().from(s.environments).where(eq(s.environments.organizationId, acme.organizationId))).filter((e) => e.isDefault).map((e) => e.name);
    expect(await defaults()).toEqual(["ruby"]);
    // What is exported now is a file that plans cleanly.
    const yaml = configToYaml(await as(acme, () => exportConfig(acme, ["environments"])));
    expect((await as(acme, () => planConfigFor(acme, parseConfig(yaml)))).changes).toEqual([]);
    // A configuration built in code can't mark two either.
    const two = (await as(acme, () => exportConfig(acme, ["environments"]))).environments!.map((e) => ({ ...e, default: true }));
    await expect(as(acme, () => applyConfigFor(acme, { environments: two }))).rejects.toThrow(/Only one environment can be the default/);
    await put("default", { image: "ghcr.io/acme/sandbox:latest", default: true });
    expect(await defaults()).toEqual(["default"]);
  });

  it("moves a server to another host when its key is supplied again, even unchanged", async () => {
    const moved = { url: "https://mcp.eu.sentry.dev/mcp", description: "Errors", authorization: { secretRef: "t" } };
    await expect(as(acme, () => applyConfigItem(acme, "mcpServers", "sentry", parseConfigItem("mcpServers", "sentry", moved)))).rejects.toThrow(/points to another server/);
    const plan = await as(acme, () => applyConfigItem(acme, "mcpServers", "sentry", parseConfigItem("mcpServers", "sentry", moved), { t: SECRETS["sentry-token"] }));
    expect(plan.changes).toEqual([expect.objectContaining({ action: "update", name: "sentry", secrets: {} })]);
    const [row] = await system.select().from(s.mcpServers).where(eq(s.mcpServers.name, "sentry"));
    expect(row!.url).toBe(moved.url);
    expect(await as(acme, async () => openSecret((await import("@/lib/db")).db, acme.organizationId, row!.authorizationEnc!))).toBe(SECRETS["sentry-token"]);
  });

  it("won't export two providers with one name, since a name is all a file has", async () => {
    await system.insert(s.providers).values({ organizationId: globex.organizationId, name: "Anthropic", protocol: "anthropic", baseUrl: "https://x.example", models: ["m"] });
    await expect(as(globex, () => exportConfig(globex))).rejects.toThrow(/Two providers are called Anthropic/);
    expect(await as(globex, () => exportConfig(globex, ["teams"]))).toHaveProperty("teams");
  });
  it("says so when a name is already used by a business unit, instead of failing on the database", async () => {
    const initech = await person("Initech", "owner");
    const o = initech.organizationId;
    const [unit] = await system.insert(s.businessUnits).values({ organizationId: o, name: "Payments" }).returning();
    await system.insert(s.environments).values({ organizationId: o, unitId: unit!.id, name: "deploy", image: "img" });
    await system.insert(s.mcpServers).values({ organizationId: o, unitId: unit!.id, name: "sentry", url: "https://tools.example/mcp", description: "" });
    const doc = parseConfig("version: 1\nenvironments: [{ name: deploy, image: ghcr.io/acme/deploy:1 }, { name: other, image: ghcr.io/acme/other:1 }]\nmcpServers: [{ name: sentry, url: https://mcp.sentry.dev/sse }]");
    const plan = await as(initech, () => planConfigFor(initech, doc));
    expect(plan.errors).toHaveLength(2);
    expect(plan.errors.join("\n")).toMatch(/environment deploy can't be created: a business unit already has an environment called deploy/);
    expect(plan.errors.join("\n")).toMatch(/a business unit already has a tool server called sentry/);
    await expect(as(initech, () => applyConfigFor(initech, doc))).rejects.toThrow(/a business unit already has/);
    // Nothing was written, and the unit's own are untouched.
    expect((await system.select().from(s.environments).where(eq(s.environments.organizationId, o))).map((e) => e.name)).toEqual(["deploy"]);
    expect(await events(o)).toHaveLength(0);
  });

  describe("workspaces and ownership rules (gustwork#218)", () => {
    const FILE = `
version: 1
teams:
  - name: Payments
  - name: Risk
ownershipRules:
  - { name: risk, match: acme/risk-*, team: Risk }
workspaces:
  - { name: payments-api, repo: acme/payments-api, team: Payments, requiredApprovals: 2, reviewers: [security] }
  - { name: docs, repo: acme/docs, baseBranch: trunk, fixFindings: true, readyWhenGreen: true }
`;
    let hooli: Actor;
    const rows = () => system.select().from(s.workspaces).where(eq(s.workspaces.organizationId, hooli.organizationId));
    const teamId = async (name: string) => (await system.select().from(s.teams).where(eq(s.teams.name, name))).find((t) => t.organizationId === hooli.organizationId)!.id;

    beforeAll(async () => {
      hooli = await person("Hooli", "owner");
    });

    it("creates workspaces and rules in one apply, and exports them back to a file that plans cleanly", async () => {
      state.synced = [];
      const plan = await as(hooli, () => applyConfigFor(hooli, parseConfig(FILE)));
      expect(summarizeConfigPlan(plan)).toBe("5 to create, 0 to update, 0 to delete");
      const ws = await rows();
      expect(ws.find((w) => w.name === "payments-api")).toMatchObject({ repo: "acme/payments-api", teamId: await teamId("Payments"), requiredApprovals: 2, review: { reviewers: ["security"] }, createdBy: hooli.id, managedByRule: null });
      expect(ws.find((w) => w.name === "docs")).toMatchObject({ baseBranch: "trunk", teamId: null, requiredApprovals: null, fixFindings: true, readyWhenGreen: true });
      expect(ws.find((w) => w.name === "payments-api")).toMatchObject({ fixFindings: false, readyWhenGreen: false });
      expect(state.synced.sort()).toEqual(ws.map((w) => w.id).sort());
      const [rule] = await system.select().from(s.ownershipRules).where(eq(s.ownershipRules.organizationId, hooli.organizationId));
      expect(rule).toMatchObject({ name: "risk", pattern: "acme/risk-*", teamId: await teamId("Risk") });
      const yaml = configToYaml(await as(hooli, () => exportConfig(hooli, ["teams", "ownershipRules", "workspaces"])));
      expect(yaml).toContain("- name: risk\n    match: acme/risk-*\n    team: Risk");
      expect((await as(hooli, () => planConfigFor(hooli, parseConfig(yaml)))).changes).toEqual([]);
    });

    it("moves and removes workspaces in one transaction, and refuses to remove one with a run going", async () => {
      const docs = (await rows()).find((w) => w.name === "docs")!;
      const [session] = await system.insert(s.sessions).values({ organizationId: hooli.organizationId, workspaceId: docs.id, title: "t" }).returning();
      const [run] = await system.insert(s.runs).values({ organizationId: hooli.organizationId, workspaceId: docs.id, sessionId: session!.id, blueprint: "b", model: "m", harness: "h", status: "running" }).returning();
      const moved = parseConfig(FILE.replace("team: Payments, requiredApprovals", "team: Risk, requiredApprovals").replace(/  - \{ name: docs.*\n/, "  - { name: web, repo: acme/web }\n"));
      const refused = await as(hooli, () => planConfigFor(hooli, moved));
      expect(refused.errors).toEqual(["The workspace docs can't be removed: a run is still queued or running in it. Wait for them to finish or cancel them, then apply again."]);
      await expect(as(hooli, () => applyConfigFor(hooli, moved))).rejects.toThrow(/can't be removed/);
      expect((await rows()).map((w) => w.name).sort()).toEqual(["docs", "payments-api"]);

      await system.update(s.runs).set({ status: "succeeded" }).where(eq(s.runs.id, run!.id));
      const plan = await as(hooli, () => applyConfigFor(hooli, moved));
      expect(plan.changes.map((c) => `${c.action} ${c.name}`)).toEqual(["update payments-api", "create web", "delete docs"]);
      expect((await rows()).map((w) => [w.name, w.teamId]).sort()).toEqual([["payments-api", await teamId("Risk")], ["web", null]]);
      const log = (await events(hooli.organizationId)).filter((e) => e.action === "config.applied").sort((x, y) => +x.createdAt - +y.createdAt).at(-1)!;
      expect(log.changes).toEqual([
        { field: "Workspace payments-api: team", before: "Payments", after: "Risk" },
        { field: "Workspace web", before: null, after: "Created" },
        { field: "Workspace docs", before: "Existed", after: null },
      ]);
    });

    it("leaves workspaces a rule manages out of the file, and they follow the rule's team", async () => {
      const [rule] = await system.select().from(s.ownershipRules).where(eq(s.ownershipRules.organizationId, hooli.organizationId));
      await system.insert(s.workspaces).values({ organizationId: hooli.organizationId, name: "acme/risk-models", repo: "acme/risk-models", teamId: rule!.teamId, managedByRule: rule!.id });
      const exported = await as(hooli, () => exportConfig(hooli, ["workspaces"]));
      expect(exported.workspaces!.map((w) => w.name)).toEqual(["payments-api", "web"]);
      // Applying the file without it doesn't remove it; naming it in the file is refused.
      expect((await as(hooli, () => planConfigFor(hooli, exported))).changes).toEqual([]);
      const claimed = { workspaces: [...exported.workspaces!, parseConfigItem("workspaces", "acme/risk-models", { repo: "acme/risk-models", team: "Payments" })] };
      expect((await as(hooli, () => planConfigFor(hooli, claimed))).errors).toEqual([
        "The workspace acme/risk-models is managed by the ownership rule risk, so it can't be in the workspaces section. Remove it from the file, or remove the rule first.",
      ]);
      // The rule moves to Payments: its workspace goes with it, in the same audit event.
      await as(hooli, () => applyConfigItem(hooli, "ownershipRules", "risk", parseConfigItem("ownershipRules", "risk", { match: "acme/risk-*", team: "Payments" })));
      const managed = (await rows()).find((w) => w.name === "acme/risk-models")!;
      expect(managed.teamId).toBe(await teamId("Payments"));
      const log = (await events(hooli.organizationId)).filter((e) => e.action === "config.applied").sort((x, y) => +x.createdAt - +y.createdAt).at(-1)!;
      expect(log.changes).toContainEqual({ field: "Workspace acme/risk-models: team", before: "Risk", after: "Payments" });
      // A team a rule uses can't be deleted; removing the rule lets its workspace be managed by hand.
      expect((await as(hooli, () => planConfigFor(hooli, { teams: [{ name: "Risk", access: {} }] }))).errors).toContain(
        "The team Payments can't be deleted: the ownership rule risk gives it repositories. Remove or change the rule first.",
      );
      await as(hooli, () => applyConfigItem(hooli, "ownershipRules", "risk", null));
      expect((await rows()).find((w) => w.name === "acme/risk-models")).toMatchObject({ managedByRule: null, teamId: managed.teamId });
    });

    /** A new organization with teams Risk and Platform, rule `risk` on Risk, and its workspace acme/risk-ledger. */
    async function ruleWithWorkspace(orgName: string) {
      const owner = await person(orgName, "owner");
      const o = owner.organizationId;
      await as(owner, () => applyConfigFor(owner, parseConfig("version: 1\nteams: [{ name: Risk }, { name: Platform }]\nownershipRules: [{ name: risk, match: acme/risk-*, team: Risk }]")));
      const team = async (name: string) => (await system.select().from(s.teams).where(eq(s.teams.organizationId, o))).find((t) => t.name === name)!.id;
      const [rule] = await system.select().from(s.ownershipRules).where(eq(s.ownershipRules.organizationId, o));
      const [ws] = await system.insert(s.workspaces).values({ organizationId: o, name: "acme/risk-ledger", repo: "acme/risk-ledger", teamId: rule!.teamId, managedByRule: rule!.id }).returning();
      return { owner, o, risk: await team("Risk"), platform: await team("Platform"), ws: ws! };
    }
    const toPlatform = (match = "acme/risk-*") => parseConfigItem("ownershipRules", "risk", { match, team: "Platform" });

    it("won't move a rule's workspaces to another business unit's team, as moving them by hand wouldn't", async () => {
      const { owner, o, risk, platform, ws } = await ruleWithWorkspace("Vandelay");
      const [treasury] = await system.insert(s.businessUnits).values({ organizationId: o, name: "Treasury" }).returning();
      const [retail] = await system.insert(s.businessUnits).values({ organizationId: o, name: "Retail" }).returning();
      await system.update(s.teams).set({ unitId: treasury!.id }).where(eq(s.teams.id, risk));
      await system.update(s.teams).set({ unitId: retail!.id }).where(eq(s.teams.id, platform));
      await system.insert(s.repositoryOwners).values({ organizationId: o, pattern: "acme/risk-ledger", unitId: treasury!.id });
      const before = (await events(o)).length;

      await expect(as(owner, () => applyConfigItem(owner, "ownershipRules", "risk", toPlatform()))).rejects.toThrow(/can't be applied/);
      expect((await as(owner, () => planConfigFor(owner, { ownershipRules: [toPlatform()] }))).errors).toEqual([
        "The ownership rule risk can't move the workspace acme/risk-ledger to Platform: Platform can't use acme/risk-ledger: it belongs to the Treasury business unit. Keep the rule's team, or narrow its pattern so it no longer matches acme/risk-ledger.",
      ]);
      const [still] = await system.select().from(s.workspaces).where(eq(s.workspaces.id, ws.id));
      expect(still).toMatchObject({ teamId: risk, managedByRule: ws.managedByRule });
      expect(await events(o)).toHaveLength(before);

      // A pattern that no longer matches it releases the workspace where it is instead of moving it.
      await as(owner, () => applyConfigItem(owner, "ownershipRules", "risk", toPlatform("acme/risk-models")));
      const [released] = await system.select().from(s.workspaces).where(eq(s.workspaces.id, ws.id));
      expect(released).toMatchObject({ teamId: risk, managedByRule: null });
    });

    it("holds budget floors when a rule's workspaces follow it to a new team", async () => {
      const { owner, o, risk, ws } = await ruleWithWorkspace("Kramerica");
      await system.insert(s.budgets).values({ organizationId: o, scope: "team", teamId: risk, amountUsd: 100, blocks: true, setByOrganization: true });
      const deskAdmin = { ...owner, role: resolveRole("r", [{ id: "r", name: "Workspace admin", description: "", basedOn: "viewer", permissions: ["manage_workspaces"] }]) };
      const errors = (await as(deskAdmin, () => planConfigFor(deskAdmin, { ownershipRules: [toPlatform()] }))).errors;
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/^The ownership rule risk can't move the workspace acme\/risk-ledger to Platform: /);
      await expect(as(deskAdmin, () => applyConfigItem(deskAdmin, "ownershipRules", "risk", toPlatform()))).rejects.toThrow(/can't be applied/);
      // Someone who manages the organization's budgets may.
      await as(owner, () => applyConfigItem(owner, "ownershipRules", "risk", toPlatform()));
      const [moved] = await system.select().from(s.workspaces).where(eq(s.workspaces.id, ws.id));
      expect(moved!.teamId).not.toBe(risk);
    });

    it("still exports the rest when workspaces can't be, instead of refusing a plain export", async () => {
      const pendant = await person("Pendant", "owner");
      const o = pendant.organizationId;
      await as(pendant, () => applyConfigFor(pendant, parseConfig("version: 1\nteams: [{ name: Payments }]")));
      // Names default to the repository and nothing makes them unique.
      await system.insert(s.workspaces).values([
        { organizationId: o, name: "API", repo: "acme/api" },
        { organizationId: o, name: "API", repo: "acme/api-v2" },
      ]);
      const plain = await as(pendant, () => exportDefaultConfig(pendant));
      expect(plain.config.teams!.map((t) => t.name)).toEqual(["Payments"]);
      expect(plain.config).not.toHaveProperty("workspaces");
      expect(plain.sections).not.toContain("workspaces");
      expect(plain.sections).toContain("ownershipRules");
      expect(plain.notes).toEqual(["Left out workspaces: Two workspaces are called API. Configuration identifies them by name: rename or remove one first."]);
      // Asking for the section by name still says why it can't be exported.
      await expect(as(pendant, () => exportConfig(pendant, ["workspaces"]))).rejects.toThrow(/Two workspaces are called API/);

      // A role with every other section's permission exports as it did before workspaces were a section.
      const others = CONFIG_SECTIONS.map(configPermission).filter((p) => p !== "manage_workspaces");
      const custom = { ...pendant, role: resolveRole("r", [{ id: "r", name: "Config reader", description: "", basedOn: "viewer", permissions: [...new Set(others)] }]) };
      const limited = await as(custom, () => exportDefaultConfig(custom));
      expect(limited.sections).toEqual(CONFIG_SECTIONS.filter((x) => x !== "ownershipRules" && x !== "workspaces"));
      expect(limited.notes).toEqual(["Left out ownershipRules and workspaces: your role can't manage workspaces."]);
    });
  });
});
