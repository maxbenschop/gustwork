"use server";

import { assertAllowed, check, checkBranchPattern, DEFAULT_BRANCH_PATTERN, diffFields, effectiveIssueStarters, isIssueStarters, ISSUE_STARTERS_LABELS, imageRegistry, listValue, MAX_REQUIRED_APPROVALS, MAX_UNIT_WEIGHT, policyList, resolveRole, unitRoleKeys, type OrgPolicy } from "@gustwork/core";
import { businessUnits, organizations } from "@gustwork/db";
import { normalizeAllowlist, parseAllowEntry } from "@gustwork/egress/allowlist";
import { allowedHostsProblem } from "@gustwork/egress/guard";
import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { withAudit } from "@/lib/audit";
import { authorize, customRoles } from "@/lib/auth";
import { db } from "@/lib/db";
import { reviewerPresets } from "@/lib/reviewers";
import { attempt, UserError } from "@/lib/result";
import { githubLinkAvailable } from "@/lib/sign-in-options";

/**
 * Admin → Policies (docs/business-units.md): the rules no team or business unit can override.
 * It needs the role's own permission to manage models, environments and reviewers for the whole
 * organization, which administering a business unit never gives. Audited.
 */
export async function setOrganizationPolicy(fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_models");
    assertAllowed(check(actor, "manage_environments"));
    assertAllowed(check(actor, "manage_reviewers"));
    const [org] = await db.select({ id: organizations.id, name: organizations.name, policy: organizations.policy, branchPattern: organizations.branchPattern, issueStarters: organizations.issueStarters }).from(organizations).where(eq(organizations.id, actor.organizationId));
    if (!org) throw new Error("organization not found");

    const allowedModels = policyList(String(fd.get("allowedModels") ?? ""));
    const unitEgress = hostList(fd, "unitEgress");
    // Business units' model providers (gustwork#185): where they may be, and which units may use the worker's identity.
    const unitModelEndpoints = hostList(fd, "unitModelEndpoints");
    const units = await db.select({ id: businessUnits.id, name: businessUnits.name }).from(businessUnits);
    const unitIds = new Set(fd.getAll("unitWorkerIdentity").map(String));
    const unitWorkerIdentity = units.filter((u) => unitIds.has(u.id)).map((u) => u.id);
    const unitNames = (ids: readonly string[] | undefined) => listValue((ids ?? []).map((id) => units.find((u) => u.id === id)?.name ?? "Removed unit")) ?? "None";
    // gustwork#190: approved sandbox images, runs at once per unit and the plan approval floor.
    const unitImages = imageList(fd);
    // gustwork#216: each unit's share of the run queue and its warm sandboxes, set in the same table.
    const perUnit = (prefix: string, min: number, max: number, message: (name: string) => string) => {
      const out: Record<string, number> = {};
      for (const u of units) {
        const raw = String(fd.get(`${prefix}:${u.id}`) ?? "").trim();
        if (!raw) continue;
        const n = Number(raw);
        if (!Number.isInteger(n) || n < min || n > max) throw new UserError(message(u.name), `${prefix}:${u.id}`);
        out[u.id] = n;
      }
      return out;
    };
    const unitRunLimits = perUnit("unitRunLimit", 1, 10_000, (name) => `Enter a whole number of runs from 1 to 10000 for ${name}, or leave it empty for no cap.`);
    const unitWeights = Object.fromEntries(
      Object.entries(perUnit("unitWeight", 1, MAX_UNIT_WEIGHT, (name) => `Enter a whole number from 1 to ${MAX_UNIT_WEIGHT} for ${name}'s share, or leave it empty for 1.`)).filter(([, n]) => n !== 1),
    );
    const unitWarmLimits = perUnit("unitWarmLimit", 0, 1_000, (name) => `Enter a whole number of warm sandboxes from 0 to 1000 for ${name}, or leave it empty for no cap.`);
    const rawFloor = String(fd.get("minPlanApprovals") ?? "0");
    const minPlanApprovals = Number(rawFloor);
    if (!Number.isInteger(minPlanApprovals) || minPlanApprovals < 0 || minPlanApprovals > MAX_REQUIRED_APPROVALS) throw new UserError(`Pick from 0 to ${MAX_REQUIRED_APPROVALS} approvals.`, "minPlanApprovals");
    const unitCaps = (caps: Record<string, number> | undefined) =>
      listValue(Object.entries(caps ?? {}).map(([id, n]) => `${units.find((u) => u.id === id)?.name ?? "Removed unit"}: ${n}`)) ?? "None";
    const presets = new Set(await reviewerPresets());
    const requiredReviewers = [...new Set(fd.getAll("requiredReviewers").map(String))].filter((r) => presets.has(r));

    // Roles business units may give (gustwork#222): only from a form that showed the list, never Admin or Owner.
    const custom = await customRoles();
    const roleName = (k: string) => (k === "member" || k === "viewer" ? resolveRole(k).name : (custom.find((r) => r.id === k)?.name ?? "Removed role"));
    const unitRoles = fd.has("unitRolesShown")
      ? [...new Set(fd.getAll("unitRoles").map(String))].filter((k) => k === "member" || k === "viewer" || custom.some((r) => r.id === k))
      : (org.policy.unitRoles ?? null);
    const rolesView = (p: OrgPolicy) => listValue(unitRoleKeys(p).map(roleName)) ?? "None";
    // Who joins with which role is people management: changing it also needs Manage members.
    if (rolesView(org.policy) !== rolesView({ unitRoles })) assertAllowed(check(actor, "manage_members"));

    // Agent branch names (#183): empty is the default. Runs already started keep their branch and prefix.
    const typedPattern = String(fd.get("branchPattern") ?? "").trim();
    if (typedPattern) {
      const checked = checkBranchPattern(typedPattern);
      if (!checked.ok) throw new UserError(checked.error, "branchPattern");
    }
    const branchPattern = typedPattern || null;

    // Who can start work from GitHub issues (gustwork#225): the default for workspaces that don't choose. A form without the field changes nothing.
    const typedStarters = String(fd.get("issueStarters") ?? "");
    if (typedStarters && !isIssueStarters(typedStarters)) throw new UserError("Pick who can start work from GitHub issues.", "issueStarters");
    // The page disables the stricter choice where nobody can link (hosted, or an App without a client secret); a posted form gets the same answer. Kept where it is already the choice.
    if (typedStarters === "linked" && org.issueStarters !== "linked" && !(await githubLinkAvailable(org))) throw new UserError("Nobody can link a GitHub account on this Gustwork yet, so this would stop all work from GitHub issues.", "issueStarters");
    const issueStarters = isIssueStarters(typedStarters) ? typedStarters : org.issueStarters;

    const next: OrgPolicy = { allowedModels, unitEgress, requiredReviewers, unitModelEndpoints, unitWorkerIdentity, unitImages, unitRunLimits, unitWeights, unitWarmLimits, minPlanApprovals: minPlanApprovals || null, unitRoles };
    const view = (p: OrgPolicy) => ({
      "Allowed models": p.allowedModels ? listValue(p.allowedModels) : "Every model",
      "Egress ceiling for business units": p.unitEgress ? (listValue(p.unitEgress) ?? "Nothing") : "Built-in list",
      "Required reviewers": listValue(p.requiredReviewers ?? []) ?? "None",
      "Approved model endpoints for business units": p.unitModelEndpoints ? (listValue(p.unitModelEndpoints) ?? "Nothing") : "Public model APIs",
      "Business units on the worker's identity": unitNames(p.unitWorkerIdentity),
      "Approved sandbox images": p.unitImages ? (listValue(p.unitImages) ?? "Nothing") : "Any image",
      "Runs at once per unit": unitCaps(p.unitRunLimits),
      "Queue share per unit": unitCaps(p.unitWeights),
      "Warm sandboxes per unit": unitCaps(p.unitWarmLimits),
      "Minimum plan approvals": String(p.minPlanApprovals ?? 0),
      "Roles business units may give": rolesView(p),
    });
    const branches = (p: string | null) => ({ "Agent branch names": p ?? `Default (${DEFAULT_BRANCH_PATTERN})` });
    const starters = (v: string | null) => ({ "Who can start work from GitHub issues": ISSUE_STARTERS_LABELS[effectiveIssueStarters(null, v)] });
    const changes = [...diffFields(view(org.policy), view(next)), ...diffFields(branches(org.branchPattern), branches(branchPattern)), ...diffFields(starters(org.issueStarters), starters(issueStarters))];
    await withAudit(actor, (tx) => tx.update(organizations).set({ policy: next, branchPattern, issueStarters }).where(eq(organizations.id, org.id)), () =>
      changes.length ? { action: "policy.changed", target: { type: "organization", id: org.id, name: org.name }, changes } : null,
    );
    revalidatePath("/", "layout");
  });
}

