/**
 * Configuration as code (docs/config-as-code.md): the document `gustwork config export`
 * writes and `gustwork config apply` reads, and the plan that compares it with an install.
 *
 * Pure functions only. The web app reads the current state from the database, asks
 * `planConfig` what would change, and executes the plan (apps/web/lib/config.ts).
 *
 * - Objects are identified by name, never by database id, so a file exported from one
 *   install applies to another.
 * - Every section is optional. A section that is present is the whole truth for that kind
 *   of object: anything the install has that the section doesn't list is deleted. A section
 *   that is absent is left alone.
 * - Secrets are never in the document. A key is written as `secretRef: <name>`, and its
 *   value is supplied when applying.
 */
import { parse, stringify } from "yaml";
import { z } from "zod";
import { ALERT_LEVELS } from "./budgets";

/** The budgets config as code covers. Person and business unit budgets (gustwork#224) are set in the web app only, and an apply leaves them alone. */
export const CONFIG_BUDGET_SCOPES = ["org", "team", "provider"] as const;
import { CODE_SEARCH_SERVER } from "./code-search";
import { RESOURCE_KINDS } from "./access";
import { agentProblem, cloudBaseUrl, PROVIDER_AUTHS, PROVIDER_KINDS, providerNeedsSecret, type ProviderSettings, resolveProvider, usesWorkerIdentity } from "./provider-kinds";
import { isBuiltinRole, isPermission, normalizePermissions, type AnyPermission } from "./permissions";
import { SERVER_NAME } from "./tools";
import { CODE_HOST_KINDS, isRepoPath } from "./code-host";
import { AUTO_REVIEW_MODES } from "./auto-review";
import { MAX_REVIEW_COMMENTS, REVIEW_DEFAULTS, SEVERITIES } from "./review";
import { MAX_REQUIRED_APPROVALS } from "./approvals";
import { normalizeRepo, parseRepoPattern } from "./repos";

export const CONFIG_SECTIONS = ["providers", "environments", "mcpServers", "roles", "teams", "budgets", "reviewers", "ownershipRules", "workspaces"] as const;
export type ConfigSection = (typeof CONFIG_SECTIONS)[number];
export const isConfigSection = (s: string): s is ConfigSection => (CONFIG_SECTIONS as readonly string[]).includes(s);

const text = (max: number) => z.string().trim().min(1).max(max);
const url = z.string().trim().refine((u) => /^https?:\/\/\S+$/.test(u), "must be a URL starting with http:// or https://");
const names = z.array(text(120)).transform((list) => [...new Set(list)].sort());

/** A secret, by reference: the name its value is supplied under when applying. */
const secret = z.strictObject({
  secretRef: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/, "may only use letters, numbers, dots, dashes and underscores"),
});

const usd = z.number().min(0);

const provider = z
  .strictObject({
    name: text(120),
    /** What the provider is: an API endpoint, or a cloud platform (provider-kinds.ts). */
    kind: z.enum(PROVIDER_KINDS).default("api"),
    /** The API agents speak. Left out, a cloud kind's own: Anthropic for Bedrock and Vertex, OpenAI-compatible for Azure. */
    protocol: z.enum(["anthropic", "openai"]).optional(),
    /** Left out for Bedrock and Vertex: the region's endpoint. */
    baseUrl: url.optional(),
    region: text(60).optional(),
    project: text(80).optional(),
    apiVersion: text(40).optional(),
    /** "environment": the worker's own cloud identity. "key": the secret in `apiKey`. */
    auth: z.enum(PROVIDER_AUTHS).optional(),
    accessKeyId: text(128).optional(),
    models: z.array(text(200)).min(1),
    enabled: z.boolean().default(true),
    /** Models the gateway tries, in order, when this provider fails. Each names a provider in this install. */
    fallbacks: z.array(z.strictObject({ provider: text(120), model: text(200) })).default([]),
    /** USD per million tokens, by model. `cacheRead` and `cacheWrite`: what cached input and writing to the cache cost. */
    prices: z.record(z.string(), z.strictObject({ input: usd, output: usd, cacheRead: usd.optional(), cacheWrite: usd.optional() })).default({}),
    /** Leave out for keyless local servers and for cloud providers that use the worker's identity. */
    apiKey: secret.optional(),
  })
  .transform(({ region, project, apiVersion, auth, accessKeyId, ...p }, ctx) => {
    const r = resolveProvider({ ...p, settings: { region, project, apiVersion, auth, accessKeyId } });
    if (!r.ok) {
      ctx.addIssue({ code: "custom", message: r.message, path: [r.field] });
      return z.NEVER;
    }
    return { ...p, protocol: r.value.protocol, baseUrl: r.value.baseUrl, ...r.value.settings };
  });

