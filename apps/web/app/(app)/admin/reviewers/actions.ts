"use server";

import { BUILTIN_VERSION, COMMENT_LABELS, parseChangeNumber, parseUnifiedDiff, type CommentLabel } from "@gustwork/core";
import { customReviewers, evalCases, evalResults, evalRuns, evalSets, reviewerLive, reviewerVersions, teams, workspaces } from "@gustwork/db";
import { and, desc, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { assertWorkspace, isUuid, visibleWorkspaceIds } from "@/lib/access";
import { withAudit } from "@/lib/audit";
import { authorize, authorizeAnywhere, enforceIn, type CurrentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { runTarget } from "@/lib/policy";
import { enqueueEval } from "@/lib/queue";
import { builtinPrompt, customReviewer, isReviewerName, isRunnable, reviewerOwner, reviewerVersionList } from "@/lib/reviewer-evals";
import { reviewerChoices } from "@/lib/reviewers";
import { unitList } from "@/lib/units";
import { type ActionResult, attempt, UserError } from "@/lib/result";
import { hostTerms } from "@/lib/code-host";

/*
 * Reviewers and evals (docs/evals.md). As everywhere, each action checks
 * "Manage reviewers" on the server before it reads input or writes anything.
 * The web app only writes rows and enqueues jobs; the worker imports PRs and runs evals.
 * Saving and promoting a version, starting an eval and deleting a set are in the audit log;
 * editing an eval set is not (it changes no setting and spends nothing).
 * A pull request in an eval set stays its workspace's: importing, changing or replaying one needs
 * access to that workspace too (gustwork#412).
 */

const field = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();
const required = (fd: FormData, k: string) => {
  const v = field(fd, k);
  if (!v) throw new Error(`${k} is required`);
  return v;
};
const MAX_VERSIONS = 3;
/** Change numbers out of free text: "4821", "#17", "!17" or a pull or merge request address, one per line or comma-separated. */
const parsePrNumbers = (text: string) => [...new Set(text.split(/[\s,]+/).map((token) => parseChangeNumber(token)).filter((n): n is number => n !== undefined))];

const httpUrl = (v: string) => (v && /^https?:\/\/\S+$/.test(v) ? v : null);

// ── Reviewers ───────────────────────────────────────────────────────────────

/**
 * "New reviewer" (gustwork#220): a reviewer saved in Gustwork, owned by the organization or one
 * business unit, whose admins manage it. Its first version is saved and made live at once.
 */
export async function createReviewer(fd: FormData) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_reviewers");
    const unitId = field(fd, "unitId");
    // Checked before the unit is looked up, so nobody learns which units exist.
    await enforceIn(actor, "manage_reviewers", { unitId: unitId || null });
    const unit = unitId ? (await unitList()).find((u) => u.id === unitId) : undefined;
    if (unitId && !unit) throw new Error("business unit not found");
    const name = field(fd, "name").toLowerCase();
    if (!isReviewerName(name) || name.length > 60) throw new UserError("Use lowercase letters, digits and dashes, up to 60 characters: pci-compliance", "name");
    if ((await builtinPrompt(name)) !== null || (await reviewerChoices()).some((r) => r.name === name)) throw new UserError(`There is already a reviewer called ${name}.`, "name");
    // Versions left under the name (a reviewer saved before deletes cleaned up) would collide with version 1.
    const [leftover] = await db.select({ id: reviewerVersions.id }).from(reviewerVersions).where(eq(reviewerVersions.reviewer, name)).limit(1);
    const [leftLive] = await db.select({ reviewer: reviewerLive.reviewer }).from(reviewerLive).where(eq(reviewerLive.reviewer, name)).limit(1);
    if (leftover || leftLive) throw new UserError(`${name} was used by a reviewer that no longer exists, and its versions are kept. Pick another name.`, "name");
    const prompt = required(fd, "prompt");
    await withAudit(
      actor,
      async (tx) => {
        await tx.insert(customReviewers).values({ organizationId: actor.organizationId, name, unitId: unit?.id ?? null, createdBy: actor.id });
        const [v] = await tx.insert(reviewerVersions).values({ organizationId: actor.organizationId, reviewer: name, version: 1, prompt, note: "First version", createdBy: actor.id }).returning({ id: reviewerVersions.id });
        await tx.insert(reviewerLive).values({ organizationId: actor.organizationId, reviewer: name, versionId: v!.id, promotedBy: actor.id });
      },
      { action: "reviewer.created", target: { type: "reviewer", name }, data: { owner: unit?.name ?? "Organization" } },
    );
    revalidatePath("/admin/reviewers", "layout");
    redirect(`/admin/reviewers/${name}`);
  });
}

