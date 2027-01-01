import "server-only";
import {
  CONFIG_SECRETS,
  CONFIG_SECTIONS,
  ConfigError,
  RESOURCE_KINDS,
  check,
  checkGrantPermissions,
  configAuditChanges,
  configKey,
  configLabel,
  configPermission,
  configPlanPermissions,
  defaultSecretRef,
  imageProblem,
  imageRegistries,
  normalizePermissions,
  planConfig,
  secretSlot,
  summarizeConfigPlan,
  type BudgetConfig,
  type Config,
  type ConfigChange,
  type ConfigItem,
  type ConfigPlan,
  type ConfigSection,
  type EnvironmentConfig,
  type FullConfig,
  type McpServerConfig,
  type ProviderConfig,
  providerSettings,
  type ReviewerConfig,
  type RoleConfig,
  type TeamAccessConfig,
  type TeamConfig,
  type WorkspaceConfig,
  type OwnershipRuleConfig,
  type CodeHostKind,
  approvalRuleProblem,
  budgetFloorMoveProblem,
  checkRepo,
  isRepoPath,
  repoMatches,
  reviewLimits,
  secretProblem,
  storedWorkspaceCodeHost,
} from "@gustwork/core";
import {
  budgets,
  businessUnits,
  environments,
  groupMappings,
  identityProviders,
  isHosted,
  isSecretRef,
  loadRepoRules,
  loadTeamAccess,
  mcpServers,
  ownershipRules,
  providers,
  readStoredSecret,
  resolveExternalSecret,
  reviewerLive,
  reviewerVersions,
  roles,
  runs,
  sealSecret,
  secretInputProblem,
  slackWebhookProblem,
  teams,
  users,
  workspaces,
} from "@gustwork/db";
import { normalizeAllowlist } from "@gustwork/egress/allowlist";
import { hostedProviderProblem } from "./provider-input";
import { allowedHostsProblem, tenantUrlProblem } from "@gustwork/egress/guard";
import { and, count, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { ApiError } from "./api";
import { withAudit } from "./audit";
import { enforce, organization, type CurrentUser } from "./auth";
import { db } from "./db";
import { reviewerNames, savedReviewerNames } from "./reviewer-evals";
import { sameOrigin } from "./secret-origin";
import { assertBaseBranch } from "./base-branch";
import { codeHostKinds, repoOnOtherHost } from "./code-host";
import { assertRepoReachable } from "./github";
import { orgPolicy } from "./policy";
import { enqueueBlueprintSync } from "./queue";
import { UserError } from "./result";
import { addAzureDevOpsWebhooks } from "./azure-devops-webhooks";
import { addBitbucketWebhooks } from "./bitbucket-webhooks";
import { addGitLabWebhooks } from "./gitlab-webhooks";

/*
 * Configuration as code (docs/config-as-code.md): reads the organization's configuration as a
 * document, and applies one. `gustwork config` and the admin API (/api/v1/admin) both end here,
 * so they follow the same rules as the settings pages: the same permissions, the same checks
 * on URLs, images and hosts, and one audit event per apply.
 *
 * The comparing is done by `planConfig` in @gustwork/core; this file loads the current state,
 * checks what only the server can know, and executes the plan in one transaction.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Reader = Pick<typeof db, "select">;

const ACCESS_KINDS = RESOURCE_KINDS;

interface State {
  config: FullConfig;
  /** Stored secrets still encrypted, by `secretSlot`. */
  sealed: Map<string, string>;
  problems: string[];
  /** Environment and tool server names business units use. Names are unique in the organization, whoever owns the thing. */
  takenByUnits: { environments: Set<string>; mcpServers: Set<string> };
  /** Workspaces an ownership rule manages, by name, with the rule: they follow the rule, not the document (gustwork#218). */
  takenByRules: Map<string, string>;
  /** The install's default code host: a workspace on it is written without `codeHost`. */
  defaultHost: CodeHostKind;
  /** Every code host the install reaches, the default first. */
  hosts: readonly CodeHostKind[];
}

const secretRef = (section: ConfigSection, key: string, field: string, stored: string | null) => (stored ? { secretRef: defaultSecretRef(`${configLabel(section)} ${key}`, field) } : undefined);

/**
 * Reads every section the way a document writes it: names instead of ids, secrets as references.
 * Only what the organization owns: a business unit's own providers, environments and tools, its
 * cost centres and its admins are managed in the app and never written or removed by a document
 * (docs/business-units.md).
 */
