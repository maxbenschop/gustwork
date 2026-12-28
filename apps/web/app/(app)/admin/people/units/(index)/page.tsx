import Link from "next/link";
import { PageHeader } from "@/components/PageHeader";
import { denial } from "@/lib/auth";
import { unitsWithDetails } from "@/lib/units";
import { PeopleTabs } from "../../PeopleTabs";
import { NewUnitDialog } from "../NewUnitDialog";

export const metadata = { title: "Business units" };

export default async function UnitsPage() {
  const [rows, readOnly] = await Promise.all([unitsWithDetails(), denial("manage_members")]);
  const dialog = <NewUnitDialog unavailable={readOnly} />;
  return (
    <div className="page">
      <PageHeader
        title="People"
        description="Business units group teams and have their own admins. Roles and organization policies stay with the organization."
        actions={dialog}
        tabs={<PeopleTabs current="units" />}
      />
      {rows.length === 0 ? (
        <div className="empty">
          <strong>No business units yet</strong>
          <p>{readOnly ? "You see the business units you belong to here." : "Create one to let a part of the company manage its own teams, models, environments and budgets."}</p>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Cost centre</th>
                <th>Admins</th>
                <th className="grow">Teams</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((u) => (
                <tr key={u.id}>
                  <td>
                    <Link href={`/admin/people/units/${u.id}`} className="cell">
                      {u.name}
                    </Link>
                  </td>
                  <td>{u.costCentre ? <span className="code">{u.costCentre}</span> : <span className="dim">None</span>}</td>
                  <td className="muted">{u.admins.filter((a) => a.status === "active").map((a) => a.name).join(", ") || <span className="dim">None</span>}</td>
                  <td className="muted grow">{u.teams.map((t) => t.name).join(", ") || <span className="dim">None</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
