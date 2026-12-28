import type { ReviewState } from "@gustwork/core";
import { and, eq, inArray, sql } from "drizzle-orm";
import { planReviews } from "./schema";
import type { Exec } from "./threads";

export interface ReviewRequestResult {
  reviewerId: string;
  reviewerName: string;
  /** Their verdict before this request, kept as is; null when they had no review of this version. */
  previous: ReviewState | null;
}

/**
 * Asks people to review one plan version (HALL-22). A request never overwrites a verdict:
 * - no review yet: a "requested" row with the requester's note;
 * - "requested" or "changes_requested": only the request note, requester and time change.
 *   "Changes requested" keeps blocking, and the reviewer's comment (`body`) stays, until
 *   that reviewer approves or the plan is revised;
 * - "approved": untouched.
 * Run it inside a transaction with the audit event so the two can't disagree.
 */
export async function requestReviews(
  tx: Exec,
  input: { planVersionId: string; reviewers: { id: string; name: string }[]; note: string; requestedBy: string },
): Promise<ReviewRequestResult[]> {
  if (!input.reviewers.length) return [];
  const ids = input.reviewers.map((r) => r.id);
  const before = await tx
    .select({ reviewerId: planReviews.reviewerId, state: planReviews.state })
    .from(planReviews)
    .where(and(eq(planReviews.planVersionId, input.planVersionId), inArray(planReviews.reviewerId, ids)));
  const now = new Date();
  for (const r of input.reviewers) {
    await tx
      .insert(planReviews)
      .values({ planVersionId: input.planVersionId, reviewerId: r.id, reviewerName: r.name, state: "requested", requestNote: input.note, requestedBy: input.requestedBy })
      .onConflictDoUpdate({
        target: [planReviews.planVersionId, planReviews.reviewerId],
        set: { requestNote: input.note, requestedBy: input.requestedBy, updatedAt: now },
        setWhere: sql`${planReviews.state} <> 'approved'`,
      });
  }
  return input.reviewers.map((r) => ({ reviewerId: r.id, reviewerName: r.name, previous: before.find((b) => b.reviewerId === r.id)?.state ?? null }));
}