async function loadState(q: Reader, organizationId: string, hosts: readonly CodeHostKind[]): Promise<State> {
  const defaultHost = hosts[0]!;
  // Sequential: `q` may be a transaction, which holds one connection.
  const provs = await q.select().from(providers).where(isNull(providers.unitId));
  const envs = await q.select().from(environments).where(isNull(environments.unitId));
  const tools = await q.select().from(mcpServers).where(isNull(mcpServers.unitId));
  const unitEnvs = await q.select({ name: environments.name }).from(environments).where(isNotNull(environments.unitId));
  const unitTools = await q.select({ name: mcpServers.name }).from(mcpServers).where(isNotNull(mcpServers.unitId));
  const roleRows = await q.select().from(roles).where(eq(roles.organizationId, organizationId));
  const teamRows = await q.select().from(teams).where(eq(teams.organizationId, organizationId));
  const budgetRows = await q.select().from(budgets).where(eq(budgets.organizationId, organizationId));
  const live = await q
    .select({ reviewer: reviewerLive.reviewer, prompt: reviewerVersions.prompt })
    .from(reviewerLive)
    .innerJoin(reviewerVersions, eq(reviewerLive.versionId, reviewerVersions.id))
    .where(eq(reviewerLive.organizationId, organizationId));
  const wsRows = await q.select().from(workspaces).where(eq(workspaces.organizationId, organizationId));
  const ruleRows = await q.select().from(ownershipRules).where(eq(ownershipRules.organizationId, organizationId));
  const sealed = new Map<string, string>();
  const problems: string[] = [];
  const keep = (section: ConfigSection, key: string, field: string, value: string | null) => {
    if (value) sealed.set(secretSlot(section, key, field), value);
    return secretRef(section, key, field, value);
  };
  const duplicates = (section: ConfigSection, keys: string[]) => {
    for (const k of new Set(keys.filter((x, i) => keys.indexOf(x) !== i))) problems.push(`Two ${configLabel(section)}s are called ${k}. Configuration identifies them by name: rename or remove one first.`);
  };
  const providerName = new Map(provs.map((p) => [p.id, p.name]));
  const names = { models: providerName, environments: new Map(envs.map((e) => [e.id, e.name])), tools: new Map(tools.map((t) => [t.id, t.name])) };
  const teamName = new Map(teamRows.map((t) => [t.id, t.name]));

  const config: FullConfig = {
    providers: provs.map((p): ProviderConfig => ({
      name: p.name,
      kind: p.kind,
      protocol: p.protocol,
      baseUrl: p.baseUrl,
      ...p.settings,
      models: p.models,
      enabled: p.enabled,
      // A fallback to a provider that was removed since is not part of the configuration.
      fallbacks: p.fallbacks.flatMap((f) => (providerName.has(f.providerId) ? [{ provider: providerName.get(f.providerId)!, model: f.model }] : [])),
      prices: p.prices,
      apiKey: keep("providers", p.name, "apiKey", p.apiKeyEnc),
    })),
    environments: envs.map((e): EnvironmentConfig => ({
      name: e.name,
      image: e.image,
      description: e.description,
      allowedHosts: e.allowedHosts ?? undefined,
      poolSize: e.poolSize,
      snapshotIntervalMinutes: e.snapshotIntervalMinutes,
      hourlyRateUsd: e.hourlyRateUsd ?? undefined,
      default: e.isDefault,
    })),
    mcpServers: tools.map((t): McpServerConfig => ({ name: t.name, url: t.url, description: t.description, enabled: t.enabled, authorization: keep("mcpServers", t.name, "authorization", t.authorizationEnc) })),
    roles: roleRows.map((r): RoleConfig => ({ name: r.name, description: r.description, basedOn: r.basedOn as RoleConfig["basedOn"], permissions: normalizePermissions(r.permissions) })),
    teams: teamRows.map((t): TeamConfig => {
      const access: TeamConfig["access"] = {};
      for (const kind of ACCESS_KINDS) {
        const ids = t.access[kind];
        if (ids != null) access[kind] = ids.flatMap((id) => (names[kind].has(id) ? [names[kind].get(id)!] : [])).sort();
      }
      return { name: t.name, access };
    }),
    budgets: budgetRows.flatMap((b): BudgetConfig[] => {
      // Person and business unit budgets aren't configuration (yet): left out, so an apply never touches them.
      if (b.scope === "person" || b.scope === "unit") return [];
      const name = b.scope === "team" ? teamName.get(b.teamId ?? "") : b.scope === "provider" ? providerName.get(b.providerId ?? "") : undefined;
      if (b.scope !== "org" && !name) return [];
      const key = b.scope === "org" ? "org" : `${b.scope}:${name}`;
      return [
        {
          scope: b.scope,
          name,
          amountUsd: b.amountUsd,
          alertAt: [...b.alertAt].sort((x, y) => x - y),
          blocks: b.blocks,
          notifyLeads: b.notifyLeads,
          notifyAdmins: b.notifyAdmins,
          slackWebhook: keep("budgets", key, "slackWebhook", b.slackWebhookEnc),
        },
      ];
    }),
    reviewers: live.map((r): ReviewerConfig => ({ name: r.reviewer, prompt: r.prompt })),
    // A rule's team is always there: deleting a team deletes its rules.
    ownershipRules: ruleRows.map((r): OwnershipRuleConfig => ({ name: r.name, match: r.pattern, team: teamName.get(r.teamId) ?? "" })),
    workspaces: wsRows
      .filter((w) => !w.managedByRule)
      .map((w): WorkspaceConfig => {
        const limits = reviewLimits(w.review);
        return {
          name: w.name,
          repo: w.repo,
          codeHost: w.codeHost && w.codeHost !== defaultHost ? w.codeHost : undefined,
          baseBranch: w.baseBranch,
          team: w.teamId ? teamName.get(w.teamId) : undefined,
          requiredApprovals: w.requiredApprovals ?? "auto",
          authorCanApprove: w.authorCanApprove,
          allowApprovalOverride: w.allowApprovalOverride,
          autoReview: w.autoReview,
          autoReviewDrafts: w.autoReviewDrafts,
          autoReviewBots: w.autoReviewBots,
          reviewers: [...new Set(w.review.reviewers ?? [])].sort(),
          requestChanges: !!w.review.requestChanges,
          minSeverity: limits.minSeverity,
          maxComments: limits.maxComments,
          fixFindings: w.fixFindings,
          readyWhenGreen: w.readyWhenGreen,
        };
      }),
  };
  for (const s of CONFIG_SECTIONS) {
    duplicates(s, (config[s] as ConfigItem[]).map((i) => configKey(s, i)));
    (config[s] as ConfigItem[]).sort((a, b) => configKey(s, a).localeCompare(configKey(s, b)));
  }
  const ruleName = new Map(ruleRows.map((r) => [r.id, r.name]));
  const takenByRules = new Map(wsRows.filter((w) => w.managedByRule).map((w) => [w.name, ruleName.get(w.managedByRule!) ?? ""]));
  return { config, sealed, problems, takenByUnits: { environments: new Set(unitEnvs.map((e) => e.name)), mcpServers: new Set(unitTools.map((t) => t.name)) }, takenByRules, defaultHost, hosts };
}

/** Refuses unless `actor` may manage every one of `sections`, recording the attempt like any other refusal. */
async function assertSections(actor: CurrentUser, sections: readonly ConfigSection[]) {
  for (const p of new Set(sections.map(configPermission))) await enforce(actor, check(actor, p), p, "cli");
}

/** The organization's configuration, or only some sections of it. Never contains a secret. */
export async function exportConfig(actor: CurrentUser, sections: readonly ConfigSection[] = CONFIG_SECTIONS): Promise<Config> {
  await assertSections(actor, sections);
  return exportSections(actor.organizationId, sections);
}

/**
 * The export for a service account token with `config:read`, which has no role to check sections
 * against: the scope is the permission. Never contains a secret.
 */
export async function exportConfigForService(organizationId: string, sections: readonly ConfigSection[]): Promise<Config> {
  return exportSections(organizationId, sections);
}

/**
 * Sections added after the rest (gustwork#218). A plain export (no `?sections`) worked before they
 * existed, so it still does: one the actor may not manage, or whose names aren't unique yet, is left
 * out with a note instead of refusing the whole export. Asking for one by name still refuses.
 */
const LATER_SECTIONS: readonly ConfigSection[] = ["ownershipRules", "workspaces"];

/** A plain export: the configuration, and what was left out of it and why. */
export interface DefaultExport {
  config: Config;
  sections: ConfigSection[];
  notes: string[];
}