/** A provider's cloud settings, as the database keeps them. */
export const providerSettings = ({ region, project, apiVersion, auth, accessKeyId }: ProviderConfig): ProviderSettings =>
  Object.fromEntries(Object.entries({ region, project, apiVersion, auth, accessKeyId }).filter(([, v]) => v !== undefined));

const environment = z.strictObject({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "must be lowercase letters, numbers and dashes"),
  image: z.string().trim().min(1).max(500).regex(/^\S+$/, "can't contain spaces"),
  description: z.string().trim().default(""),
  /** Hosts sandboxes may reach besides the model gateway and the git host. Leave out for the built-in list. */
  allowedHosts: z.array(z.string().trim().min(1)).optional(),
  poolSize: z.number().int().min(0).max(20).default(2),
  snapshotIntervalMinutes: z.number().int().min(0).max(24 * 60).default(30),
  hourlyRateUsd: z.number().min(0).max(1000).optional(),
  default: z.boolean().default(false),
});

const mcpServer = z.strictObject({
  name: z
    .string()
    .regex(SERVER_NAME, "may use a-z, 0-9, - and _")
    .refine((n) => n !== CODE_SEARCH_SERVER, `is Gustwork's own code search; register the server under another name`),
  url,
  description: z.string().trim().default(""),
  enabled: z.boolean().default(true),
  /** The `Authorization` header the tool gateway adds upstream. */
  authorization: secret.optional(),
});

const role = z.strictObject({
  name: text(60).refine((n) => !isBuiltinRole(n.toLowerCase()), "is the name of a built-in role"),
  description: z.string().trim().max(200).default(""),
  basedOn: z.enum(["admin", "member", "viewer"]).default("member"),
  permissions: z.array(z.string().refine(isPermission, "is not a permission a custom role can hold")).transform((p) => normalizePermissions(p) as string[]),
});

const team = z.strictObject({
  name: text(120),
  /**
   * What the team's workspaces may use, by name. A kind that is left out means everything in
   * the organization (docs/access-and-budgets.md). Membership is not configuration: people join
   * through invites and single sign-on.
   */
  access: z.strictObject({ models: names.optional(), environments: names.optional(), tools: names.optional() }).default({}),
});

const budget = z
  .strictObject({
    scope: z.enum(CONFIG_BUDGET_SCOPES),
    /** The team or provider the budget covers. Not used for the organization's own budget. */
    name: text(120).optional(),
    amountUsd: z.number().int().positive(),
    alertAt: z
      .array(z.number().refine((n) => (ALERT_LEVELS as readonly number[]).includes(n), `must be one of ${ALERT_LEVELS.join(", ")}`))
      .default([80, 100])
      .transform((a) => [...new Set(a)].sort((x, y) => x - y)),
    blocks: z.boolean().default(false),
    notifyLeads: z.boolean().default(true),
    notifyAdmins: z.boolean().default(false),
    /** A Slack incoming webhook that also gets each alert. */
    slackWebhook: secret.optional(),
  })
  .refine((b) => (b.scope === "org") === (b.name === undefined), { error: "needs a name for a team or provider budget, and none for the org budget", path: ["name"] });

const reviewer = z.strictObject({
  /** A reviewer preset: a file name in prompts/reviewers/, without ".md". */
  name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "must be a reviewer's name, like security"),
  /** The prompt real reviews use instead of the built-in file. */
  prompt: z.string().min(1).max(100_000),
});

