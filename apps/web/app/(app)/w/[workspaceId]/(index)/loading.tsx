import { LoadingStatus, SkeletonBar, SkeletonSummary, SkeletonTable, SkeletonTabs, SkeletonTitle } from "@/components/Skeleton";

/** A workspace while it loads: name, facts, the real tabs and the sessions table's headers. */
export default function Loading() {
  return (
    <div className="page" aria-busy="true">
      <LoadingStatus>Loading the workspace</LoadingStatus>
      <SkeletonBar parent="Workspaces" actions={2} />
      <SkeletonTitle w={200} />
      <SkeletonSummary items={[{ label: "Repository", w: 120 }, { label: "Base branch", w: 40 }, { label: "Team", w: 140 }]} />
      <SkeletonTabs labels={["Sessions", "Runs", "Blueprints", "Docs", "Readiness", "Settings"]} />
      <SkeletonTable
        rows={4}
        columns={[
          { label: "Session", w: 260, role: "grow" },
          { label: "Started by", w: 64 },
          { label: "Plan", w: 96 },
          { label: "Started", w: 44, role: "num", fixed: true },
        ]}
      />
    </div>
  );
}
