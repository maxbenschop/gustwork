import { ChevronRight } from "lucide-react";
import { LoadingStatus, SkeletonBar, SkeletonFacts, SkeletonList, SkeletonSummary, SkeletonTabs, SkeletonTitle } from "@/components/Skeleton";

/** A run while it loads: title and status, the summary strip, Activity and the Details rail, in place. */
export default function Loading() {
  return (
    <div className="page" aria-busy="true">
      <LoadingStatus>Loading the run</LoadingStatus>
      <SkeletonBar parent="Runs" actions={1} />
      <SkeletonTitle w={300} badge />
      <SkeletonSummary items={[{ label: "Started", w: 48 }, { label: "Duration", w: 56 }, { label: "Workspace", w: 88 }, { label: "Model", w: 120 }, { label: "Tokens", w: 56 }, { label: "Est. cost", w: 48 }]} />
      <div className="two-col">
        <div>
          <SkeletonTabs labels={["Activity", "Terminal"]} />
          <SkeletonList rows={7} />
        </div>
        <aside className="rail-wrap" aria-hidden>
          <div className="rail-head">
            <ChevronRight size={14} className="chev" aria-hidden />
            Details
          </div>
          <div className="skeleton-fold">
            <SkeletonFacts labels={["Run ID", "Repository", "Branch", "Provider", "Model calls", "Agent", "Created"]} />
          </div>
        </aside>
      </div>
    </div>
  );
}