/** `gustwork config export` without `--sections`. Never contains a secret. */
export async function exportDefaultConfig(actor: CurrentUser): Promise<DefaultExport> {
  const core = CONFIG_SECTIONS.filter((s) => !LATER_SECTIONS.includes(s));
  await assertSections(actor, core);
  const refused = LATER_SECTIONS.filter((s) => !check(actor, configPermission(s)).allowed);
  const notes = refused.length ? [`Left out ${refused.join(" and ")}: your role can't ${configPermission(refused[0]!).replace(/_/g, " ")}.`] : [];
  return exportLeniently(actor.organizationId, [...core, ...LATER_SECTIONS.filter((s) => !refused.includes(s))], notes);
}

/** The same for a service account token with `config:read`. */
export async function exportDefaultConfigForService(organizationId: string): Promise<DefaultExport> {
  return exportLeniently(organizationId, [...CONFIG_SECTIONS], []);
}

async function exportLeniently(organizationId: string, sections: ConfigSection[], notes: string[]): Promise<DefaultExport> {
  const { config, problems } = await loadState(db, organizationId, await codeHostKinds());
  const of = (s: ConfigSection) => problems.filter((p) => p.startsWith(`Two ${configLabel(s)}s`));
  const mine = sections.filter((s) => !LATER_SECTIONS.includes(s)).flatMap(of);
  if (mine.length) throw new ConfigError("The configuration can't be exported yet:", mine);
  const kept = sections.filter((s) => {
    const dup = of(s);
    if (dup.length) notes.push(`Left out ${s}: ${dup.join(" ")}`);
    return !dup.length;
  });
  return { config: Object.fromEntries(kept.map((s) => [s, config[s]])) as Config, sections: kept, notes };
}

async function exportSections(organizationId: string, sections: readonly ConfigSection[]): Promise<Config> {
  const { config, problems } = await loadState(db, organizationId, await codeHostKinds());
  const mine = problems.filter((p) => sections.some((s) => p.startsWith(`Two ${configLabel(s)}s`)));
  if (mine.length) throw new ConfigError("The configuration can't be exported yet:", mine);
  return Object.fromEntries(sections.map((s) => [s, config[s]])) as Config;
}

/** Host lists are stored normalized; a document may write them any way the settings page accepts. */
function normalize(desired: Config): Config {
  if (!desired.environments) return desired;
  return {
    ...desired,
    environments: desired.environments.map((e) => {
      if (!e.allowedHosts) return e;
      try {
        return { ...e, allowedHosts: normalizeAllowlist(e.allowedHosts) };
      } catch (err) {
        throw new ConfigError("The configuration is not valid:", [`Environment ${e.name}: ${(err as Error).message}`]);
      }
    }),
  };
}

/** A workspace on the install's default code host is written without one, as an export writes it. */
function withoutDefaultHost(desired: Config, host: CodeHostKind): Config {
  if (!desired.workspaces) return desired;
  return { ...desired, workspaces: desired.workspaces.map((w) => (w.codeHost === host ? { ...w, codeHost: undefined } : w)) };
}

const find = <S extends ConfigSection>(config: Config, section: S, key: string) => (config[section] as ConfigItem<S>[] | undefined)?.find((i) => configKey(section, i) === key);

