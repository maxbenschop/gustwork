import { LoadingStatus, SkeletonBar, SkeletonChips, SkeletonTable } from "@/components/Skeleton";
import { listTerms } from "@/lib/code-host";
import { VIEWS } from "@/lib/reviews";

/** Review queues while they load: real queue chips with "–" counts and the real column headers. */
export default async function Loading() {
  const t = await listTerms();
  return (
    <div className="page" aria-busy="true">
      <LoadingStatus>Loading review requests</LoadingStatus>
      <SkeletonBar title="Reviews" />
      <SkeletonChips label="Review queues" labels={VIEWS.map((v) => v.label)} />
      <SkeletonTable
        columns={[
          { label: t.Change, w: 300, role: "grow" },
          { label: "Requested because", w: 120 },
          { label: "Size", w: 40 },
          { label: "Risk", w: 56, pill: true },
          { label: "AI review", w: 64 },
          { label: "Stack", w: 40 },
          { label: "Waiting", w: 36, role: "num", fixed: true },
        ]}
      />
    </div>
  );
}
