/**
 * Organization policy (docs/business-units.md): the rules a business unit
 * can't override, whoever administers it. Set under Admin → Policies by people
 * whose role manages models, environments and reviewers for the whole
 * organization; checked when a run is created (web) and again when it starts
 * (worker), so a tightened policy also applies to runs already queued.
 *
 * Data retention is the fourth such rule. It has its own settings
 * (retention.ts, Admin → Data) and only the owner changes it.
 */

import { imageRegistry, imageRepository } from "./images";
import type { Decision } from "./permissions";
import { CLOUD_KINDS, cloudBaseUrl, cloudEndpoint, usesWorkerIdentity, type ProviderKind, type ProviderSettings } from "./provider-kinds";

/** Stored on the organization. A missing field sets no rule. */
export interface OrgPolicy {
  /** Model names runs may use; `*` matches any run of characters ("claude-*"). Missing or null allows every model. */
  allowedModels?: string[] | null;
  /**
   * The most an environment owned by a business unit may let its sandboxes
   * reach, as allowlist entries ("*.npmjs.org"). Missing or null: the built-in
   * package registries. The organization's own environments are set by the
   * people who set this, so it doesn't bind them.
   */
  unitEgress?: string[] | null;
  /** Reviewer presets every AI review runs, on top of what the blueprint or the workspace asks for. */
  requiredReviewers?: string[];
  /**
   * Where a model provider owned by a business unit may send requests, as allowlist entries
   * ("api.anthropic.com", "*.openai.azure.com", "llm.acme.com:8443"). A Bedrock or Vertex AI
   * endpoint names its region. Missing or null: the public model APIs for an API provider, the
   * endpoint its region implies for a Bedrock or Vertex AI provider, and the Azure OpenAI domains for
   * an Azure OpenAI provider (unitModelEndpoints). The organization's own
   * providers are set by the people who set this, so it doesn't bind them (gustwork#185).
   */
  unitModelEndpoints?: string[] | null;
  /**
   * The business units whose own providers may use the worker's cloud identity (an IAM role,
   * Workload Identity, a managed identity), which spends from the install's own cloud account.
   * Missing: none. The organization's own providers may, wherever the install allows it.
   */
  unitWorkerIdentity?: string[];
  /**
   * Approved sandbox images: the images an environment owned by a business unit may use, on hosted
   * and self-hosted alike (gustwork#190). A registry ("ghcr.io") allows everything on it; anything
   * with a slash is a pattern for the image's repository without its tag ("ghcr.io/acme/*",
   * "docker.io/library/node"). Missing or null: no rule beyond the install's own (hosted keeps its
   * registry list). The organization's own environments are set by the people who set this.
   */
  unitImages?: string[] | null;
  /**
   * Runs at once per unit: business unit id → the most runs the unit's teams may have executing
   * together. A team's own "Runs at once" can't be empty or above it. Missing: no cap.
   */
  unitRunLimits?: Record<string, number>;
  /**
   * Share of the run queue per unit (gustwork#216): business unit id → weight. The worker's fair queue
   * takes the least busy unit first, busy being runs executing divided by this, so a unit of weight 2
   * gets twice the share of one of weight 1. Teams outside a unit are the organization's own bucket, of
   * weight 1. Missing: 1.
   */
  unitWeights?: Record<string, number>;
  /**
   * Warm sandboxes per unit (gustwork#216): business unit id → the most idle sandboxes each worker keeps
   * ready across all of the unit's environments together. Missing: no cap beyond each environment's own.
   */
  unitWarmLimits?: Record<string, number>;
  /**
   * Minimum plan approvals: the fewest approvals a plan in a workspace of a business unit's team
   * needs before hand-off, whatever the workspace says, and admins of such a workspace can't hand off
   * without them. Missing, null or 0: no floor.
   */
  minPlanApprovals?: number | null;
  /**
   * Roles a business unit's admin may invite people as and give people whose teams are all in
   * their unit (gustwork#222): role keys, built-in or custom. Admin and Owner are never allowed.
   * Missing or null: Member and Viewer (`unitRoleKeys` in units.ts). Empty: none.
   */
  unitRoles?: string[] | null;
}