/** What only the server can check about a change: the rules the settings pages enforce when saving. */
async function serverProblems(actor: CurrentUser, state: State, desired: Config, plan: ConfigPlan, secrets: Readonly<Record<string, string>>): Promise<string[]> {
  const out: string[] = [];
  // Presets, and reviewers saved in Gustwork (gustwork#220): configuration versions them but doesn't create them.
  const saved = desired.reviewers ? new Set(await savedReviewerNames()) : new Set<string>();
  const presets = desired.reviewers ? new Set([...(await reviewerNames()), ...saved]) : new Set<string>();
  for (const c of plan.changes) {
    const what = `${configLabel(c.section)} ${c.name}`;
    const before = find(state.config, c.section, c.name);
    const after = find(desired, c.section, c.name);
    // A unit's own things aren't in the plan's state, so a name one of them holds looks free here.
    if (c.action === "create" && (c.section === "environments" || c.section === "mcpServers") && state.takenByUnits[c.section].has(c.name)) {
      out.push(`The ${what} can't be created: a business unit already has ${c.section === "environments" ? "an environment" : "a tool server"} called ${c.name}, and names are unique in the organization. Pick another name, or rename the unit's.`);
    }
    if (c.action !== "delete" && after && (c.section === "providers" || c.section === "mcpServers")) {
      const field = CONFIG_SECRETS[c.section][0]!;
      const next = c.section === "providers" ? (after as ProviderConfig).baseUrl : (after as McpServerConfig).url;
      const previous = before ? (c.section === "providers" ? (before as ProviderConfig).baseUrl : (before as McpServerConfig).url) : next;
      const problem = await tenantUrlProblem(next);
      if (problem) out.push(`The ${what}: ${problem}`);
      const kindOf = (i: typeof after | undefined) => (c.section === "providers" && i ? (i as ProviderConfig).kind : "api");
      if (c.section === "providers") {
        const p = after as ProviderConfig;
        const hosted = hostedProviderProblem({ kind: p.kind, settings: providerSettings(p) });
        if (hosted) out.push(`The ${what}: ${hosted}`);
      }
      // A stored secret only goes to the server it was saved for (lib/secret-origin.ts).
      // Supplying the value again counts as entering it again, also when it equals the stored one.
      const ref = (after as unknown as Record<string, { secretRef: string } | undefined>)[field]?.secretRef;
      const keeps = state.sealed.has(secretSlot(c.section, c.name, field)) && !c.secrets[field] && !(ref && secrets[ref]);
      if (keeps && before && kindOf(before) !== kindOf(after)) out.push(`The ${what} changed its type, and its stored key is only used for the type it was saved for. Supply its value with this apply.`);
      else if (keeps && !sameOrigin(previous, next)) out.push(`The ${what} now points to another server, and its stored key is only used for the server it was saved for. Supply its value with this apply, or remove the key.`);
    }
    if (c.action !== "delete" && c.section === "environments" && after) {
      const e = after as EnvironmentConfig;
      if (isHosted() && e.image !== process.env.GUSTWORK_SANDBOX_IMAGE) {
        const problem = imageProblem(e.image, imageRegistries(process.env.GUSTWORK_IMAGE_REGISTRIES), process.env.GUSTWORK_K8S_SNAPSHOT_REPOSITORY);
        if (problem) out.push(`The ${what}: ${problem}`);
      }
      const hosts = e.allowedHosts ? allowedHostsProblem(e.allowedHosts) : null;
      if (hosts) out.push(`The ${what}: ${hosts}`);
    }
    if (c.section === "budgets" && c.secrets.slackWebhook === "set") {
      const value = secrets[(after as BudgetConfig).slackWebhook!.secretRef] ?? "";
      // Also for a reference: the secret it names must be a Slack webhook (the allowed-and-readable check is below).
      const problem = isSecretRef(value) && (await secretInputProblem(value)) ? null : await slackWebhookProblem(value);
      if (problem) out.push(`The ${what}: ${problem.replace(/\.$/, "")}.`);
    }
    // A value may be a reference to an external secret store: it must be allowed here and readable now.
    for (const [field, what_] of Object.entries(c.secrets)) {
      if (what_ !== "set") continue;
      const ref = (after as unknown as Record<string, { secretRef: string } | undefined>)[field]?.secretRef;
      const problem = ref && secrets[ref] ? await secretInputProblem(secrets[ref]) : null;
      if (problem) out.push(`The ${what}: ${problem}`);
      const unusable = c.section === "providers" && ref && secrets[ref] && !problem && secretProblem((after as ProviderConfig).kind, await resolveExternalSecret(secrets[ref]));
      if (unusable) out.push(`The ${what}: its ${unusable}.`);
    }
    if (c.section === "reviewers" && c.action !== "delete" && !presets.has(c.name)) out.push(`There is no reviewer called ${c.name}. Reviewers are the files in prompts/reviewers/ and the ones created under Admin > Reviewers.`);
    // Deleting resets a preset to its file; a saved reviewer has none, so it would be left with no prompt.
    if (c.section === "reviewers" && c.action === "delete" && saved.has(c.name)) out.push(`The reviewer ${c.name} was created under Admin > Reviewers. Configuration versions saved reviewers but doesn't remove them: list it in reviewers to apply this.`);
    if (c.section === "roles") {
      // Both what the role grants now and what it would grant must be within the actor's own permissions.
      const grant = checkGrantPermissions(actor, [...((before as RoleConfig | undefined)?.permissions ?? []), ...((after as RoleConfig | undefined)?.permissions ?? [])]);
      await enforce(actor, grant, "manage_members", "cli");
    }
  }

  out.push(...(await workspaceProblems(actor, state, desired, plan)));
  out.push(...(await ownershipRuleProblems(actor, desired, plan)));

  const deleted = (section: ConfigSection) => plan.changes.filter((c) => c.section === section && c.action === "delete").map((c) => c.name);
  if (deleted("roles").length || deleted("teams").length) {
    const [roleRows, teamRows, holders, mappings, idps] = await Promise.all([
      db.select({ id: roles.id, name: roles.name }).from(roles).where(eq(roles.organizationId, actor.organizationId)),
      db.select({ id: teams.id, name: teams.name }).from(teams).where(eq(teams.organizationId, actor.organizationId)),
      // Removed people too: restoring one keeps their role, as `deleteRole` in the web app assumes.
      db.select({ role: users.role, status: users.status }).from(users).where(eq(users.organizationId, actor.organizationId)),
      db.select({ role: groupMappings.role, teamId: groupMappings.teamId }).from(groupMappings).where(eq(groupMappings.organizationId, actor.organizationId)),
      db.select({ domainRoles: identityProviders.domainRoles }).from(identityProviders).where(eq(identityProviders.organizationId, actor.organizationId)),
    ]);
    for (const name of deleted("roles")) {
      const id = roleRows.find((r) => r.name === name)?.id;
      const mine = holders.filter((h) => h.role === id);
      const held = mine.length;
      const removed = mine.filter((h) => h.status !== "active").length;
      const among = removed ? ` (${removed === held ? "" : `${removed} of them `}removed from the organization, and restoring them brings the role back)` : "";
      if (held) out.push(`The role ${name} can't be deleted: ${held} ${held === 1 ? "person holds" : "people hold"} it${among}. Give them another role in People first.`);
      if (mappings.some((m) => m.role === id) || idps.some((p) => p.domainRoles?.some((d) => d.role === id))) out.push(`The role ${name} can't be deleted: sign-in uses it (a group mapping or a domain's fallback role). Change that in People > Sign-in first.`);
    }
    for (const name of deleted("teams")) {
      const id = teamRows.find((t) => t.name === name)?.id;
      if (mappings.some((m) => m.teamId === id)) out.push(`The team ${name} can't be deleted: a sign-in group mapping fills it. Remove the mapping in People > Sign-in first.`);
    }
  }
  return out;
}

/** Message of a check the web app's forms throw, as a plan problem. */
const problemOf = async (what: string, check: () => Promise<unknown>): Promise<string | null> => {
  try {
    await check();
    return null;
  } catch (e) {
    if (e instanceof UserError || e instanceof Error) return `The ${what}: ${e.message.replace(/\.?$/, ".")}`;
    throw e;
  }
};

/**
 * What creating, moving or changing a workspace must pass, as in the web app (createWorkspace and
 * setWorkspaceTeam in app/actions.ts): a code host the install reaches, a repository the App can
 * read and the team may use, a branch the repository has, the organization's approval floor and
 * budget floors. Deleting needs no run queued or running in it.
 */