/**
 * Deletes a reviewer saved in Gustwork, with its versions, and takes it out of every workspace's
 * reviewers and team's defaults. Presets are files and can't be deleted. Past evals keep their results.
 */
export async function deleteReviewer(name: string, _fd?: FormData) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_reviewers");
    const saved = await customReviewer(name);
    if (!saved) throw new Error("unknown reviewer");
    await enforceIn(actor, "manage_reviewers", { unitId: saved.unitId });
    const owner = saved.unitId ? ((await unitList()).find((u) => u.id === saved.unitId)?.name ?? "a business unit") : "Organization";
    await withAudit(
      actor,
      async (tx) => {
        const org = actor.organizationId;
        await tx.delete(reviewerLive).where(and(eq(reviewerLive.organizationId, org), eq(reviewerLive.reviewer, name)));
        await tx.delete(reviewerVersions).where(and(eq(reviewerVersions.organizationId, org), eq(reviewerVersions.reviewer, name)));
        await tx.delete(customReviewers).where(eq(customReviewers.id, saved.id));
        // Nothing keeps asking for it, so a reviewer created later under the same name isn't picked up by surprise.
        for (const w of await tx.select({ id: workspaces.id, review: workspaces.review }).from(workspaces).where(eq(workspaces.organizationId, org))) {
          if (w.review.reviewers?.includes(name)) await tx.update(workspaces).set({ review: { ...w.review, reviewers: w.review.reviewers.filter((r) => r !== name) } }).where(eq(workspaces.id, w.id));
        }
        for (const t of await tx.select({ id: teams.id, defaults: teams.defaults }).from(teams).where(eq(teams.organizationId, org))) {
          if (t.defaults.reviewers?.includes(name)) await tx.update(teams).set({ defaults: { ...t.defaults, reviewers: t.defaults.reviewers.filter((r) => r !== name) } }).where(eq(teams.id, t.id));
        }
      },
      { action: "reviewer.deleted", target: { type: "reviewer", name }, data: { owner } },
    );
    revalidatePath("/admin/reviewers", "layout");
    redirect("/admin/reviewers");
  });
}

// ── Reviewer versions ───────────────────────────────────────────────────────

export async function createReviewerVersion(reviewer: string, fd: FormData) {
  return attempt(async () => {
    // A unit's own reviewer is its admins' to change; presets and the organization's need the role.
    const actor = await authorizeAnywhere("manage_reviewers");
    await enforceIn(actor, "manage_reviewers", await reviewerOwner(reviewer));
    const prompt = required(fd, "prompt");
    if (!(await reviewerVersionList(reviewer))) throw new Error("unknown reviewer");
    const [last] = await db
      .select({ version: reviewerVersions.version })
      .from(reviewerVersions)
      .where(and(eq(reviewerVersions.organizationId, actor.organizationId), eq(reviewerVersions.reviewer, reviewer)))
      .orderBy(desc(reviewerVersions.version))
      .limit(1);
    const version = (last?.version ?? 0) + 1;
    await withAudit(
      actor,
      (tx) => tx.insert(reviewerVersions).values({ organizationId: actor.organizationId, reviewer, version, prompt, note: field(fd, "note"), createdBy: actor.id }),
      { action: "reviewer.version_created", target: { type: "reviewer", name: reviewer }, data: { version } },
    );
    revalidatePath(`/admin/reviewers/${reviewer}`);
    redirect(`/admin/reviewers/${reviewer}?tab=versions`);
  });
}

/** Makes a version the one real reviews use. `versionKey` is a saved version's id, or "builtin" for the prompt file. */
export async function promoteReviewer(reviewer: string, versionKey: string) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_reviewers");
    await enforceIn(actor, "manage_reviewers", await reviewerOwner(reviewer));
    const versions = await reviewerVersionList(reviewer);
    const version = versions?.find((v) => v.key === versionKey);
    if (!version) throw new Error("unknown reviewer version");
    const versionId = versionKey === BUILTIN_VERSION ? null : versionKey;
    await withAudit(
      actor,
      (tx) =>
        tx
          .insert(reviewerLive)
          .values({ organizationId: actor.organizationId, reviewer, versionId, promotedBy: actor.id })
          .onConflictDoUpdate({ target: [reviewerLive.organizationId, reviewerLive.reviewer], set: { versionId, promotedBy: actor.id, promotedAt: new Date() } }),
      { action: "reviewer.promoted", target: { type: "reviewer", name: reviewer }, data: { version: version.label } },
    );
    revalidatePath("/admin/reviewers", "layout");
  });
}