/**
 * A workspace (gustwork#218): one repository, its base branch, the team that owns it, its plan
 * approval rule, its review settings and what a run does before it asks for a review. What hangs off a workspace (docs sources, Slack channels,
 * issue tracker projects, commit identity) stays in the web app. Workspaces an ownership rule
 * manages are not in this section: they follow their rule.
 */
const workspace = z.strictObject({
  name: text(120),
  /** As the code host names it: "acme/payments-api", or "group/subgroup/project" on GitLab. */
  repo: z.string().trim().min(3).max(300).regex(/^[^\s/]+(\/[^\s/]+)+$/, "must be a repository like acme/payments-api"),
  /** Only when the install connects more than one code host. Left out: the install's default. */
  codeHost: z.enum(CODE_HOST_KINDS).optional(),
  baseBranch: text(250).default("main"),
  /** The team, by name. Left out: no team (the organization's). */
  team: text(120).optional(),
  /** Plan approvals before hand-off: 0 to 3, or "auto" for the organization's setting. */
  requiredApprovals: z.union([z.literal("auto"), z.number().int().min(0).max(MAX_REQUIRED_APPROVALS)]).default("auto"),
  authorCanApprove: z.boolean().default(false),
  allowApprovalOverride: z.boolean().default(true),
  /** Which pull requests get an automatic AI review. */
  autoReview: z.enum(AUTO_REVIEW_MODES).default("agent"),
  autoReviewDrafts: z.boolean().default(false),
  autoReviewBots: z.boolean().default(false),
  /** Reviewer presets instead of the blueprint's list. Empty: the blueprint's. */
  reviewers: names.default([]),
  requestChanges: z.boolean().default(false),
  minSeverity: z.enum(SEVERITIES as ["blocking", "should_fix", "nit"]).default(REVIEW_DEFAULTS.minSeverity),
  maxComments: z.number().int().min(0).max(MAX_REVIEW_COMMENTS).default(REVIEW_DEFAULTS.maxComments),
  /** "Ready for review": the agent gets one attempt at the blocking findings of the review of its own pull request. */
  fixFindings: z.boolean().default(false),
  /** "Ready for review": the run marks its pull request ready once CI passed and the review has nothing blocking. */
  readyWhenGreen: z.boolean().default(false),
});

/**
 * An ownership rule (gustwork#218, ownership.ts): repositories matching `match` belong to `team`.
 * Each App sync gives a new matching repository a workspace on that team.
 */
const ownershipRule = z.strictObject({
  name: text(120),
  /** A repository ("acme/payments-api") or a pattern ("acme/risk-*"). */
  match: z.string().transform((v, ctx) => {
    try {
      return parseRepoPattern(v);
    } catch (e) {
      ctx.addIssue({ code: "custom", message: (e as Error).message });
      return z.NEVER;
    }
  }),
  team: text(120),
});

const ITEM = { providers: provider, environments: environment, mcpServers: mcpServer, roles: role, teams: team, budgets: budget, reviewers: reviewer, ownershipRules: ownershipRule, workspaces: workspace } as const;

export type ProviderConfig = z.infer<typeof provider>;
export type EnvironmentConfig = z.infer<typeof environment>;
export type McpServerConfig = z.infer<typeof mcpServer>;
export type RoleConfig = z.infer<typeof role>;
export type TeamConfig = z.infer<typeof team>;
export type BudgetConfig = z.infer<typeof budget>;
export type ReviewerConfig = z.infer<typeof reviewer>;
export type WorkspaceConfig = z.infer<typeof workspace>;
export type OwnershipRuleConfig = z.infer<typeof ownershipRule>;

/** Every section, as the install has it. */
export interface FullConfig {
  providers: ProviderConfig[];
  environments: EnvironmentConfig[];
  mcpServers: McpServerConfig[];
  roles: RoleConfig[];
  teams: TeamConfig[];
  budgets: BudgetConfig[];
  reviewers: ReviewerConfig[];
  ownershipRules: OwnershipRuleConfig[];
  workspaces: WorkspaceConfig[];
}
export type ConfigItem<S extends ConfigSection = ConfigSection> = FullConfig[S][number];
/** A configuration document: any subset of the sections. */
export type Config = Partial<FullConfig>;

