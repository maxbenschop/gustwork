import { can, check, parseUnifiedDiff } from "@gustwork/core";
import { evalCases, evalSets, workspaces } from "@gustwork/db";
import { and, eq } from "drizzle-orm";
import Link from "next/link";
import { notFound } from "next/navigation";
import { CulpritPicker } from "@/components/CulpritPicker";
import { NoAccess } from "@/components/NoAccess";
import { PageHeader } from "@/components/PageHeader";
import { Badge } from "@/components/StatusPill";
import { workspaceForPage } from "@/lib/access";
import { currentUser, denial } from "@/lib/auth";
import { db } from "@/lib/db";
import { setCulprit } from "../../../../reviewers/actions";
import { CASE_TYPE } from "../../../labels";
import { hostTerms } from "@/lib/code-host";

export const metadata = { title: "Mark the culprit" };

const UUID = /^[0-9a-f-]{36}$/i;

export default async function EvalCasePage({ params }: { params: Promise<{ setId: string; caseId: string }> }) {
  const ht = await hostTerms();
  const [{ setId, caseId }, me] = await Promise.all([params, currentUser()]);
  if (!can(me, "view_workspaces")) return <NoAccess reason={check(me, "view_workspaces").reason} />;
  if (!UUID.test(setId) || !UUID.test(caseId)) notFound();
  const [row] = await db
    .select({ kase: evalCases, setName: evalSets.name, repo: workspaces.repo })
    .from(evalCases)
    .innerJoin(evalSets, eq(evalSets.id, evalCases.evalSetId))
    .innerJoin(workspaces, eq(workspaces.id, evalCases.workspaceId))
    .where(and(eq(evalCases.id, caseId), eq(evalCases.evalSetId, setId)));
  const diff = row?.kase.diff;
  if (!row || !diff) notFound();
  const { kase } = row;
  // The diff is its workspace's, for the people who can open that (gustwork#412).
  const access = await workspaceForPage(kase.workspaceId);
  if (!access) notFound();
  if (access.denied) return <NoAccess reason={access.denied} />;
  const readOnly = await denial("manage_reviewers");

  return (
    <div className="page">
      <PageHeader
        kicker={<Link href={`/admin/evals/${setId}`}>{row.setName}</Link>}
        title={
          <span className="row" style={{ gap: 12, flexWrap: "wrap" }}>
            {ht.sigil}{kase.prNumber} {kase.title}
            <Badge tone={CASE_TYPE[kase.type].tone}>{CASE_TYPE[kase.type].label}</Badge>
          </span>
        }
        description={
          <>
            <span className="code">{row.repo}</span> at <span className="code">{kase.headSha?.slice(0, 7)}</span>, the {ht.change}&rsquo;s own head commit.
            {kase.type === "clean" && ` Marking a culprit turns this into an incident ${ht.abbr}.`}
          </>
        }
        actions={
          kase.prUrl && (
            <a href={kase.prUrl} className="btn btn-md" target="_blank" rel="noreferrer">
              Open on {ht.name}
            </a>
          )
        }
      />
      <CulpritPicker files={parseUnifiedDiff(diff)} culprit={kase.culprit} action={setCulprit.bind(null, kase.id)} readOnly={readOnly} />
    </div>
  );
}