// ── Eval sets ───────────────────────────────────────────────────────────────

export async function createEvalSet(fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_reviewers");
    const [set] = await db.insert(evalSets).values({ organizationId: actor.organizationId, name: required(fd, "name") }).returning();
    redirect(`/admin/evals/${set!.id}`);
  });
}

export async function deleteEvalSet(id: string) {
  return attempt(async () => {
    const actor = await authorize("manage_reviewers");
    await withAudit(
      actor,
      (tx) => tx.delete(evalSets).where(eq(evalSets.id, id)).returning({ name: evalSets.name }),
      ([set]) => (set ? { action: "eval_set.deleted", target: { type: "eval_set", id, name: set.name } } : null),
    );
    redirect("/admin/evals");
  });
}

/** The case, for someone who can open the workspace its pull request is from; undefined when there is none. */
async function evalCase(actor: CurrentUser, caseId: string) {
  const [c] = isUuid(caseId) ? await db.select({ evalSetId: evalCases.evalSetId, workspaceId: evalCases.workspaceId, diff: evalCases.diff }).from(evalCases).where(eq(evalCases.id, caseId)) : [];
  if (c) await assertWorkspace(actor, c.workspaceId);
  return c;
}

/** Adds PRs by number or URL. The worker fetches each one; until then the row says "Importing". */
export async function addEvalCases(evalSetId: string, fd: FormData) {
  const ht = await hostTerms();
  return attempt(async () => {
    const actor = await authorize("manage_reviewers");
    const type = field(fd, "type") === "clean" ? "clean" : "incident";
    const numbers = parsePrNumbers(required(fd, "prs"));
    if (numbers.length === 0) throw new Error(`Enter ${ht.change} numbers or URLs, for example 4821 or ${ht.name === "GitLab" ? "https://gitlab.com/acme/api/-/merge_requests/4821" : ht.name === "Bitbucket" ? "https://bitbucket.org/acme/api/pull-requests/4821" : ht.name === "Azure DevOps" ? "https://dev.azure.com/acme/Payments/_git/api/pullrequest/4821" : "https://github.com/acme/api/pull/4821"}`);
    if (numbers.length > 200) throw new Error(`Add at most 200 ${ht.changes} at a time`);
    const ws = await assertWorkspace(actor, required(fd, "workspaceId"));
    const [set] = await db.select({ id: evalSets.id }).from(evalSets).where(eq(evalSets.id, evalSetId));
    if (!set) throw new Error("eval set not found");
    const incidentUrl = type === "incident" ? httpUrl(field(fd, "incidentUrl")) : null;
    const added = await db
      .insert(evalCases)
      .values(numbers.map((prNumber) => ({ evalSetId, workspaceId: ws.id, prNumber, type, incidentUrl }) as const))
      .onConflictDoNothing()
      .returning({ id: evalCases.id });
    for (const c of added) await queueImport(c.id);
    revalidatePath(`/admin/evals/${evalSetId}`);
  });
}

/** Queues the import of one PR. If the queue can't take it, the row says so instead of staying on "Importing". */
async function queueImport(caseId: string) {
  try {
    await enqueueEval({ kind: "import", caseId });
  } catch (err) {
    console.error("[evals] could not queue an import", err);
    await db.update(evalCases).set({ status: "failed", error: "Couldn't queue the import. Re-import to try again." }).where(eq(evalCases.id, caseId));
  }
}

export async function removeEvalCase(caseId: string) {
  return attempt(async () => {
    const c = await evalCase(await authorize("manage_reviewers"), caseId);
    if (!c) return;
    await db.delete(evalCases).where(eq(evalCases.id, caseId));
    revalidatePath(`/admin/evals/${c.evalSetId}`);
  });
}

export async function reimportEvalCase(caseId: string) {
  const ht = await hostTerms();
  return attempt(async () => {
    const c = await evalCase(await authorize("manage_reviewers"), caseId);
    if (!c) throw new Error(`${ht.change} not found in this eval set`);
    await db.update(evalCases).set({ status: "importing", error: null }).where(eq(evalCases.id, caseId));
    await queueImport(caseId);
    revalidatePath(`/admin/evals/${c.evalSetId}`);
  });
}