/** What identifies an object within its section: its name, or for a budget what it covers ("org", "team:Payments"). */
export function configKey(section: ConfigSection, item: ConfigItem): string {
  if (section !== "budgets") return (item as { name: string }).name;
  const b = item as BudgetConfig;
  return b.scope === "org" ? "org" : `${b.scope}:${b.name}`;
}

/** The fields of each section that hold a secret reference. */
export const CONFIG_SECRETS: Record<ConfigSection, readonly string[]> = {
  providers: ["apiKey"],
  environments: [],
  mcpServers: ["authorization"],
  roles: [],
  teams: [],
  budgets: ["slackWebhook"],
  reviewers: [],
  ownershipRules: [],
  workspaces: [],
};

const LABEL: Record<ConfigSection, string> = {
  providers: "provider",
  environments: "environment",
  mcpServers: "tool server",
  roles: "role",
  teams: "team",
  budgets: "budget",
  reviewers: "reviewer",
  ownershipRules: "ownership rule",
  workspaces: "workspace",
};
export const configLabel = (s: ConfigSection) => LABEL[s];

/** Thrown for anything wrong with a configuration: bad YAML, an unknown field, a plan that can't be applied. Safe to show. */
export class ConfigError extends Error {
  constructor(
    message: string,
    readonly problems: string[] = [],
  ) {
    super(problems.length ? `${message}\n${problems.map((p) => `- ${p}`).join("\n")}` : message);
    this.name = "ConfigError";
  }
}

const sortItems = <S extends ConfigSection>(section: S, items: ConfigItem<S>[]) => [...items].sort((a, b) => configKey(section, a).localeCompare(configKey(section, b)));

const list = <S extends ConfigSection>(section: S) =>
  z
    .array(ITEM[section])
    .superRefine((items, ctx) => {
      const seen = new Set<string>();
      for (const it of items) {
        const key = configKey(section, it as ConfigItem);
        if (seen.has(key)) ctx.addIssue({ code: "custom", message: `"${key}" is listed twice` });
        seen.add(key);
      }
    })
    .transform((items) => sortItems(section, items as ConfigItem<S>[]))
    .optional();

const document = z.strictObject({
  version: z.literal(1),
  providers: list("providers"),
  environments: list("environments").refine((envs) => !envs || envs.filter((e) => e.default).length <= 1, "only one environment can be the default"),
  mcpServers: list("mcpServers"),
  roles: list("roles"),
  teams: list("teams"),
  budgets: list("budgets"),
  reviewers: list("reviewers"),
  ownershipRules: list("ownershipRules"),
  workspaces: list("workspaces"),
});

const issues = (error: z.ZodError) =>
  error.issues.map((i) => {
    const path = i.path.map((p) => (typeof p === "number" ? `[${p}]` : `.${String(p)}`)).join("").replace(/^\./, "");
    return path ? `${path}: ${i.message}` : i.message;
  });

/**
 * Validates and normalizes a document (YAML text or an already parsed object): defaults filled
 * in, lists sorted by name, permissions with their dependencies. Throws a ConfigError listing
 * every problem with its path.
 */
