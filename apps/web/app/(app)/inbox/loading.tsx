import { Bone, LoadingStatus, SkeletonBar, SkeletonChips, SkeletonTable } from "@/components/Skeleton";

/** The inbox while it loads: real filters with "–" counts and the real column headers. */
export default function Loading() {
  return (
    <div className="page" aria-busy="true">
      <LoadingStatus>Loading your inbox</LoadingStatus>
      <SkeletonBar title="Inbox" actions={1} />
      <div className="page-intro" aria-hidden>
        <Bone w={420} style={{ margin: "5px 0" }} />
      </div>
      <SkeletonChips label="Filter inbox" labels={["All", "Needs you", "Review requested", "Mentions", "Snoozed", "Done"]} />
      <SkeletonTable
        columns={[
          { label: "Item", w: 280, role: "grow" },
          { label: "Reason", w: 110 },
          { label: "Workspace", w: 96 },
          { label: "Time", w: 44, role: "num", fixed: true },
        ]}
      />
    </div>
  );
}
