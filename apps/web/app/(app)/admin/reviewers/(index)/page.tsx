import { can, check } from "@gustwork/core";
import { Plus } from "lucide-react";
import Link from "next/link";
import { FormDialog } from "@/components/Dialog";
import { OwnerField } from "@/components/OwnerField";
import { NoAccess } from "@/components/NoAccess";
import { PageHeader } from "@/components/PageHeader";
import { Badge } from "@/components/StatusPill";
import { currentUser } from "@/lib/auth";
import { reviewerNames, reviewerRuns, reviewerVersionList, trustOf } from "@/lib/reviewer-evals";
import { reviewerChoices } from "@/lib/reviewers";
import { ownership } from "@/lib/units";
import { createReviewer } from "../actions";
import { ReviewerTabs } from "../ReviewerTabs";
import { hostTerms } from "@/lib/code-host";

export const metadata = { title: "Reviewers" };

export default async function ReviewersPage() {
  const ht = await hostTerms();
  const me = await currentUser();
  if (!can(me, "view_workspaces")) return <NoAccess reason={check(me, "view_workspaces").reason} />;
  const [presets, all, runs, own] = await Promise.all([reviewerNames(), reviewerChoices(), reviewerRuns(), ownership("manage_reviewers", me)]);
  // Presets first, then reviewers saved in Gustwork; another business unit's are left out (gustwork#220).
  const listed = [...presets.map((name) => ({ name, unitId: null as string | null })), ...all.filter((r) => !presets.includes(r.name) && own.sees(r.unitId))];
  const rows = await Promise.all(
    listed.map(async ({ name, unitId }) => {
      const versions = (await reviewerVersionList(name)) ?? [];
      const live = versions.find((v) => v.live);
      const mine = runs.filter((r) => r.reviewer === name);
      return { name, unitId, versions: versions.length, live, trust: trustOf(live?.key ?? "", mine), evals: mine.length };
    }),
  );
  const showOwner = own.units.length > 0;
  const dialog = (
    <FormDialog
      trigger={
        <>
          <Plus size={14} strokeWidth={2.5} /> New reviewer
        </>
      }
      unavailable={own.addDenied}
      title="New reviewer"
      description={`A reviewer is a prompt that reads a ${ht.change} and reports findings. Workspaces choose which reviewers run in their settings.`}
      submitLabel="Create reviewer"
      pendingLabel="Creating…"
      successMessage="Reviewer created"
      action={createReviewer}
    >
      <OwnerField addTo={own.addTo} noun="reviewer" />
      <label className="field">
        Name
        <input name="name" className="input code" placeholder="pci-compliance" required pattern="[a-z0-9][a-z0-9\-]*" maxLength={60} autoComplete="off" />
        <span className="hint">Lowercase letters, numbers and dashes. Shown in workspace settings and on review comments.</span>
      </label>
      <label className="field">
        Prompt
        <textarea name="prompt" className="textarea code" rows={12} required placeholder="You review changes to payment code for PCI DSS problems: card data in logs, missing encryption, ..." />
        <span className="hint">Becomes version 1 and is live at once. Add versions and run evals from the reviewer&rsquo;s page.</span>
      </label>
    </FormDialog>
  );

  return (
    <div className="page">
      <PageHeader title="Reviewers" description={`AI reviewers that comment on ${ht.changes}. Replay past incidents to see what each one catches.`} tabs={<ReviewerTabs current="reviewers" />} actions={dialog} />
      {rows.length === 0 ? (
        <div className="empty">
          <strong>No reviewers yet</strong>
          <p>Create one here, or add a prompt file to prompts/reviewers/.</p>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th className="grow">Reviewer</th>
                <th hidden={!showOwner}>Owner</th>
                <th>Trust</th>
                <th>Live version</th>
                <th>Versions</th>
                <th>Evals</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.name}>
                  <td className="grow">
                    <Link href={`/admin/reviewers/${r.name}`} className="cell code">
                      {r.name}
                    </Link>
                  </td>
                  <td hidden={!showOwner}>{r.unitId ? own.ownerName(r.unitId) : <span className="muted">Organization</span>}</td>
                  <td>
                    <Badge tone={r.trust.tone}>{r.trust.label}</Badge>
                  </td>
                  <td>{r.live?.label}</td>
                  <td className="muted">{r.versions}</td>
                  <td className="muted">{r.evals}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
