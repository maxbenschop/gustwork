import { can } from "@gustwork/core";
import { notFound } from "next/navigation";
import { currentUser } from "@/lib/auth";
import { reviewerOwner, reviewerVersionList } from "@/lib/reviewer-evals";
import { ownership } from "@/lib/units";

/** A missing reviewer, or another business unit's, is a 404 before the skeleton streams (HALL-143). */
export default async function ReviewerLayout({ children, params }: { children: React.ReactNode; params: Promise<{ name: string }> }) {
  const me = await currentUser();
  if (!can(me, "view_workspaces")) return children;
  const { name } = await params;
  const [versions, owner, own] = await Promise.all([reviewerVersionList(name), reviewerOwner(name), ownership("manage_reviewers", me)]);
  if (!versions || !own.sees(owner.unitId)) notFound();
  return children;
}