async function workspaceProblems(actor: CurrentUser, state: State, desired: Config, plan: ConfigPlan): Promise<string[]> {
  const changes = plan.changes.filter((c) => c.section === "workspaces");
  if (!changes.length) return [];
  const out: string[] = [];
  const hosts = state.hosts;
  const [teamRows, repoRules, policy, units, rows] = await Promise.all([
    loadTeamAccess(db),
    loadRepoRules(db),
    orgPolicy(),
    db.select({ id: businessUnits.id, name: businessUnits.name }).from(businessUnits),
    db.select({ id: workspaces.id, name: workspaces.name, teamId: workspaces.teamId, submoduleRepos: workspaces.submoduleRepos }).from(workspaces).where(isNull(workspaces.managedByRule)),
  ]);
  const teamByName = new Map(teamRows.map((t) => [t.name, t]));
  const unitName = (id: string) => units.find((u) => u.id === id)?.name ?? "another";
  for (const c of changes) {
    const what = `workspace ${c.name}`;
    if (c.action === "delete") {
      const id = rows.find((w) => w.name === c.name)?.id;
      const [active] = id ? await db.select({ n: count() }).from(runs).where(and(eq(runs.workspaceId, id), inArray(runs.status, ["queued", "running", "taken_over"]))) : [];
      if (active?.n) out.push(`The ${what} can't be removed: ${active.n === 1 ? "a run is" : `${active.n} runs are`} still queued or running in it. Wait for them to finish or cancel them, then apply again.`);
      continue;
    }
    const w = find(desired, "workspaces", c.name) as WorkspaceConfig;
    const before = find(state.config, "workspaces", c.name) as WorkspaceConfig | undefined;
    const rule = state.takenByRules.get(c.name);
    if (c.action === "create" && rule !== undefined) {
      out.push(`The ${what} is managed by the ownership rule ${rule}, so it can't be in the workspaces section. Remove it from the file, or remove the rule first.`);
      continue;
    }
    const host = w.codeHost ?? state.defaultHost;
    if (!hosts.includes(host)) {
      out.push(`The ${what} is on ${host}, which this install isn't connected to.`);
      continue;
    }
    if (!isRepoPath(host, w.repo)) out.push(`The ${what}: ${w.repo} is not a repository path on ${host}.`);
    const team = w.team ? teamByName.get(w.team) : undefined;
    const moved = c.action === "create" || c.fields.some((f) => f.field === "team");
    if (c.action === "create") {
      if (hosts.length > 1) {
        const elsewhere = await repoOnOtherHost(w.repo, host);
        if (elsewhere) out.push(`The ${what}: a workspace on ${elsewhere} already uses ${w.repo}. Gustwork can't yet tell two repositories with the same path apart on two code hosts.`);
      }
      if (host === "github") {
        const p = await problemOf(what, () => assertRepoReachable(w.repo));
        if (p) out.push(p);
      }
    }
    if (moved) {
      // A team this apply creates has no business unit yet: it may use what the organization's teams may.
      const repos = [w.repo, ...(rows.find((r) => r.name === c.name)?.submoduleRepos ?? [])];
      for (const repo of repos) {
        const d = checkRepo(teamRows, team ? [team.id] : [], repo, repoRules, unitName);
        if (!d.allowed) out.push(`The ${what}: ${d.reason}`);
      }
    }
    if (c.action === "create" || c.fields.some((f) => f.field === "baseBranch")) {
      const p = await problemOf(what, () => assertBaseBranch(w.repo, w.baseBranch, "baseBranch", host));
      if (p) out.push(p);
    }
    const floor = approvalRuleProblem(policy, team?.unitId ?? null, { requiredApprovals: w.requiredApprovals === "auto" ? null : w.requiredApprovals, allowApprovalOverride: w.allowApprovalOverride });
    if (floor) out.push(`The ${what}: ${floor.message}`);
    // Budget floors (gustwork#190), as for a move in the web app.
    const fromTeam = before?.team ? teamByName.get(before.team) : undefined;
    if (c.action === "update" && moved) {
      const p = await budgetFloorProblem(actor, fromTeam, team);
      if (p) out.push(`The ${what}: ${p}`);
    }
  }
  return out;
}

/**
 * Budget floors (gustwork#190) for moving a workspace from one team to another, as `setWorkspaceTeam`
 * checks them in the web app: someone who doesn't manage budgets may only move one off a team the
 * organization set a budget on to a team held at least as tightly.
 */
async function budgetFloorProblem(actor: CurrentUser, from: { id: string; name: string } | undefined, to: { id: string; name: string } | undefined): Promise<string | null> {
  if (!from || check(actor, "manage_budgets").allowed) return null;
  const ids = [from.id, ...(to ? [to.id] : [])];
  const floors = await db.select({ teamId: budgets.teamId, amountUsd: budgets.amountUsd, blocks: budgets.blocks, setByOrganization: budgets.setByOrganization }).from(budgets).where(and(eq(budgets.scope, "team"), inArray(budgets.teamId, ids)));
  const fromBudgets = floors.filter((b) => b.teamId === from.id);
  if (!fromBudgets.some((b) => b.setByOrganization)) return null;
  return budgetFloorMoveProblem({ name: from.name, budgets: fromBudgets }, { name: to?.name ?? "no team", budgets: floors.filter((b) => to && b.teamId === to.id) });
}

/**
 * A rule's workspaces follow it to its new team (see `execute`), so changing a rule's team moves them,
 * and each move must pass what moving that workspace by hand would: the new team may use its repository
 * and submodule repositories (gustwork#186, #208), and the budget floors hold (gustwork#190). One that
 * fails refuses the change: the admin moves the rule's team only once its workspaces can follow.
 */
async function ownershipRuleProblems(actor: CurrentUser, desired: Config, plan: ConfigPlan): Promise<string[]> {
  const changes = plan.changes.filter((c) => c.section === "ownershipRules" && c.action === "update");
  if (!changes.length) return [];
  const out: string[] = [];
  const [teamRows, repoRules, units, rules] = await Promise.all([
    loadTeamAccess(db),
    loadRepoRules(db),
    db.select({ id: businessUnits.id, name: businessUnits.name }).from(businessUnits),
    db.select({ id: ownershipRules.id, name: ownershipRules.name }).from(ownershipRules).where(eq(ownershipRules.organizationId, actor.organizationId)),
  ]);
  const teamByName = new Map(teamRows.map((t) => [t.name, t]));
  const teamById = new Map(teamRows.map((t) => [t.id, t]));
  const unitName = (id: string) => units.find((u) => u.id === id)?.name ?? "another";
  for (const c of changes) {
    const r = find(desired, "ownershipRules", c.name) as OwnershipRuleConfig;
    const id = rules.find((x) => x.name === c.name)?.id;
    if (!id) continue;
    // A team this apply creates has no business unit yet: it may use what the organization's teams may.
    const to = teamByName.get(r.team);
    const managed = await db.select({ name: workspaces.name, repo: workspaces.repo, teamId: workspaces.teamId, submoduleRepos: workspaces.submoduleRepos }).from(workspaces).where(eq(workspaces.managedByRule, id));
    for (const w of managed) {
      // Released, not moved: its pattern no longer matches it.
      if (!repoMatches(r.match, w.repo)) continue;
      if (to && w.teamId === to.id) continue;
      const what = `ownership rule ${c.name} can't move the workspace ${w.name} to ${r.team}`;
      for (const repo of [w.repo, ...(w.submoduleRepos ?? [])]) {
        const d = checkRepo(teamRows, to ? [to.id] : [], repo, repoRules, unitName);
        if (!d.allowed) out.push(`The ${what}: ${d.reason} Keep the rule's team, or narrow its pattern so it no longer matches ${w.repo}.`);
      }
      const from = w.teamId ? teamById.get(w.teamId) : undefined;
      const floor = await budgetFloorProblem(actor, from, to);
      if (floor) out.push(`The ${what}: ${floor}`);
    }
  }
  return out;
}

interface Prepared {
  state: State;
  desired: Config;
  plan: ConfigPlan;
}

/** A configuration, or one worked out from what is there now (a single object put into its section). */
type Desired = Config | ((current: FullConfig) => Config);