export function parseConfig(input: unknown): Config {
  let doc = input;
  if (typeof input === "string") {
    try {
      doc = parse(input);
    } catch (e) {
      throw new ConfigError(`The configuration is not valid YAML: ${(e as Error).message}`);
    }
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new ConfigError("The configuration must be a YAML document that starts with `version: 1`.");
  const result = document.safeParse(doc);
  if (!result.success) throw new ConfigError("The configuration is not valid:", issues(result.error));
  const { version: _version, ...config } = result.data;
  return config;
}

/** Validates one object, as the admin API receives it. `key` comes from the URL and wins over the body. */
export function parseConfigItem<S extends ConfigSection>(section: S, key: string, input: unknown): ConfigItem<S> {
  const body: Record<string, unknown> = input && typeof input === "object" && !Array.isArray(input) ? { ...input } : {};
  if (section === "budgets") {
    const [scope, ...rest] = key.split(":");
    body.scope = scope;
    if (rest.length) body.name = rest.join(":");
    else delete body.name;
  } else body.name = key;
  const result = ITEM[section].safeParse(body);
  if (!result.success) throw new ConfigError(`That ${LABEL[section]} is not valid:`, issues(result.error));
  return result.data as ConfigItem<S>;
}

/** One object without the values that only repeat a default, so files and API answers stay short. */
export function compactConfigItem(section: ConfigSection, item: ConfigItem): Record<string, unknown> {
  const out: Record<string, unknown> = { ...item };
  const drop = (k: string, isDefault: (v: unknown) => boolean) => {
    if (out[k] === undefined || isDefault(out[k])) delete out[k];
  };
  const empty = (v: unknown) => (Array.isArray(v) ? v.length === 0 : !!v && typeof v === "object" && Object.keys(v).length === 0);
  drop("description", (v) => v === "");
  if (section === "providers") {
    drop("fallbacks", empty);
    drop("prices", empty);
    // What the kind implies is left out: a cloud's regional endpoint, and "api" itself.
    const p = item as ProviderConfig;
    if (p.kind !== "api" && p.kind !== "azure_openai") drop("baseUrl", (v) => v === cloudBaseUrl(p.kind as "bedrock" | "vertex", providerSettings(p)));
    drop("kind", (v) => v === "api");
  }
  if (section === "environments") drop("default", (v) => v === false);
  if (section === "teams") drop("access", (v) => Object.values(v as object).every((x) => x === undefined));
  if (section === "workspaces") {
    const defaults = workspace.parse({ name: "x", repo: "x/x" }) as Record<string, unknown>;
    for (const k of Object.keys(defaults)) if (k !== "name" && k !== "repo" && k !== "baseBranch") drop(k, (v) => same(v, defaults[k]));
  }
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

const HEADER = `# Gustwork configuration (docs/config-as-code.md).
# Preview changes with \`gustwork config plan <file>\` and apply them with \`gustwork config apply <file>\`.
# A section listed here is managed completely: objects missing from it are deleted.
# Remove a section to leave that kind of object alone. Keys are references, never values:
# supply the value of \`secretRef: anthropic-key\` as GUSTWORK_CONFIG_SECRET_ANTHROPIC_KEY.
`;

export function configToYaml(config: Config): string {
  const doc: Record<string, unknown> = { version: 1 };
  for (const s of CONFIG_SECTIONS) {
    const items = config[s] as ConfigItem[] | undefined;
    if (items) doc[s] = items.map((i) => compactConfigItem(s, i));
  }
  return HEADER + stringify(doc, { lineWidth: 0 });
}

/** The environment variable the CLI reads a secret from: `anthropic-key` → `GUSTWORK_CONFIG_SECRET_ANTHROPIC_KEY`. */
export const secretEnvName = (ref: string) => `GUSTWORK_CONFIG_SECRET_${ref.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;

/** The reference an export gives a stored secret: provider "Anthropic", field `apiKey` → `anthropic-api-key`. */
export function defaultSecretRef(key: string, field: string): string {
  const slug = (s: string) => s.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return `${slug(key) || "secret"}-${slug(field)}`;
}

/** Every secret reference a document uses. */
export function configSecretRefs(config: Config): string[] {
  const refs = new Set<string>();
  for (const s of CONFIG_SECTIONS) {
    for (const item of (config[s] ?? []) as ConfigItem[]) {
      for (const f of CONFIG_SECRETS[s]) {
        const ref = (item as unknown as Record<string, { secretRef: string } | undefined>)[f]?.secretRef;
        if (ref) refs.add(ref);
      }
    }
  }
  return [...refs].sort();
}

// ── The plan ────────────────────────────────────────────────────────────────

export interface ConfigFieldChange {
  field: string;
  /** Readable values. A secret is only ever "Set" or "Replaced". */
  before: string | null;
  after: string | null;
}

export interface ConfigChange {
  section: ConfigSection;
  action: "create" | "update" | "delete";
  /** The object's key (`configKey`). */
  name: string;
  /** For updates: what differs. */
  fields: ConfigFieldChange[];
  /** Secret fields whose stored value must be written ("set") or removed ("clear"). */
  secrets: Record<string, "set" | "clear">;
}

export interface ConfigPlan {
  changes: ConfigChange[];
  /** Reasons the configuration can't be applied as written. */
  errors: string[];
  /** Secret references that need a value and have none. */
  missingSecrets: string[];
  /** Worth knowing, but nothing blocks. */
  notes: string[];
}

/**
 * The stored value of each secret, by `secretSlot`: null when there is none. The planner
 * compares supplied values with these, so applying an unchanged secret is not an update.
 */
export type StoredSecrets = ReadonlyMap<string, string | null>;
export const secretSlot = (section: ConfigSection, key: string, field: string) => `${section}/${key}/${field}`;

const show = (v: unknown): string | null => {
  if (v === undefined || v === null) return null;
  if (typeof v === "string") return v;
  if (Array.isArray(v) && v.every((x) => typeof x === "string" || typeof x === "number")) return v.join(", ") || "None";
  return JSON.stringify(v);
};
/** JSON with object keys in order, so two values compare equal whatever order their keys were written in. */
const stable = (v: unknown): string =>
  v && typeof v === "object" && !Array.isArray(v)
    ? `{${Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => `${JSON.stringify(k)}:${stable(x)}`).join(",")}}`
    : Array.isArray(v)
      ? `[${v.map(stable).join(",")}]`
      : JSON.stringify(v ?? null);
const same = (a: unknown, b: unknown) => stable(a) === stable(b);

/**
 * Compares the install with a configuration. Only sections present in `desired` are compared.
 * `secrets` holds the values supplied for secret references. The result does not depend on the
 * order of the file, and has no changes when nothing differs.
 */
export function planConfig(current: FullConfig, stored: StoredSecrets, desired: Config, secrets: Readonly<Record<string, string>> = {}): ConfigPlan {
  const plan: ConfigPlan = { changes: [], errors: [], missingSecrets: [], notes: [] };

  for (const section of CONFIG_SECTIONS) {
    const want = desired[section] as ConfigItem[] | undefined;
    if (!want) continue;
    const have = new Map((current[section] as ConfigItem[]).map((i) => [configKey(section, i), i]));
    for (const item of want) {
      const name = configKey(section, item);
      const before = have.get(name) as Record<string, unknown> | undefined;
      const after = item as Record<string, unknown>;
      have.delete(name);
      const change: ConfigChange = { section, action: before ? "update" : "create", name, fields: [], secrets: {} };
      for (const field of new Set([...Object.keys(before ?? {}), ...Object.keys(after)])) {
        if (CONFIG_SECRETS[section].includes(field)) continue;
        // A reviewer's prompt is long: say that it changed, not what it says.
        if (before && !same(before[field], after[field])) {
          change.fields.push(field === "prompt" ? { field, before: "The previous prompt", after: "A new prompt" } : { field, before: show(before[field]), after: show(after[field]) });
        }
      }
      for (const field of CONFIG_SECRETS[section]) {
        const ref = (after[field] as { secretRef: string } | undefined)?.secretRef;
        const had = stored.get(secretSlot(section, name, field)) ?? null;
        if (!ref) {
          if (had !== null) (change.fields.push({ field, before: "Set", after: null }), (change.secrets[field] = "clear"));
          continue;
        }
        const value = secrets[ref];
        if (value === undefined || value === "") {
          if (had === null) plan.missingSecrets.push(ref);
          else plan.notes.push(`No value was supplied for the secret "${ref}", so the ${LABEL[section]} ${name} keeps its stored one.`);
        } else if (value !== had) {
          change.fields.push({ field, before: had === null ? null : "Set", after: had === null ? "Set" : "Replaced" });
          change.secrets[field] = "set";
        }
      }
      if (!before || change.fields.length) plan.changes.push(change);
    }
    for (const name of have.keys()) plan.changes.push({ section, action: "delete", name, fields: [], secrets: {} });
  }

  plan.missingSecrets = [...new Set(plan.missingSecrets)].sort();
  for (const ref of plan.missingSecrets) plan.errors.push(`The secret "${ref}" has no value. Set ${secretEnvName(ref)} and run this again.`);
  plan.errors.push(...referenceProblems(current, desired));
  for (const p of desired.providers ?? []) {
    const unfit = agentProblem({ kind: p.kind, protocol: p.protocol, settings: providerSettings(p) });
    if (unfit) plan.notes.push(`Provider ${p.name}: ${unfit.message}`);
  }
  return plan;
}

/** Sections refer to each other by name; this checks the result still fits together. */
function referenceProblems(current: FullConfig, desired: Config): string[] {
  const errors: string[] = [];
  const providers = desired.providers ?? current.providers;
  const byName = new Map(providers.map((p) => [p.name, p]));
  const known = {
    models: new Set(byName.keys()),
    environments: new Set((desired.environments ?? current.environments).map((e) => e.name)),
    tools: new Set((desired.mcpServers ?? current.mcpServers).map((t) => t.name)),
  };
  const teams = new Set((desired.teams ?? current.teams).map((t) => t.name));

  // The document schema says this too; a configuration built in code does not pass through it.
  const defaults = (desired.environments ?? []).filter((e) => e.default).map((e) => e.name);
  if (defaults.length > 1) errors.push(`Only one environment can be the default, and ${defaults.length} are marked as it: ${defaults.join(", ")}.`);

  for (const p of desired.providers ?? []) {
    const shape = { kind: p.kind, settings: providerSettings(p) };
    if (providerNeedsSecret(shape) && !p.apiKey) errors.push(`Provider ${p.name} uses stored credentials (auth: key), so it needs an apiKey with a secretRef.`);
    if (usesWorkerIdentity(shape) && p.apiKey) errors.push(`Provider ${p.name} uses the worker's own identity (auth: environment), so it stores no secret. Remove its apiKey, or set auth: key.`);
    for (const f of p.fallbacks) {
      const target = byName.get(f.provider);
      if (!target || !target.models.includes(f.model)) errors.push(`Provider ${p.name} falls back to ${f.model} on ${f.provider}, which is not a registered model.`);
      else if (target.protocol !== p.protocol) errors.push(`Provider ${p.name} falls back to ${f.model} on ${f.provider}, which speaks another API, so agents could not use it.`);
    }
  }
  const kindNoun = { models: "provider", environments: "environment", tools: "tool server" } as const;
  for (const t of desired.teams ?? []) {
    for (const kind of RESOURCE_KINDS) {
      for (const n of t.access[kind] ?? []) if (!known[kind].has(n)) errors.push(`Team ${t.name} may use the ${kindNoun[kind]} ${n}, which doesn't exist.`);
    }
  }
  for (const r of desired.ownershipRules ?? []) if (!teams.has(r.team)) errors.push(`The ownership rule ${r.name} gives repositories to the team ${r.team}, which doesn't exist.`);
  // A team that is going away can't keep rules that hand it repositories.
  if (desired.teams && !desired.ownershipRules) {
    for (const r of current.ownershipRules) if (!teams.has(r.team)) errors.push(`The team ${r.team} can't be deleted: the ownership rule ${r.name} gives it repositories. Remove or change the rule first.`);
  }
  const before = new Map(current.workspaces.map((w) => [w.name, w]));
  for (const w of desired.workspaces ?? []) {
    if (w.team && !teams.has(w.team)) errors.push(`The workspace ${w.name} belongs to the team ${w.team}, which doesn't exist.`);
    if (w.codeHost && !isRepoPath(w.codeHost, w.repo)) errors.push(`The workspace ${w.name}: ${w.repo} is not a repository path on ${w.codeHost}.`);
    const was = before.get(w.name);
    if (was && (normalizeRepo(was.repo) !== normalizeRepo(w.repo) || (was.codeHost ?? null) !== (w.codeHost ?? null))) {
      errors.push(`The workspace ${w.name} can't change its repository or code host. Give the new one another name: the old workspace is then removed and a new one added.`);
    }
  }
  for (const b of desired.budgets ?? []) {
    if (b.scope === "team" && !teams.has(b.name!)) errors.push(`A budget covers the team ${b.name}, which doesn't exist.`);
    if (b.scope === "provider" && !byName.has(b.name!)) errors.push(`A budget covers the provider ${b.name}, which doesn't exist.`);
  }
  return [...new Set(errors)];
}