/** Marks the lines that caused the incident, with one sentence on what went wrong. */
export async function setCulprit(caseId: string, fd: FormData) {
  const ht = await hostTerms();
  return attempt(async () => {
    const actor = await authorize("manage_reviewers");
    const path = required(fd, "path");
    const note = required(fd, "note");
    const startLine = Number(field(fd, "startLine"));
    const endLine = Number(field(fd, "endLine"));
    if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine < 0 || endLine < startLine) throw new Error("Select the culprit lines in the diff first");
    const c = await evalCase(actor, caseId);
    if (!c?.diff) throw new Error(`${ht.change} not imported yet`);
    if (!parseUnifiedDiff(c.diff).some((f) => f.path === path)) throw new Error(`That file is not in this ${ht.change}'s diff`);
    await db.update(evalCases).set({ type: "incident", culprit: { path, startLine, endLine, note } }).where(eq(evalCases.id, caseId));
    revalidatePath(`/admin/evals/${c.evalSetId}`);
    redirect(`/admin/evals/${c.evalSetId}`);
  });
}

// ── Eval runs ───────────────────────────────────────────────────────────────

/** Queues an eval of up to three versions of one reviewer. The live version, when picked, is the baseline. */
export async function startEval(reviewer: string, fd: FormData) {
  const ht = await hostTerms();
  return attempt(async () => {
    const actor = await authorize("manage_reviewers");
    // The model must be one this person may use, and no blocking org or provider budget may be used up.
    const { providerId, model } = await runTarget(actor, { teamId: null }, required(fd, "model"), null, "review");
    const evalSetId = required(fd, "evalSetId");
    const picked = new Set(fd.getAll("versions").map(String));
    const all = await reviewerVersionList(reviewer);
    if (!all) throw new Error("unknown reviewer");
    const versions = all.filter((v) => picked.has(v.key)).sort((a, b) => Number(b.live) - Number(a.live));
    if (versions.length === 0) throw new Error("Pick at least one version to evaluate");
    if (versions.length > MAX_VERSIONS) throw new Error(`Pick at most ${MAX_VERSIONS} versions`);
    const cases = await db.select({ workspaceId: evalCases.workspaceId, status: evalCases.status, type: evalCases.type, culprit: evalCases.culprit }).from(evalCases).where(eq(evalCases.evalSetId, evalSetId));
    // An eval sends every diff in the set to the model this person picks.
    const visible = await visibleWorkspaceIds();
    if (visible && cases.some((c) => !visible.includes(c.workspaceId))) throw new UserError(`This eval set has ${ht.changes} from workspaces you can't open, and an eval sends their diffs to the model you pick. Ask an admin to run it.`);
    const runnable = cases.filter(isRunnable).length;
    if (runnable === 0) throw new Error(`This eval set has no ${ht.changes} ready to replay. Import some, and mark the culprit on incident ${ht.abbrs}.`);
    const [run] = await withAudit(
      actor,
      (tx) =>
        tx
          .insert(evalRuns)
          .values({
            evalSetId,
            reviewer,
            versions: versions.map((v) => ({ key: v.key, label: v.label, prompt: v.prompt })),
            providerId,
            model,
            total: runnable * versions.length,
            createdBy: actor.id,
          })
          .returning(),
      { action: "eval.started", target: { type: "reviewer", name: reviewer }, data: { versions: versions.map((v) => v.label), pullRequests: runnable, model } },
    );
    await enqueueEval({ kind: "run", evalRunId: run!.id });
    redirect(`/admin/evals/runs/${run!.id}`);
  });
}

/** A person's verdict on one comment: noise, valid (a real issue, not the culprit) or catch. An empty label clears it. */
export async function labelComment(resultId: string, index: number, label: string) {
  return attempt(async () => {
    const actor = await authorize("manage_reviewers");
    const next = (COMMENT_LABELS as readonly string[]).includes(label) ? (label as CommentLabel) : null;
    const [r] = isUuid(resultId) ? await db.select().from(evalResults).where(eq(evalResults.id, resultId)) : [];
    if (!r || !(await evalCase(actor, r.evalCaseId)) || !r.comments[index]) throw new Error("comment not found");
    const comments = r.comments.map((c, i) => (i === index ? { ...c, label: next } : c));
    await db.update(evalResults).set({ comments }).where(eq(evalResults.id, resultId));
    revalidatePath(`/admin/evals/runs/${r.evalRunId}`);
  });
}
