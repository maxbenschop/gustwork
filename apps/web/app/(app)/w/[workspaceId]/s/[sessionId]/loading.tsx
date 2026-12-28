import { Bone, LoadingStatus, SkeletonLines } from "@/components/Skeleton";

/**
 * A session while it loads: the conversation and the plan side by side, in the real panes. Below
 * 1100px only the conversation shows, as the page itself opens on Chat.
 */
export default function Loading() {
  return (
    <div className="session" data-tab="chat" aria-busy="true">
      <LoadingStatus>Loading the session</LoadingStatus>
      {/* The page's Chat | Plan switch (SessionShell), shown only below 1100px by its own CSS. */}
      <div className="session-tabs" aria-hidden>
        <button type="button" className="session-tab" aria-pressed="true" tabIndex={-1}>
          Chat
        </button>
        <button type="button" className="session-tab" aria-pressed="false" tabIndex={-1}>
          Plan
        </button>
      </div>
      <section className="pane" aria-hidden>
        <div className="pane-head">
          <div className="row" style={{ gap: 8 }}>
            <Bone w={88} h={12} />
            <Bone w={180} h={12} />
          </div>
        </div>
        <div className="pane-body messages">
          <div className="skeleton-message mine">
            <Bone w="62%" h={40} />
          </div>
          <div className="skeleton-message">
            <Bone w={140} h={10} />
            <SkeletonLines lines={3} last={0.5} />
          </div>
          <div className="skeleton-message">
            <Bone w={120} h={10} />
            <SkeletonLines lines={4} last={0.7} />
            <Bone w="100%" h={72} className="skeleton-control" style={{ marginTop: 6 }} />
          </div>
        </div>
        <div className="composer">
          <Bone h={72} className="skeleton-control" />
          <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
            <Bone w={120} h={30} className="skeleton-control" />
            <Bone w={180} h={30} className="skeleton-control" />
            <Bone w={56} h={30} className="skeleton-control" />
          </div>
        </div>
      </section>
      <section className="pane plan-pane" aria-hidden>
        <div className="plan-tabs">
          <Bone w={180} h={12} />
        </div>
        <div className="pane-body">
          <div className="plan-doc">
            <Bone w="55%" h={22} style={{ marginBottom: 28 }} />
            {[4, 3, 5].map((n, i) => (
              <div key={i} style={{ marginBottom: 28 }}>
                <Bone w={[110, 140, 90][i]} h={14} style={{ marginBottom: 14 }} />
                <SkeletonLines lines={n} last={0.45 + i * 0.15} gap={12} />
              </div>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
}