/** The public model APIs: where a business unit's API provider may send requests unless the policy names others. */
export const PUBLIC_MODEL_APIS: readonly string[] = ["api.anthropic.com", "api.openai.com"];

/**
 * Azure OpenAI's domains: where a business unit's Azure OpenAI provider may send requests unless the
 * policy names others. An Azure endpoint is the customer's own resource, so there is no single host to
 * hold it to; any resource under these names is a real Azure model endpoint, not a general proxy.
 */
export const AZURE_MODEL_ENDPOINTS: readonly string[] = CLOUD_KINDS.azure_openai.hosts.map((h) => `*.${h}`);

/** Example entries for the Policies form. */
export const DEFAULT_MODEL_ENDPOINTS: readonly string[] = [...PUBLIC_MODEL_APIS, "bedrock-runtime.us-east-1.amazonaws.com", ...AZURE_MODEL_ENDPOINTS];

const pattern = (p: string) =>
  new RegExp(
    `^${p
      .split("*")
      .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}$`,
    "i",
  );

export function modelAllowed(policy: Pick<OrgPolicy, "allowedModels"> | null | undefined, model: string): boolean {
  const list = policy?.allowedModels;
  return list == null || list.some((p) => pattern(p).test(model));
}

export function checkModelAllowed(policy: Pick<OrgPolicy, "allowedModels"> | null | undefined, model: string): Decision {
  return modelAllowed(policy, model)
    ? { allowed: true, reason: "Allowed by organization policy" }
    : { allowed: false, reason: `Organization policy doesn't allow the model ${model}.` };
}

/** The reviewers a review step runs: what was asked for plus the organization's required ones, without duplicates. */
export function withRequiredReviewers(reviewers: readonly string[], required: readonly string[] | null | undefined): string[] {
  return [...new Set([...reviewers, ...(required ?? [])].filter(Boolean))];
}

interface HostRule {
  host: string;
  wildcard: boolean;
  port?: string;
}

/** Splits a normalized allowlist entry ("*.npmjs.org:8443"); see @gustwork/egress for the format. */
function hostRule(entry: string): HostRule {
  const e = entry.trim().toLowerCase();
  const m = /^(\*\.)?(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(e);
  return m ? { host: m[2]!, wildcard: !!m[1], port: m[3] } : { host: e, wildcard: false };
}

/** Does `ceiling` allow everything `entry` allows? */
function covers(ceiling: HostRule, entry: HostRule): boolean {
  if (ceiling.port !== entry.port) return false;
  if (!ceiling.wildcard) return !entry.wildcard && ceiling.host === entry.host;
  return entry.host.endsWith(`.${ceiling.host}`) || (entry.wildcard && entry.host === ceiling.host);
}

/** The egress ceiling for unit-owned environments: the policy's list, else `builtIn` (the default package registries). */
export function unitEgressCeiling(policy: Pick<OrgPolicy, "unitEgress"> | null | undefined, builtIn: readonly string[]): readonly string[] {
  return policy?.unitEgress ?? builtIn;
}

/** The entries of `hosts` the ceiling doesn't cover. */
export function hostsOverCeiling(hosts: readonly string[], ceiling: readonly string[]): string[] {
  const rules = ceiling.map(hostRule);
  return hosts.filter((h) => !rules.some((c) => covers(c, hostRule(h))));
}

/**
 * The allowlist entry a URL needs ("tools.acme.com", "tools.acme.com:8443") when the ceiling doesn't
 * cover it, else null. For a tool server a business unit owns: sandboxes reach it through the worker's
 * gateway, not the environment's allowlist, so the ceiling is applied to its address instead.
 */
export function urlOverCeiling(url: string, ceiling: readonly string[]): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  // Without a port, an allowlist entry means 80 and 443 (@gustwork/egress).
  const entry = `${u.hostname.toLowerCase()}${u.port ? `:${u.port}` : ""}`;
  return hostsOverCeiling([entry], ceiling).length ? entry : null;
}

