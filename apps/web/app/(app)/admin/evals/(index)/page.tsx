import { can, check } from "@gustwork/core";
import { evalCases, evalSets } from "@gustwork/db";
import { asc, eq } from "drizzle-orm";
import { Plus } from "lucide-react";
import Link from "next/link";
import { FormDialog } from "@/components/Dialog";
import { NoAccess } from "@/components/NoAccess";
import { PageHeader } from "@/components/PageHeader";
import { currentUser, denial, organization } from "@/lib/auth";
import { db } from "@/lib/db";
import { Time } from "@/components/Time";
import { createEvalSet } from "../../reviewers/actions";
import { ReviewerTabs } from "../../reviewers/ReviewerTabs";
import { hostTerms } from "@/lib/code-host";

export const metadata = { title: "Eval sets" };

export default async function EvalSetsPage() {
  const ht = await hostTerms();
  const me = await currentUser();
  if (!can(me, "view_workspaces")) return <NoAccess reason={check(me, "view_workspaces").reason} />;
  const org = await organization();
  const [sets, cases, readOnly] = await Promise.all([
    db.select().from(evalSets).where(eq(evalSets.organizationId, org.id)).orderBy(asc(evalSets.name)),
    db.select({ evalSetId: evalCases.evalSetId, type: evalCases.type }).from(evalCases),
    denial("manage_reviewers"),
  ]);
  const count = (id: string, type: "incident" | "clean") => cases.filter((c) => c.evalSetId === id && c.type === type).length;
  const dialog = (
    <FormDialog
      trigger={
        <>
          <Plus size={14} strokeWidth={2.5} /> New eval set
        </>
      }
      unavailable={readOnly}
      title="New eval set"
      description={`A set of past ${ht.changes} reviewers are scored against. You add the ${ht.changes} next.`}
      submitLabel="Create eval set"
      pendingLabel="Creating…"
      action={createEvalSet}
    >
      <label className="field">
        Name
        <input name="name" className="input" placeholder="Payments incidents 2026" required />
      </label>
    </FormDialog>
  );

  return (
    <div className="page">
      <PageHeader title="Reviewers" description={`Eval sets are past ${ht.changes} with a known answer, to score reviewers against.`} actions={dialog} tabs={<ReviewerTabs current="sets" />} />
      {sets.length === 0 ? (
        <div className="empty">
          <strong>No eval set yet</strong>
          <p>Add {ht.abbrs} that caused incidents, and some clean ones, to see what each reviewer catches. Create one with New eval set.</p>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th className="grow">Eval set</th>
                <th>Incident {ht.abbrs}</th>
                <th>Clean {ht.abbrs}</th>
                <th className="when">Created</th>
              </tr>
            </thead>
            <tbody>
              {sets.map((s) => (
                <tr key={s.id}>
                  <td className="grow">
                    <Link href={`/admin/evals/${s.id}`} className="cell">
                      {s.name}
                    </Link>
                  </td>
                  <td>{count(s.id, "incident")}</td>
                  <td>{count(s.id, "clean")}</td>
                  <td className="muted when">
                    <Time date={s.createdAt} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
