import { hostTerms } from "@/lib/code-host";
import { Bone, LoadingStatus, SkeletonBar, SkeletonLines, SkeletonTable } from "@/components/Skeleton";

const figures = (changes: string) => ["Running", "Needs you", "Waiting on review", `${changes} this week`];

/** Home while your work loads: the real figures band, sections and column headers, with bones for values. */
export default async function Loading() {
  const FIGURES = figures((await hostTerms()).Changes);
  return (
    <div className="page" aria-busy="true">
      <LoadingStatus>Loading your work</LoadingStatus>
      <SkeletonBar title="Home" actions={2} />
      <dl className="figures" aria-hidden>
        {FIGURES.map((label) => (
          <div className="figure" key={label}>
            <dt>{label}</dt>
            <dd>
              <Bone w={28} h={18} style={{ margin: "5px 0" }} />
            </dd>
          </div>
        ))}
      </dl>
      <div className="two-col">
        <div>
          <section className="section" style={{ marginTop: 0 }}>
            <div className="section-head">
              <h2 className="section-title">In flight</h2>
            </div>
            <SkeletonTable
              rows={3}
              columns={[
                { label: "Name", w: 220, role: "grow" },
                { label: "Workspace", w: 96 },
                { label: "Status", w: 80, pill: true },
                { label: "Progress", w: 72 },
                { label: "Updated", w: 44, role: "num", fixed: true },
              ]}
            />
          </section>
          <section className="section">
            <div className="section-head">
              <h2 className="section-title">Workspaces</h2>
            </div>
            <SkeletonTable
              rows={2}
              columns={[
                { label: "Name", w: 110 },
                { label: "Repository", w: 140 },
                { label: "Base branch", w: 48 },
                { label: "Readiness", w: 80, role: "grow" },
                { label: "Sessions", w: 16, role: "num", fixed: true },
                { label: "Created", w: 44, role: "num", fixed: true },
              ]}
            />
          </section>
        </div>
        <aside className="stack" aria-hidden>
          <section className="card">
            <Bone w={120} h={12} />
            <SkeletonLines lines={5} last={0.7} gap={14} />
          </section>
        </aside>
      </div>
    </div>
  );
}