/** `hosts` with everything over the ceiling removed: what a unit-owned environment's sandbox actually gets. */
export function capHosts(hosts: readonly string[], ceiling: readonly string[]): string[] {
  const over = new Set(hostsOverCeiling(hosts, ceiling));
  return hosts.filter((h) => !over.has(h));
}

/**
 * The endpoints a unit-owned provider may use: the policy's list, else a default per kind. An API
 * provider gets the public model APIs. A Bedrock or Vertex AI provider gets only the endpoint its
 * region implies: the clouds' domains include hosts any customer can create (an API Gateway stage,
 * an EC2 name under amazonaws.com), and the server action takes a typed endpoint, so a wildcard would
 * let a unit admin point the provider at a proxy of their own (gustwork#185). An Azure OpenAI
 * provider gets the Azure OpenAI domains.
 */
export function unitModelEndpoints(
  policy: Pick<OrgPolicy, "unitModelEndpoints"> | null | undefined,
  provider: { kind: ProviderKind; settings: ProviderSettings },
): readonly string[] {
  if (policy?.unitModelEndpoints) return policy.unitModelEndpoints;
  if (provider.kind === "api") return PUBLIC_MODEL_APIS;
  if (provider.kind === "azure_openai") return AZURE_MODEL_ENDPOINTS;
  const implied = cloudBaseUrl(provider.kind, provider.settings);
  try {
    return [new URL(implied).hostname];
  } catch {
    return [];
  }
}

/**
 * Why the organization's policy doesn't let this provider be used, or null. Only business units'
 * providers are bound: they may use the worker's identity only when the unit is named in
 * `unitWorkerIdentity`, and send requests only to `unitModelEndpoints`. Checked when a provider is
 * saved or tested (web) and again before each model route is used (worker), so a tightened policy
 * stops providers saved before it.
 */
export function unitProviderProblem(
  policy: Pick<OrgPolicy, "unitModelEndpoints" | "unitWorkerIdentity"> | null | undefined,
  provider: { unitId: string | null; kind: ProviderKind; baseUrl: string; settings: ProviderSettings },
): { field: "auth" | "baseUrl"; message: string } | null {
  if (!provider.unitId) return null;
  if (usesWorkerIdentity(provider) && !(policy?.unitWorkerIdentity ?? []).includes(provider.unitId)) {
    return { field: "auth", message: "Organization policy doesn't let this business unit's providers use the worker's own cloud identity. Store credentials with the provider, or ask an organization admin to allow it under Admin → Policies." };
  }
  const url = provider.kind === "api" ? provider.baseUrl : cloudEndpoint(provider.kind, provider.settings, provider.baseUrl);
  const over = urlOverCeiling(url, unitModelEndpoints(policy, provider));
  if (over) return { field: "baseUrl", message: `Organization policy doesn't let a business unit's model provider be at ${over}. Ask an organization admin to add it to the approved model endpoints under Admin → Policies.` };
  return null;
}

/**
 * Why the organization's policy doesn't let an environment owned by business unit `unitId` use
 * `image`, as a sentence naming the policy, or null. The organization's own environments
 * (`unitId` null) aren't bound. Checked when the environment is saved (web) and again before the
 * sandbox starts and for an image a blueprint pins (worker), so tightening it applies to queued runs.
 */
export function unitImageProblem(policy: Pick<OrgPolicy, "unitImages"> | null | undefined, unitId: string | null | undefined, image: string): string | null {
  const list = policy?.unitImages;
  if (!unitId || list == null) return null;
  if (list.some((entry) => imageMatches(entry, image))) return null;
  return `Approved sandbox images: organization policy doesn't let a business unit's environment use ${image.trim()}. Use an image from ${list.join(", ")}, or ask an organization admin to approve it under Admin → Policies.`;
}

/** Does an Approved sandbox images entry ("ghcr.io", "ghcr.io/acme/*") cover `image`? Tags and digests aren't compared. */
export function imageMatches(entry: string, image: string): boolean {
  const e = entry.trim().toLowerCase();
  const ref = image.trim();
  if (!e || !ref || /\s/.test(ref) || ref.includes("://")) return false;
  const repo = imageRepository(ref).toLowerCase();
  if (!e.includes("/")) {
    const registry = imageRegistry(ref).registry;
    const hub = (r: string) => (["docker.io", "index.docker.io", "registry-1.docker.io"].includes(r) ? "docker.io" : r);
    return hub(e) === hub(registry);
  }
  return pattern(e).test(repo);
}

