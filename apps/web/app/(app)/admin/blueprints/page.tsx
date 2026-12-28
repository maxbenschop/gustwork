import { BlueprintSteps } from "@/components/BlueprintSteps";
import { PageHeader } from "@/components/PageHeader";
import { hostTerms } from "@/lib/code-host";
import { allBlueprints } from "@/lib/blueprints";
import { blueprintLabel } from "@/lib/labels";

export const metadata = { title: "Blueprints" };

export default async function BlueprintsPage() {
  const all = await allBlueprints();
  const terms = await hostTerms();
  return (
    <div className="page page-read">
      <PageHeader
        title="Blueprints"
        description="The workflows agents follow. Fixed steps never call a model; agent steps do."
      />
      <div className="stack" style={{ gap: 28 }}>
        {all.map((bp) => (
          <section key={bp.name}>
            <div className="section-head" style={{ marginBottom: 0 }}>
              <h2 className="section-title">{blueprintLabel(bp.name, terms)}</h2>
            </div>
            <p className="section-desc" style={{ marginBottom: 4 }}>{bp.description}</p>
            <p className="faint code">blueprints/{bp.name}.yaml</p>
            <BlueprintSteps steps={bp.steps} />
          </section>
        ))}
      </div>
    </div>
  );
}