export const configPlanEmpty = (plan: ConfigPlan) => plan.changes.length === 0;

/** "2 to create, 1 to update, 0 to delete", or once applied "2 created, 1 updated, 0 deleted". */
export function summarizeConfigPlan(plan: Pick<ConfigPlan, "changes">, done = false): string {
  const n = (a: ConfigChange["action"]) => plan.changes.filter((c) => c.action === a).length;
  return done ? `${n("create")} created, ${n("update")} updated, ${n("delete")} deleted` : `${n("create")} to create, ${n("update")} to update, ${n("delete")} to delete`;
}

/** The plan as text, one line per object: `+` create, `~` update, `-` delete. */
export function formatConfigPlan(plan: ConfigPlan): string {
  const lines: string[] = [];
  const sign = { create: "+", update: "~", delete: "-" } as const;
  for (const section of CONFIG_SECTIONS) {
    for (const c of plan.changes.filter((x) => x.section === section)) {
      lines.push(`${sign[c.action]} ${LABEL[section]} ${c.name}`);
      if (c.action === "update") for (const f of c.fields) lines.push(`    ${f.field}: ${f.before ?? "(none)"} → ${f.after ?? "(none)"}`);
    }
  }
  if (lines.length) lines.push("");
  lines.push(configPlanEmpty(plan) ? "No changes. The install matches the configuration." : `Plan: ${summarizeConfigPlan(plan)}.`);
  for (const n of plan.notes) lines.push(`Note: ${n}`);
  for (const e of plan.errors) lines.push(`Error: ${e}`);
  return lines.join("\n");
}

