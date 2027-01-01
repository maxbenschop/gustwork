import { describe, expect, it } from "vitest";
import {
  ConfigError,
  configAuditChanges,
  configPlanPermissions,
  configSecretRefs,
  configToYaml,
  defaultSecretRef,
  formatConfigPlan,
  parseConfig,
  parseConfigItem,
  planConfig,
  secretEnvName,
  secretSlot,
  summarizeConfigPlan,
  type Config,
  type FullConfig,
} from "../src/index";

const YAML = `
version: 1
providers:
  - name: OpenRouter
    protocol: openai
    baseUrl: https://openrouter.ai/api/v1
    models: [gpt-5]
    apiKey: { secretRef: openrouter-key }
  - name: Anthropic
    protocol: anthropic
    baseUrl: https://api.anthropic.com
    models: [claude-sonnet-5-5, claude-opus-5-5]
    prices: { claude-opus-5-5: { output: 25, input: 5 } }
    apiKey: { secretRef: anthropic-key }
environments:
  - name: default
    image: ghcr.io/acme/sandbox:latest
    default: true
mcpServers:
  - name: sentry
    url: https://mcp.sentry.dev/mcp
    authorization: { secretRef: sentry-token }
roles:
  - name: Release manager
    basedOn: viewer
    permissions: [hand_off]
teams:
  - name: Payments
    access: { models: [Anthropic], tools: [] }
budgets:
  - scope: team
    name: Payments
    amountUsd: 500
    blocks: true
  - scope: org
    amountUsd: 2000
reviewers:
  - name: security
    prompt: Review for security problems.
`;

const EMPTY: FullConfig = { providers: [], environments: [], mcpServers: [], roles: [], teams: [], budgets: [], reviewers: [], ownershipRules: [], workspaces: [] };
const SECRETS = { "openrouter-key": "or-1", "anthropic-key": "an-1", "sentry-token": "Bearer s-1" };

/** The install after `config` was applied to an empty one, with the secrets it stored. */
function applied(config: Config, secrets: Record<string, string>) {
  const full = { ...EMPTY, ...config } as FullConfig;
  const stored = new Map<string, string | null>();
  for (const p of full.providers) if (p.apiKey) stored.set(secretSlot("providers", p.name, "apiKey"), secrets[p.apiKey.secretRef]!);
  for (const t of full.mcpServers) if (t.authorization) stored.set(secretSlot("mcpServers", t.name, "authorization"), secrets[t.authorization.secretRef]!);
  return { full, stored };
}

describe("parseConfig", () => {
  it("fills in defaults, sorts by name and adds the permissions a permission needs", () => {
    const c = parseConfig(YAML);
    expect(c.providers!.map((p) => p.name)).toEqual(["Anthropic", "OpenRouter"]);
    expect(c.providers![0]).toMatchObject({ enabled: true, fallbacks: [], prices: { "claude-opus-5-5": { input: 5, output: 25 } } });
    expect(c.environments![0]).toMatchObject({ poolSize: 2, snapshotIntervalMinutes: 30, description: "" });
    expect(c.roles![0]!.permissions).toEqual(["view_workspaces", "start_sessions", "hand_off"]);
    expect(c.budgets!.map((b) => b.scope)).toEqual(["org", "team"]);
    expect(c.budgets![0]).toMatchObject({ alertAt: [80, 100], blocks: false, notifyLeads: true });
  });

  it("takes what the cache costs with a price (gustwork#399)", () => {
    const priced = (price: string) => parseConfig(YAML.replace("{ output: 25, input: 5 }", price)).providers![0]!.prices["claude-opus-5-5"];
    expect(priced("{ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }")).toEqual({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 });
    expect(priced("{ input: 0, output: 0 }")).toEqual({ input: 0, output: 0 });
    expect(() => priced("{ input: 2, output: 10, cacheRead: -1 }")).toThrow(ConfigError);
  });

  it("leaves a section that is not in the file out, so it stays unmanaged", () => {
    expect(parseConfig("version: 1\nteams: []")).toEqual({ teams: [] });
  });

  it("reports every problem with its path", () => {
    const bad = `version: 1
providers:
  - { name: A, protocol: grpc, baseUrl: ftp://x, models: [] }
  - { name: A, protocol: openai, baseUrl: https://x, models: [m], apiKey: sk-live-123 }
roles:
  - { name: Admin, permissions: [transfer_ownership] }
budgets:
  - { scope: team, amountUsd: 10 }
colour: blue
`;
    const err = (() => {
      try {
        parseConfig(bad);
      } catch (e) {
        return e as ConfigError;
      }
    })()!;
    expect(err).toBeInstanceOf(ConfigError);
    const text = err.problems.join("\n");
    expect(text).toMatch(/providers\[0\]\.protocol/);
    expect(text).toMatch(/providers\[0\]\.baseUrl: must be a URL/);
    expect(text).toMatch(/providers\[1\]\.apiKey/); // a key's value is never accepted, only a reference
    expect(text).toMatch(/roles\[0\]\.name: is the name of a built-in role/);
    expect(text).toMatch(/roles\[0\]\.permissions\[0\]: is not a permission a custom role can hold/);
    expect(text).toMatch(/budgets\[0\]\.name/);
    expect(text).toMatch(/colour/);
  });

  it("refuses the same name twice, two default environments, and a document without a version", () => {
    expect(() => parseConfig("version: 1\nteams: [{ name: A }, { name: A }]")).toThrow(/"A" is listed twice/);
    expect(() => parseConfig("version: 1\nenvironments: [{ name: a, image: i, default: true }, { name: b, image: i, default: true }]")).toThrow(/only one environment/);
    expect(() => parseConfig("teams: []")).toThrow(ConfigError);
    expect(() => parseConfig("- nope")).toThrow(/version: 1/);
    expect(() => parseConfig("a: [")).toThrow(/not valid YAML/);
  });

  it("validates one object for the admin API, with the key from the URL", () => {
    expect(parseConfigItem("budgets", "team:Payments", { amountUsd: 5 })).toMatchObject({ scope: "team", name: "Payments", amountUsd: 5 });
    expect(parseConfigItem("budgets", "org", { amountUsd: 5, name: "ignored" })).not.toHaveProperty("name");
    expect(parseConfigItem("mcpServers", "sentry", { name: "other", url: "https://x" }).name).toBe("sentry");
    expect(() => parseConfigItem("mcpServers", "code_search", { url: "https://x" })).toThrow(/code search/);
  });
});