/** Runs at once per unit: the most runs a business unit's teams may have executing together, or null for no cap. */
export function unitRunLimit(policy: Pick<OrgPolicy, "unitRunLimits"> | null | undefined, unitId: string | null | undefined): number | null {
  if (!unitId) return null;
  const n = policy?.unitRunLimits?.[unitId];
  return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : null;
}

/** The most a unit's weight may be: the Policies form refuses more. */
export const MAX_UNIT_WEIGHT = 100;

/** A unit's share of the run queue (gustwork#216): its weight, 1 when none is set or it isn't a whole number from 1 to MAX_UNIT_WEIGHT. */
export function unitWeight(policy: Pick<OrgPolicy, "unitWeights"> | null | undefined, unitId: string | null | undefined): number {
  if (!unitId) return 1;
  const n = policy?.unitWeights?.[unitId];
  return typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= MAX_UNIT_WEIGHT ? n : 1;
}

/** Warm sandboxes per unit (gustwork#216): the most idle sandboxes a worker keeps for a unit's environments together, or null for no cap. 0 turns them off. */
export function unitWarmLimit(policy: Pick<OrgPolicy, "unitWarmLimits"> | null | undefined, unitId: string | null | undefined): number | null {
  if (!unitId) return null;
  const n = policy?.unitWarmLimits?.[unitId];
  return typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : null;
}

/**
 * Holds each business unit's warm pools to the organization's Warm sandboxes per unit: a unit's
 * targets together keep at most its cap, handed out one sandbox at a time to each target in turn (in
 * the order given), so every repository keeps some before any keeps many. Targets of the
 * organization's own environments (`unitId` null) and of units without a cap are left as they are.
 */
export function capUnitWarmPools<T extends { poolSize: number }>(targets: readonly T[], unitOf: (t: T) => string | null, policy: Pick<OrgPolicy, "unitWarmLimits"> | null | undefined): T[] {
  const sizes = targets.map((t) => t.poolSize);
  const byUnit = new Map<string, number[]>();
  targets.forEach((t, i) => {
    const unit = unitOf(t);
    if (unit !== null && unitWarmLimit(policy, unit) !== null) byUnit.set(unit, [...(byUnit.get(unit) ?? []), i]);
  });
  for (const [unit, idx] of byUnit) {
    let left = unitWarmLimit(policy, unit)!;
    const given = new Map(idx.map((i) => [i, 0]));
    while (left > 0) {
      const before = left;
      for (const i of idx) if (left > 0 && given.get(i)! < targets[i]!.poolSize) (given.set(i, given.get(i)! + 1), left--);
      if (left === before) break;
    }
    for (const i of idx) sizes[i] = given.get(i)!;
  }
  return targets.map((t, i) => (sizes[i] === t.poolSize ? t : { ...t, poolSize: sizes[i]! }));
}

/**
 * Why a team of business unit `unit` can't have `limit` runs at once (null: no limit of its own), or
 * null when it can: under a unit cap a team needs a limit, at most the cap. The worker holds the
 * unit's teams to the cap together either way; this keeps a team's own setting from promising more.
 */
export function teamRunLimitProblem(policy: Pick<OrgPolicy, "unitRunLimits"> | null | undefined, unit: { id: string; name: string } | null | undefined, limit: number | null): string | null {
  const cap = unitRunLimit(policy, unit?.id);
  if (cap === null || (limit !== null && limit <= cap)) return null;
  return `Runs at once per unit: organization policy lets the ${unit!.name} business unit run at most ${cap} ${cap === 1 ? "run" : "runs"} at once, so its teams need a limit of ${cap} or fewer.`;
}

