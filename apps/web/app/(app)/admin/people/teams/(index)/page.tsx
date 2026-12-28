import { Plus } from "lucide-react";
import Link from "next/link";
import { FormDialog } from "@/components/Dialog";
import { PageHeader } from "@/components/PageHeader";
import { OwnerField } from "@/components/OwnerField";
import { check, costCentreFor } from "@gustwork/core";
import { currentUser } from "@/lib/auth";
import { ownership, unitList } from "@/lib/units";
import { teamsWithMembers } from "@/lib/people";
import { createTeam } from "../../actions";
import { PeopleTabs } from "../../PeopleTabs";
import { NewUnitDialog } from "../../units/NewUnitDialog";

export const metadata = { title: "Teams" };

export default async function TeamsPage() {
  const [all, own, units, me] = await Promise.all([teamsWithMembers(), ownership("manage_members"), unitList(), currentUser()]);
  // Another business unit's teams are left out; your own teams always show.
  const rows = all.filter((t) => own.sees(t.unitId) || me.teams.includes(t.id));
  const readOnly = own.addDenied;
  const unitOf = new Map(units.map((u) => [u.id, u]));
  const centre = (t: (typeof rows)[number]) => costCentreFor(t, t.unitId ? unitOf.get(t.unitId) : null);
  const dialog = (
    <FormDialog
      trigger={
        <>
          <Plus size={14} strokeWidth={2.5} /> New team
        </>
      }
      unavailable={readOnly}
      title="New team"
      submitLabel="Create team"
      pendingLabel="Creating…"
      successMessage="Team created"
      action={createTeam}
    >
      <label className="field">
        Name
        <input name="name" className="input" placeholder="Payments" required autoComplete="off" />
      </label>
      <OwnerField addTo={own.addTo} noun="team" />
    </FormDialog>
  );
  return (
    <div className="page">
      <PageHeader title="People" description="Teams own workspaces: only their members and admins see them." actions={dialog} tabs={<PeopleTabs current="teams" />} />
      {rows.length === 0 ? (
        <div className="empty">
          <strong>No teams yet</strong>
          <p>Teams get workspaces, models and budgets together. Create one with New team.</p>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th hidden={units.length === 0}>Business unit</th>
                <th>Cost centre</th>
                <th>Leads</th>
                <th className="num">Members</th>
                <th>Workspaces</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((t) => (
                <tr key={t.id}>
                  <td>
                    <Link href={`/admin/people/teams/${t.id}`} className="cell">
                      {t.name}
                    </Link>
                  </td>
                  <td hidden={units.length === 0}>
                    {t.unitId ? (
                      <Link href={`/admin/people/units/${t.unitId}`} className="link">
                        {own.ownerName(t.unitId)}
                      </Link>
                    ) : (
                      <span className="dim">None</span>
                    )}
                  </td>
                  <td>{centre(t) ? <span className="code">{centre(t)}</span> : <span className="dim">None</span>}</td>
                  <td className="muted">{t.members.filter((m) => m.lead).map((m) => m.name).join(", ") || <span className="dim">None</span>}</td>
                  <td className="num">{t.members.length}</td>
                  <td className="muted">{t.workspaces.map((w) => w.name).join(", ") || <span className="dim">None</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {/* Until the first unit exists the Business units tab is hidden; this is the way in (gustwork#198). */}
      {units.length === 0 && check(me, "manage_members").allowed && (
        <div className="table-foot">
          Several departments that each run their own teams and budgets? <NewUnitDialog trigger="Add a business unit" triggerClassName="link-btn" />
        </div>
      )}
    </div>
  );
}
