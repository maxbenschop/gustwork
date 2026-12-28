import { Bone, LoadingStatus, SkeletonBar } from "@/components/Skeleton";

/** New session while the workspace's models load: the form's real shape. */
export default function Loading() {
  return (
    <div className="page page-form" aria-busy="true">
      <LoadingStatus>Loading</LoadingStatus>
      <SkeletonBar title="New session" parent />
      <div className="page-intro">
        <h1 className="page-title">New session</h1>
        <Bone w="86%" style={{ marginTop: 12 }} />
      </div>
      <div className="stack" aria-hidden>
        <Bone h={120} className="skeleton-control" />
        <div className="row" style={{ gap: 12 }}>
          <Bone w={200} h={30} className="skeleton-control" />
          <Bone w={240} h={30} className="skeleton-control" />
        </div>
        <div className="row" style={{ gap: 8, marginTop: 8 }}>
          <Bone w={112} h={30} className="skeleton-control" />
          <Bone w={72} h={30} className="skeleton-control" />
        </div>
      </div>
    </div>
  );
}
