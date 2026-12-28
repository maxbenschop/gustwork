import { LoadingStatus, SkeletonBar, SkeletonChips, SkeletonTable } from "@/components/Skeleton";

/** Runs while they load: the real filter chips and column headers. */
export default function Loading() {
  return (
    <div className="page" aria-busy="true">
      <LoadingStatus>Loading runs</LoadingStatus>
      <SkeletonBar title="Runs" />
      <SkeletonChips label="Filter runs" labels={["All", "In progress", "Needs you", "Succeeded", "Failed", "Deployed", "Deploy failed"]} />
      <SkeletonTable
        rows={8}
        columns={[
          { label: "Run", w: 130 },
          { label: "Status", w: 84, pill: true },
          { label: "Workspace", w: 88 },
          { label: "Started by", w: 64 },
          { label: "Branch", w: 240, role: "grow" },
          { label: "Model", w: 120 },
          { label: "Duration", w: 44, role: "num" },
          { label: "Started", w: 44, role: "num", fixed: true },
        ]}
      />
    </div>
  );
}