const SECTION_PERMISSION: Record<ConfigSection, AnyPermission> = {
  providers: "manage_models",
  environments: "manage_environments",
  mcpServers: "manage_tools",
  roles: "manage_members",
  teams: "manage_members",
  budgets: "manage_budgets",
  reviewers: "manage_reviewers",
  ownershipRules: "manage_workspaces",
  workspaces: "manage_workspaces",
};
/** The permission that reading or changing a section needs. */
export const configPermission = (s: ConfigSection) => SECTION_PERMISSION[s];

/**
 * Every permission a plan needs, as in the web app: the section's own, and for a team's access
 * the permission to manage all three kinds it hands out.
 */
export function configPlanPermissions(plan: Pick<ConfigPlan, "changes">, desired: Config): AnyPermission[] {
  const out = new Set<AnyPermission>();
  for (const c of plan.changes) {
    out.add(SECTION_PERMISSION[c.section]);
    const access = c.section === "teams" ? desired.teams?.find((t) => t.name === c.name)?.access : undefined;
    const grants = c.action === "create" ? !!access && RESOURCE_KINDS.some((k) => access[k]) : c.fields.some((f) => f.field === "access");
    if (c.section === "teams" && grants) for (const p of ["manage_models", "manage_environments", "manage_tools"] as const) out.add(p);
  }
  return [...out];
}

/** The audit log's before and after rows for an applied plan: one per created or deleted object, one per changed field. */
export function configAuditChanges(plan: Pick<ConfigPlan, "changes">): { field: string; before: string | null; after: string | null }[] {
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  return plan.changes.flatMap((c) => {
    const what = `${cap(LABEL[c.section])} ${c.name}`;
    if (c.action === "create") return [{ field: what, before: null, after: "Created" }];
    if (c.action === "delete") return [{ field: what, before: "Existed", after: null }];
    // "key" rather than the field's own name: the audit log blanks values of fields named like a secret.
    return c.fields.map((f) => ({ field: `${what}: ${CONFIG_SECRETS[c.section].includes(f.field) ? "stored key" : f.field}`, before: f.before, after: f.after }));
  });
}