/** Minimum plan approvals: the floor for a workspace whose team is in business unit `unitId`, or 0. */
export function approvalFloor(policy: Pick<OrgPolicy, "minPlanApprovals"> | null | undefined, unitId: string | null | undefined): number {
  const n = policy?.minPlanApprovals;
  return unitId && typeof n === "number" && Number.isInteger(n) && n > 0 ? n : 0;
}

/**
 * Why a workspace of business unit `unitId` can't save this approval rule, or null. `requiredApprovals`
 * null is automatic, which is raised to the floor when the rule is applied (approvals.ts), so it may be
 * saved; a number below the floor and hand-off without approval may not.
 */
export function approvalRuleProblem(
  policy: Pick<OrgPolicy, "minPlanApprovals"> | null | undefined,
  unitId: string | null | undefined,
  rule: { requiredApprovals: number | null; allowApprovalOverride: boolean },
): { field: "requiredApprovals" | "allowApprovalOverride"; message: string } | null {
  const floor = approvalFloor(policy, unitId);
  if (!floor) return null;
  const plural = floor === 1 ? "approval" : "approvals";
  if (rule.requiredApprovals !== null && rule.requiredApprovals < floor) {
    return { field: "requiredApprovals", message: `Minimum plan approvals: organization policy requires at least ${floor} ${plural} in a business unit's workspaces.` };
  }
  if (rule.allowApprovalOverride) {
    return { field: "allowApprovalOverride", message: `Minimum plan approvals: organization policy requires at least ${floor} ${plural} in a business unit's workspaces, so admins can't hand off without approval.` };
  }
  return null;
}

/** A budget as far as Budget floors care: set by the organization, or by a business unit's admin. */
export interface FloorBudget {
  amountUsd: number;
  blocks: boolean;
  setByOrganization: boolean | null;
}

/**
 * Budget floors: a budget the organization set on a team holds whatever the unit's admins do. Only
 * the organization deletes it, and a unit's admin may move a workspace (whose spend follows its team)
 * only to a team the organization holds at least as tightly: for each of the old team's
 * organization budgets, one on the new team that blocks if it blocked and is no larger.
 * Why the move is refused, or null.
 */
export function budgetFloorMoveProblem(from: { name: string; budgets: readonly FloorBudget[] }, to: { name: string; budgets: readonly FloorBudget[] }): string | null {
  const floors = from.budgets.filter((b) => b.setByOrganization);
  const held = (f: FloorBudget) => to.budgets.some((b) => b.setByOrganization && b.amountUsd <= f.amountUsd && (b.blocks || !f.blocks));
  if (floors.every(held)) return null;
  return `Budget floors: the organization set a budget on ${from.name}, and ${to.name} has no budget from the organization as strict, so moving this workspace would take its spend out from under it. Ask an organization admin to move it.`;
}

/**
 * Budget floors: a guest team at "Plan and hand off" starts runs in the workspace that are billed to
 * the guest team, so adding one is a second way to take spend out from under the owning team's
 * organization budget. The same rule as a move applies. Why it is refused, or null.
 */
export function budgetFloorGuestProblem(owner: { name: string; budgets: readonly FloorBudget[] }, guest: { name: string; budgets: readonly FloorBudget[] }): string | null {
  if (!budgetFloorMoveProblem(owner, guest)) return null;
  return `Budget floors: the organization set a budget on ${owner.name}, and ${guest.name} has no budget from the organization as strict. Work ${guest.name} starts here is billed to ${guest.name}, outside that budget, so it can only be a View guest. Ask an organization admin to add it.`;
}

/** Budget floors: why someone without the organization's Manage budgets can't delete this budget, or null. */
export function budgetFloorDeleteProblem(budget: Pick<FloorBudget, "setByOrganization">): string | null {
  return budget.setByOrganization ? "Budget floors: the organization set this budget, so only someone who manages budgets for the whole organization can delete it. A business unit can add a stricter one." : null;
}

/** Parses the Policies form's text areas: one entry per line or comma; empty means "no rule" (null). */
export function policyList(raw: string | null | undefined): string[] | null {
  const items = [...new Set((raw ?? "").split(/[\n,]/).map((s) => s.trim()).filter(Boolean))];
  return items.length ? items : null;
}