async function prepare(actor: CurrentUser, input: Desired, secrets: Readonly<Record<string, string>>): Promise<Prepared> {
  const state = await loadState(db, actor.organizationId, await codeHostKinds());
  const desired = withoutDefaultHost(normalize(typeof input === "function" ? input(state.config) : input), state.defaultHost);
  const sections = CONFIG_SECTIONS.filter((s) => desired[s]);
  await assertSections(actor, sections);
  const stored = new Map<string, string | null>();
  // What was saved, not what it points to: a reference is compared as a reference.
  for (const [slot, enc] of state.sealed) stored.set(slot, await readStoredSecret(db, actor.organizationId, enc));
  const plan = planConfig(state.config, stored, desired, secrets);
  for (const p of configPlanPermissions(plan, desired)) await enforce(actor, check(actor, p), p, "cli");
  plan.errors.push(...state.problems.filter((p) => sections.some((s) => p.startsWith(`Two ${configLabel(s)}s`))), ...(await serverProblems(actor, state, desired, plan, secrets)));
  return { state, desired, plan };
}

/** What applying `desired` would change. Changes nothing. */
export async function planConfigFor(actor: CurrentUser, desired: Config, secrets: Readonly<Record<string, string>> = {}): Promise<ConfigPlan> {
  return (await prepare(actor, desired, secrets)).plan;
}

/**
 * Applies a configuration: every change in one transaction, recorded as one audit event.
 * Throws a ConfigError when the plan has errors; nothing is changed then. Applying a
 * configuration the install already matches changes and records nothing.
 */
export async function applyConfigFor(actor: CurrentUser, input: Desired, secrets: Readonly<Record<string, string>> = {}): Promise<ConfigPlan> {
  // A plan is made before the lock is held. When the configuration changed in between (another
  // apply, or an edit in the web app), the plan is made again from what is there now.
  for (let attempt = 1; ; attempt++) {
    try {
      return await applyOnce(actor, input, secrets);
    } catch (e) {
      if (!(e instanceof StalePlan)) throw e;
      if (attempt === 3) throw new ApiError(409, "The configuration kept changing while this was being applied. Nothing was changed: run it again.", "conflict");
    }
  }
}

/** The plan was made from a state that is no longer the one in the database. */
class StalePlan extends Error {}

/** Everything a plan depends on, to tell whether the state it was made from is still there. */
const fingerprint = (state: State) => JSON.stringify([state.config, [...state.sealed].sort(([a], [b]) => a.localeCompare(b))]);

async function applyOnce(actor: CurrentUser, input: Desired, secrets: Readonly<Record<string, string>>): Promise<ConfigPlan> {
  const { state, desired, plan } = await prepare(actor, input, secrets);
  if (plan.errors.length) throw new ConfigError("The configuration can't be applied:", plan.errors);
  if (!plan.changes.length) return plan;

  // Encrypt before the transaction: sealing reads the organization's data key through its own connection.
  const sealed = new Map<string, string>();
  for (const c of plan.changes) {
    for (const [field, what] of Object.entries(c.secrets)) {
      if (what !== "set") continue;
      const ref = (find(desired, c.section, c.name) as unknown as Record<string, { secretRef: string }>)[field]!.secretRef;
      sealed.set(secretSlot(c.section, c.name, field), await sealSecret(db, actor.organizationId, secrets[ref]!));
    }
  }
  const done = await withAudit(
    actor,
    async (tx) => {
      // One apply at a time per organization, so two of them can't interleave their halves.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`gustwork-config:${actor.organizationId}`}))`);
      // Holding the lock, the plan is only carried out against the state it was made from.
      if (fingerprint(await loadState(tx, actor.organizationId, state.hosts)) !== fingerprint(state)) throw new StalePlan();
      return execute(tx, actor, desired, plan, sealed, state.hosts);
    },
    (done) => ({
      action: "config.applied",
      changes: [...configAuditChanges(plan), ...done.audit],
      data: { summary: summarizeConfigPlan(plan, true), sections: [...new Set(plan.changes.map((c) => c.section))] },
    }),
    "cli",
  );
  const notes = await afterWorkspacesCreated(done.created);
  return notes.length ? { ...plan, notes: [...plan.notes, ...notes] } : plan;
}

/**
 * What creating a workspace in the web app also does, once the apply committed: read its blueprints,
 * and on GitLab, Bitbucket and Azure DevOps add Gustwork's webhook (GitHub's App has one install-wide).
 * A webhook that can't be added is a note: the workspace is there, without automatic reviews.
 */
async function afterWorkspacesCreated(created: Executed["created"]): Promise<string[]> {
  for (const w of created) await enqueueBlueprintSync(w.id);
  const notes: string[] = [];
  if (created.every((w) => w.host === "github")) return notes;
  const base = (await organization()).baseUrl || process.env.GUSTWORK_URL || "";
  const add = { gitlab: addGitLabWebhooks, bitbucket: addBitbucketWebhooks, "bitbucket-dc": addBitbucketWebhooks, "azure-devops": addAzureDevOpsWebhooks } as const;
  for (const [host, fn] of Object.entries(add)) {
    const repos = created.filter((w) => w.host === host).map((w) => w.repo);
    if (!repos.length) continue;
    const hooks = await fn(repos, base).catch((e: Error) => ({ failed: repos, reason: e.message }));
    if (hooks.failed.length) notes.push(`Gustwork couldn't add its webhook to ${hooks.failed.join(", ")}, so their changes aren't reviewed automatically: ${hooks.reason}`);
  }
  return notes;
}

/**
 * Creates or replaces one object (`item`), or deletes it (null), through the same plan and
 * checks as a whole configuration. Returns the plan; it is empty when nothing had to change.
 */
export async function applyConfigItem<S extends ConfigSection>(actor: CurrentUser, section: S, key: string, item: ConfigItem<S> | null, secrets: Readonly<Record<string, string>> = {}): Promise<ConfigPlan> {
  await assertSections(actor, [section]);
  const plan = await applyConfigFor(
    actor,
    (config) => {
      let rest = (config[section] as ConfigItem<S>[]).filter((i) => configKey(section, i) !== key);
      if (!item && rest.length === config[section].length) throw new ApiError(404, `There is no ${configLabel(section)} called ${key}.`, "not_found");
      // A new default environment takes over from the previous one, as "Make default" does in the web app.
      if (section === "environments" && (item as EnvironmentConfig | null)?.default) rest = rest.map((e) => ({ ...e, default: false }));
      return { [section]: item ? [...rest, item] : rest } as Config;
    },
    secrets,
  );
  // The untouched objects of the section keep their stored keys; that is not worth a note here.
  return { ...plan, notes: [] };
}

// ── Executing a plan ────────────────────────────────────────────────────────