/**
 * Approved sandbox images from the form: registries ("ghcr.io") or repository patterns
 * ("ghcr.io/acme/*"), lowercased; empty is "no rule" (null).
 */
function imageList(fd: FormData): string[] | null {
  const items = policyList(String(fd.get("unitImages") ?? ""));
  for (const item of items ?? []) {
    const bad = /\s|:\/\/|@/.test(item) || (!item.includes("/") && imageRegistry(`${item}/x`).registry !== item.toLowerCase());
    if (bad) throw new UserError(`${item}: write a registry, like ghcr.io, or an image pattern, like ghcr.io/acme/*.`, "unitImages");
  }
  return items ? [...new Set(items.map((i) => i.toLowerCase()))] : null;
}

/** A host list from the form, checked and normalized like an environment's allowlist; empty is "no rule" (null). */
function hostList(fd: FormData, name: string): string[] | null {
  const hosts = policyList(String(fd.get(name) ?? ""));
  for (const h of hosts ?? []) {
    const parsed = parseAllowEntry(h);
    if ("error" in parsed) throw new UserError(`${h}: ${parsed.error}`, name);
  }
  const list = hosts ? normalizeAllowlist(hosts) : null;
  const problem = list ? allowedHostsProblem(list) : null;
  if (problem) throw new UserError(problem, name);
  return list;
}