describe("configToYaml", () => {
  it("round-trips: what it writes parses back to the same configuration", () => {
    const c = parseConfig(YAML);
    const yaml = configToYaml(c);
    expect(parseConfig(yaml)).toEqual(c);
    expect(yaml).toMatch(/^# Gustwork configuration/);
    // Defaults are left out, so the file stays short.
    expect(yaml).not.toMatch(/fallbacks|description/);
  });

  it("names the environment variable and default reference of a secret", () => {
    expect(secretEnvName("anthropic-key")).toBe("GUSTWORK_CONFIG_SECRET_ANTHROPIC_KEY");
    expect(defaultSecretRef("provider Anthropic", "apiKey")).toBe("provider-anthropic-api-key");
    expect(configSecretRefs(parseConfig(YAML))).toEqual(["anthropic-key", "openrouter-key", "sentry-token"]);
  });
});

describe("planConfig", () => {
  const desired = parseConfig(YAML);

  it("creates everything on an empty install", () => {
    const plan = planConfig(EMPTY, new Map(), desired, SECRETS);
    expect(plan.errors).toEqual([]);
    expect(summarizeConfigPlan(plan)).toBe("9 to create, 0 to update, 0 to delete");
    expect(plan.changes.every((c) => c.action === "create")).toBe(true);
    expect(plan.changes.find((c) => c.name === "Anthropic")!.secrets).toEqual({ apiKey: "set" });
  });

  it("is idempotent: applying it again changes nothing, with or without the secrets at hand", () => {
    const { full, stored } = applied(desired, SECRETS);
    expect(planConfig(full, stored, desired, SECRETS).changes).toEqual([]);
    const without = planConfig(full, stored, desired, {});
    expect(without.changes).toEqual([]);
    expect(without.errors).toEqual([]);
    expect(without.notes).toHaveLength(3);
    expect(formatConfigPlan(without)).toMatch(/^No changes\. The install matches the configuration\./);
  });

  it("does not depend on the order things are written in", () => {
    const { full, stored } = applied(desired, SECRETS);
    const shuffled = parseConfig(YAML.replace("models: [claude-sonnet-5-5, claude-opus-5-5]\n    prices: { claude-opus-5-5: { output: 25, input: 5 } }", "prices: { claude-opus-5-5: { input: 5, output: 25 } }\n    models: [claude-sonnet-5-5, claude-opus-5-5]"));
    expect(planConfig(full, stored, shuffled, SECRETS).changes).toEqual([]);
  });

  it("lists creates, updates with their fields, and deletes", () => {
    const { full, stored } = applied(desired, SECRETS);
    const next = parseConfig(
      YAML.replace("models: [gpt-5]", "models: [gpt-5, gpt-5-mini]")
        .replace("  - name: sentry\n    url: https://mcp.sentry.dev/mcp\n    authorization: { secretRef: sentry-token }", "  - name: linear\n    url: https://mcp.linear.app/mcp")
        .replace("amountUsd: 2000", "amountUsd: 3000"),
    );
    const plan = planConfig(full, stored, next, SECRETS);
    expect(plan.changes.map((c) => `${c.action} ${c.section} ${c.name}`)).toEqual(["update providers OpenRouter", "create mcpServers linear", "delete mcpServers sentry", "update budgets org"]);
    expect(plan.changes[0]!.fields).toEqual([{ field: "models", before: "gpt-5", after: "gpt-5, gpt-5-mini" }]);
    const text = formatConfigPlan(plan);
    expect(text).toContain("~ provider OpenRouter\n    models: gpt-5 → gpt-5, gpt-5-mini");
    expect(text).toContain("+ tool server linear");
    expect(text).toContain("- tool server sentry");
    expect(text).toContain("Plan: 1 to create, 2 to update, 1 to delete.");
  });

  it("leaves sections that are not in the file alone", () => {
    const { full, stored } = applied(desired, SECRETS);
    expect(planConfig(full, stored, { roles: [] }, {}).changes).toEqual([{ section: "roles", action: "delete", name: "Release manager", fields: [], secrets: {} }]);
  });

  it("replaces a key only when its value changed, removes one that is no longer referenced, and never shows a value", () => {
    const { full, stored } = applied(desired, SECRETS);
    const rotated = planConfig(full, stored, desired, { ...SECRETS, "anthropic-key": "an-2" });
    expect(rotated.changes).toEqual([{ section: "providers", action: "update", name: "Anthropic", fields: [{ field: "apiKey", before: "Set", after: "Replaced" }], secrets: { apiKey: "set" } }]);
    expect(JSON.stringify(rotated)).not.toContain("an-2");

    const removed = planConfig(full, stored, parseConfig(YAML.replace("    apiKey: { secretRef: anthropic-key }\n", "")), SECRETS);
    expect(removed.changes[0]).toMatchObject({ name: "Anthropic", fields: [{ field: "apiKey", before: "Set", after: null }], secrets: { apiKey: "clear" } });
  });

  it("refuses to create something whose secret has no value, and says which variable to set", () => {
    const plan = planConfig(EMPTY, new Map(), desired, { "anthropic-key": "an-1" });
    expect(plan.missingSecrets).toEqual(["openrouter-key", "sentry-token"]);
    expect(plan.errors[0]).toBe('The secret "openrouter-key" has no value. Set GUSTWORK_CONFIG_SECRET_OPENROUTER_KEY and run this again.');
  });

  it("checks that names used across sections exist once the plan is applied", () => {
    const broken = parseConfig(`version: 1
providers:
  - { name: A, protocol: anthropic, baseUrl: https://a, models: [m], fallbacks: [{ provider: B, model: x }, { provider: C, model: m }, { provider: B, model: m }] }
  - { name: B, protocol: openai, baseUrl: https://b, models: [m] }
teams:
  - { name: T, access: { environments: [gone], models: [A] } }
budgets:
  - { scope: team, name: Nobody, amountUsd: 1 }
  - { scope: provider, name: Gone, amountUsd: 1 }
`);
    const { errors } = planConfig(EMPTY, new Map(), broken, {});
    expect(errors).toEqual([
      "Provider A falls back to x on B, which is not a registered model.",
      "Provider A falls back to m on C, which is not a registered model.",
      "Provider A falls back to m on B, which speaks another API, so agents could not use it.",
      "Team T may use the environment gone, which doesn't exist.",
      "A budget covers the provider Gone, which doesn't exist.",
      "A budget covers the team Nobody, which doesn't exist.",
    ]);
    // A team in the file may name a provider that is only in the install.
    const { full } = applied(desired, SECRETS);
    expect(planConfig(full, new Map(), { teams: [{ name: "X", access: { models: ["Anthropic"] } }] }, {}).errors).toEqual([]);
  });

  it("refuses two default environments in a configuration that never went through the document schema", () => {
    const env = (name: string) => ({ name, image: "i", description: "", poolSize: 2, snapshotIntervalMinutes: 30, default: true });
    expect(planConfig(EMPTY, new Map(), { environments: [env("a"), env("b")] }, {}).errors).toEqual(["Only one environment can be the default, and 2 are marked as it: a, b."]);
    expect(planConfig(EMPTY, new Map(), { environments: [env("a")] }, {}).errors).toEqual([]);
  });

  it("needs each section's permission, and all three resource permissions to change a team's access", () => {
    const plan = planConfig(EMPTY, new Map(), desired, SECRETS);
    expect(configPlanPermissions(plan, desired).sort()).toEqual(["manage_budgets", "manage_environments", "manage_members", "manage_models", "manage_reviewers", "manage_tools"]);
    const teamOnly = { teams: [{ name: "Plain", access: {} }] };
    expect(configPlanPermissions(planConfig(EMPTY, new Map(), teamOnly, {}), teamOnly)).toEqual(["manage_members"]);
  });

  it("describes an applied plan for the audit log without a key's value or a field named like one", () => {
    const { full, stored } = applied(desired, SECRETS);
    const plan = planConfig(full, stored, parseConfig(YAML.replace("amountUsd: 2000", "amountUsd: 3000")), { ...SECRETS, "sentry-token": "Bearer s-2" });
    expect(configAuditChanges(plan)).toEqual([
      { field: "Tool server sentry: stored key", before: "Set", after: "Replaced" },
      { field: "Budget org: amountUsd", before: "2000", after: "3000" },
    ]);
    expect(configAuditChanges(planConfig(EMPTY, new Map(), { teams: [{ name: "T", access: {} }] }, {}))).toEqual([{ field: "Team T", before: null, after: "Created" }]);
  });

  describe("workspaces and ownership rules (gustwork#218)", () => {
    const FILE = `
version: 1
teams:
  - name: Payments
  - name: Risk
ownershipRules:
  - name: risk
    match: Acme/Risk-*
    team: Risk
workspaces:
  - name: payments-api
    repo: acme/payments-api
    team: Payments
    requiredApprovals: 2
  - name: docs
    repo: acme/docs
    baseBranch: trunk
`;

    it("reads workspaces with their defaults, and rules with a normalized pattern, and writes them back short", () => {
      const config = parseConfig(FILE);
      expect(config.ownershipRules).toEqual([{ name: "risk", match: "acme/risk-*", team: "Risk" }]);
      expect(config.workspaces?.[1]).toMatchObject({ name: "payments-api", team: "Payments", requiredApprovals: 2, baseBranch: "main", autoReview: "agent", allowApprovalOverride: true, reviewers: [], maxComments: 10, fixFindings: false, readyWhenGreen: false });
      const yaml = configToYaml(config);
      expect(yaml).toContain("  - name: payments-api\n    repo: acme/payments-api\n    baseBranch: main\n    team: Payments\n    requiredApprovals: 2\n");
      expect(yaml).not.toContain("autoReview");
      expect(parseConfig(yaml)).toEqual(config);
    });

    it("plans creating, moving and removing workspaces", () => {
      const config = parseConfig(FILE);
      const install = { ...EMPTY, ...config } as FullConfig;
      const moved = parseConfig(FILE.replace("    team: Payments\n    requiredApprovals: 2", "    team: Risk\n    requiredApprovals: 2").replace(/  - name: docs\n.*\n.*\n$/, "  - name: web\n    repo: acme/web\n"));
      const plan = planConfig(install, new Map(), moved, {});
      expect(plan.errors).toEqual([]);
      expect(formatConfigPlan(plan)).toBe(
        ["~ workspace payments-api", "    team: Payments → Risk", "+ workspace web", "- workspace docs", "", "Plan: 1 to create, 1 to update, 1 to delete."].join("\n"),
      );
      expect(configPlanPermissions(plan, moved)).toEqual(["manage_workspaces"]);
      expect(planConfig(install, new Map(), config, {}).changes).toEqual([]);
    });

    it("refuses unknown teams, a repository that changes under a name, and deleting a team a rule uses", () => {
      const install = { ...EMPTY, ...parseConfig(FILE) } as FullConfig;
      const broken = parseConfig(`
version: 1
ownershipRules:
  - { name: ledger, match: acme/ledger, team: Ledger }
workspaces:
  - { name: payments-api, repo: acme/payments-web, team: Payments }
  - { name: x, repo: acme/x, team: Nobody }
`);
      expect(planConfig(install, new Map(), broken, {}).errors).toEqual([
        "The ownership rule ledger gives repositories to the team Ledger, which doesn't exist.",
        "The workspace payments-api can't change its repository or code host. Give the new one another name: the old workspace is then removed and a new one added.",
        "The workspace x belongs to the team Nobody, which doesn't exist.",
      ]);
      expect(planConfig(install, new Map(), { teams: [{ name: "Payments", access: {} }] }, {}).errors).toEqual([
        "The team Risk can't be deleted: the ownership rule risk gives it repositories. Remove or change the rule first.",
      ]);
      expect(() => parseConfig("version: 1\nownershipRules:\n  - { name: bad, match: nope, team: Risk }\n")).toThrow(/ownershipRules\[0\]\.match: Enter a repository like/);
    });
  });
});