/** Secret columns to write for one change: the new ciphertext, null to clear, or nothing to keep what is stored. */
function secretColumn<K extends string>(c: ConfigChange, field: string, column: K, sealed: Map<string, string>): Partial<Record<K, string | null>> {
  if (c.secrets[field] === "set") return { [column]: sealed.get(secretSlot(c.section, c.name, field))! } as Record<K, string>;
  if (c.secrets[field] === "clear") return { [column]: null } as Record<K, null>;
  return {};
}

interface Executed {
  /** Workspaces this apply created, for what follows the commit. */
  created: { id: string; repo: string; host: CodeHostKind }[];
  /** Audit rows besides the plan's own: workspaces that followed a rule's change. */
  audit: { field: string; before: string | null; after: string | null }[];
}

async function execute(tx: Tx, actor: CurrentUser, desired: Config, plan: ConfigPlan, sealed: Map<string, string>, hosts: readonly CodeHostKind[]): Promise<Executed> {
  const defaultHost = hosts[0]!;
  const done: Executed = { created: [], audit: [] };
  const org = actor.organizationId;
  const of = (section: ConfigSection) => plan.changes.filter((c) => c.section === section);
  const item = <S extends ConfigSection>(section: S, c: ConfigChange) => find(desired, section, c.name) as ConfigItem<S>;
  // Names resolve to the organization's own providers, environments and tools: a document never reaches a business unit's.
  const ids = async (table: typeof providers | typeof environments | typeof mcpServers | typeof teams) =>
    new Map((await tx.select({ id: table.id, name: table.name }).from(table).where(table === teams ? undefined : isNull(table.unitId))).map((r) => [r.name, r.id]));
  const orgs = <T extends typeof providers | typeof environments | typeof mcpServers>(table: T, name: string) => and(eq(table.name, name), isNull(table.unitId));

  for (const c of of("providers")) {
    if (c.action === "delete") {
      await tx.delete(providers).where(orgs(providers, c.name));
      continue;
    }
    const p = item("providers", c);
    const values = { name: p.name, kind: p.kind, protocol: p.protocol, baseUrl: p.baseUrl, settings: providerSettings(p), models: p.models, enabled: p.enabled, prices: p.prices, ...secretColumn(c, "apiKey", "apiKeyEnc", sealed) };
    if (c.action === "create") await tx.insert(providers).values(values);
    else await tx.update(providers).set(values).where(orgs(providers, c.name));
  }
  const providerIds = await ids(providers);
  // Fallbacks name other providers, which may have been created just above.
  for (const c of of("providers")) {
    if (c.action === "delete") continue;
    const fallbacks = item("providers", c).fallbacks.map((f) => ({ providerId: providerIds.get(f.provider)!, model: f.model }));
    await tx.update(providers).set({ fallbacks }).where(orgs(providers, c.name));
  }

  for (const c of of("environments")) {
    if (c.action === "delete") {
      await tx.delete(environments).where(orgs(environments, c.name));
      continue;
    }
    const e = item("environments", c);
    const values = { name: e.name, image: e.image, description: e.description, allowedHosts: e.allowedHosts ?? null, poolSize: e.poolSize, snapshotIntervalMinutes: e.snapshotIntervalMinutes, hourlyRateUsd: e.hourlyRateUsd ?? null, isDefault: e.default };
    if (c.action === "create") await tx.insert(environments).values(values);
    else await tx.update(environments).set(values).where(orgs(environments, c.name));
  }

  for (const c of of("mcpServers")) {
    if (c.action === "delete") {
      await tx.delete(mcpServers).where(orgs(mcpServers, c.name));
      continue;
    }
    const t = item("mcpServers", c);
    const values = { name: t.name, url: t.url, description: t.description, enabled: t.enabled, ...secretColumn(c, "authorization", "authorizationEnc", sealed) };
    if (c.action === "create") await tx.insert(mcpServers).values(values);
    else await tx.update(mcpServers).set(values).where(orgs(mcpServers, c.name));
  }

  for (const c of of("roles")) {
    const mine = and(eq(roles.organizationId, org), eq(roles.name, c.name));
    if (c.action === "delete") {
      await tx.delete(roles).where(mine);
      continue;
    }
    const r = item("roles", c);
    if (c.action === "create") await tx.insert(roles).values({ organizationId: org, ...r });
    else await tx.update(roles).set(r).where(mine);
  }

  const resources = { models: providerIds, environments: await ids(environments), tools: await ids(mcpServers) };
  for (const c of of("teams")) {
    const mine = and(eq(teams.organizationId, org), eq(teams.name, c.name));
    if (c.action === "delete") {
      await tx.delete(teams).where(mine);
      continue;
    }
    const t = item("teams", c);
    const access: TeamAccessConfig = {};
    for (const kind of ACCESS_KINDS) access[kind] = t.access[kind] ? t.access[kind].map((n) => resources[kind].get(n)!) : null;
    if (c.action === "create") {
      await tx.insert(teams).values({ organizationId: org, name: t.name, access });
      continue;
    }
    // What the team's list holds of its business unit's own things isn't in the document: keep it.
    const [current] = await tx.select({ access: teams.access }).from(teams).where(mine);
    for (const kind of ACCESS_KINDS) {
      const known = new Set(resources[kind].values());
      const kept = (current?.access[kind] ?? []).filter((id) => !known.has(id));
      if (access[kind] && kept.length) access[kind] = [...access[kind]!, ...kept];
    }
    await tx.update(teams).set({ access }).where(mine);
  }

  const teamIds = await ids(teams);
  for (const c of of("budgets")) {
    const [scope, ...rest] = c.name.split(":");
    const name = rest.join(":");
    const target = scope === "team" ? eq(budgets.teamId, teamIds.get(name) ?? "") : scope === "provider" ? eq(budgets.providerId, providerIds.get(name) ?? "") : undefined;
    const mine = and(eq(budgets.organizationId, org), eq(budgets.scope, scope as BudgetConfig["scope"]), target);
    // A budget whose team or provider this apply deleted went with it.
    if (c.action === "delete") {
      if (scope === "org" || (scope === "team" ? teamIds.has(name) : providerIds.has(name))) await tx.delete(budgets).where(mine);
      continue;
    }
    const b = item("budgets", c);
    // Applying configuration takes the organization's own permissions, so its budgets are floors (gustwork#190).
    const values = { amountUsd: b.amountUsd, alertAt: b.alertAt, blocks: b.blocks, notifyLeads: b.notifyLeads, notifyAdmins: b.notifyAdmins, ...secretColumn(c, "slackWebhook", "slackWebhookEnc", sealed) };
    if (c.action === "create") {
      await tx.insert(budgets).values({ organizationId: org, scope: b.scope, teamId: b.scope === "team" ? teamIds.get(name)! : null, providerId: b.scope === "provider" ? providerIds.get(name)! : null, ...values, setByOrganization: true });
    } else await tx.update(budgets).set(values).where(mine);
  }

  for (const c of of("reviewers")) {
    let versionId: string | null = null;
    if (c.action !== "delete") {
      const { prompt } = item("reviewers", c);
      const saved = await tx.select().from(reviewerVersions).where(and(eq(reviewerVersions.organizationId, org), eq(reviewerVersions.reviewer, c.name))).orderBy(desc(reviewerVersions.version));
      // A saved version with this exact prompt is promoted as it is; otherwise the prompt becomes the next version.
      versionId = saved.find((v) => v.prompt === prompt)?.id ?? null;
      if (!versionId) {
        const [made] = await tx
          .insert(reviewerVersions)
          .values({ organizationId: org, reviewer: c.name, version: (saved[0]?.version ?? 0) + 1, prompt, note: "Applied from configuration", createdBy: actor.id })
          .returning({ id: reviewerVersions.id });
        versionId = made!.id;
      }
    }
    await tx
      .insert(reviewerLive)
      .values({ organizationId: org, reviewer: c.name, versionId, promotedBy: actor.id })
      .onConflictDoUpdate({ target: [reviewerLive.organizationId, reviewerLive.reviewer], set: { versionId, promotedBy: actor.id, promotedAt: new Date() } });
  }

  // Ownership rules (gustwork#218). The workspaces a rule made follow it: to its new team, and out of
  // its management when its pattern no longer matches them. Removing a rule leaves them, by hand.
  const teamName = new Map([...teamIds].map(([n, id]) => [id, n]));
  for (const c of of("ownershipRules")) {
    const mine = and(eq(ownershipRules.organizationId, org), eq(ownershipRules.name, c.name));
    if (c.action === "delete") {
      await tx.delete(ownershipRules).where(mine);
      continue;
    }
    const r = item("ownershipRules", c);
    const values = { name: r.name, pattern: r.match, teamId: teamIds.get(r.team)! };
    if (c.action === "create") {
      await tx.insert(ownershipRules).values({ organizationId: org, ...values });
      continue;
    }
    const [rule] = await tx.update(ownershipRules).set(values).where(mine).returning({ id: ownershipRules.id });
    const managed = await tx.select({ id: workspaces.id, name: workspaces.name, repo: workspaces.repo, teamId: workspaces.teamId }).from(workspaces).where(eq(workspaces.managedByRule, rule!.id));
    for (const w of managed) {
      if (!repoMatches(r.match, w.repo)) {
        await tx.update(workspaces).set({ managedByRule: null }).where(eq(workspaces.id, w.id));
        done.audit.push({ field: `Workspace ${w.name}: managed by`, before: `Rule ${r.name}`, after: null });
      } else if (w.teamId !== values.teamId) {
        await tx.update(workspaces).set({ teamId: values.teamId }).where(eq(workspaces.id, w.id));
        done.audit.push({ field: `Workspace ${w.name}: team`, before: w.teamId ? (teamName.get(w.teamId) ?? null) : null, after: r.team });
      }
    }
  }

  for (const c of of("workspaces")) {
    // Only what the document manages: a workspace an ownership rule made is never written here.
    const mine = and(eq(workspaces.organizationId, org), eq(workspaces.name, c.name), isNull(workspaces.managedByRule));
    if (c.action === "delete") {
      // As "Delete workspace" does: lock it, so a run queued at the same moment either counts or fails.
      const rows = await tx.select({ id: workspaces.id }).from(workspaces).where(mine).for("update");
      const ids = rows.map((r) => r.id);
      const [active] = ids.length ? await tx.select({ n: count() }).from(runs).where(and(inArray(runs.workspaceId, ids), inArray(runs.status, ["queued", "running", "taken_over"]))) : [];
      if (active?.n) throw new ConfigError("The configuration can't be applied:", [`The workspace ${c.name} can't be removed: a run started in it meanwhile.`]);
      await tx.delete(workspaces).where(mine);
      continue;
    }
    const w = item("workspaces", c);
    const host = w.codeHost ?? defaultHost;
    const requiredApprovals = w.requiredApprovals === "auto" ? null : w.requiredApprovals;
    const values = {
      name: w.name,
      baseBranch: w.baseBranch,
      teamId: w.team ? teamIds.get(w.team)! : null,
      requiredApprovals,
      authorCanApprove: w.authorCanApprove,
      allowApprovalOverride: w.allowApprovalOverride,
      autoReview: w.autoReview,
      autoReviewDrafts: w.autoReviewDrafts,
      autoReviewBots: w.autoReviewBots,
      review: { reviewers: w.reviewers, requestChanges: w.requestChanges, minSeverity: w.minSeverity, maxComments: w.maxComments },
      fixFindings: w.fixFindings,
      readyWhenGreen: w.readyWhenGreen,
    };
    if (c.action === "create") {
      const [made] = await tx
        .insert(workspaces)
        .values({ organizationId: org, repo: w.repo, codeHost: storedWorkspaceCodeHost(host, hosts), createdBy: actor.id, ...values })
        .returning({ id: workspaces.id });
      done.created.push({ id: made!.id, repo: w.repo, host });
      continue;
    }
    // Reviews already under way say "Rule changed to 2 approvals" when what counts changes.
    const ruleChanged = c.fields.some((f) => f.field === "requiredApprovals" || f.field === "authorCanApprove");
    await tx.update(workspaces).set({ ...values, ...(ruleChanged ? { approvalsUpdatedAt: new Date() } : {}) }).where(mine);
  }
  return done;
}

// ── The admin API's view of it ──────────────────────────────────────────────

/** How a section is written in an admin API URL: /api/v1/admin/mcp-servers. */
const SLUGS: Record<string, ConfigSection> = {
  providers: "providers",
  environments: "environments",
  "mcp-servers": "mcpServers",
  roles: "roles",
  teams: "teams",
  budgets: "budgets",
  reviewers: "reviewers",
  "ownership-rules": "ownershipRules",
  workspaces: "workspaces",
};
export const ADMIN_RESOURCES = Object.keys(SLUGS);

/** The section an admin API URL names, or a 404 that lists the ones there are. */
export function adminResource(slug: string): ConfigSection {
  const section = SLUGS[slug];
  if (!section) throw new ApiError(404, `There is no admin resource called ${slug}. The resources are ${ADMIN_RESOURCES.join(", ")}.`, "not_found");
  return section;
}

/** The `secrets` of a request body: values for secret references, by name. */
export function secretsFrom(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((e): e is [string, string] => typeof e[1] === "string" && e[1] !== ""));
}
