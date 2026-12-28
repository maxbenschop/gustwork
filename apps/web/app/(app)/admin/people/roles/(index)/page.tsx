import { BUILTIN_ROLES, builtinRole } from "@gustwork/core";
import { users } from "@gustwork/db";
import { count, eq } from "drizzle-orm";
import { Plus } from "lucide-react";
import Link from "next/link";
import { PageHeader } from "@/components/PageHeader";
import { Badge } from "@/components/StatusPill";
import { Unavailable } from "@/components/Unavailable";
import { customRoles, denial, organization } from "@/lib/auth";
import { db } from "@/lib/db";
import { PeopleTabs } from "../../PeopleTabs";

export const metadata = { title: "Roles" };

export default async function RolesPage() {
  const org = await organization();
  const [custom, holders, readOnly] = await Promise.all([
    customRoles(),
    db.select({ role: users.role, n: count() }).from(users).where(eq(users.organizationId, org.id)).groupBy(users.role),
    denial("manage_members"),
  ]);
  const held = (key: string) => holders.find((h) => h.role === key)?.n ?? 0;
  const people = (n: number) => (n === 1 ? "1 person" : `${n} people`);

  return (
    <div className="page">
      <PageHeader
        title="People"
        description="One role per person. Built-in roles can't be changed; duplicate one to make a custom role."
        actions={
          <>
            <Link href="/admin/people/roles/compare" className="btn btn-md">
              Compare roles
            </Link>
            {readOnly ? (
              <Unavailable reason={readOnly} className="btn btn-primary btn-md">
                <Plus size={14} strokeWidth={2.5} /> New role
              </Unavailable>
            ) : (
              <Link href="/admin/people/roles/new" className="btn btn-primary btn-md">
                <Plus size={14} strokeWidth={2.5} /> New role
              </Link>
            )}
          </>
        }
        tabs={<PeopleTabs current="roles" />}
      />
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Role</th>
              <th className="grow">Description</th>
              <th className="num">People</th>
              <th>Based on</th>
              <th hidden={!!readOnly}>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {BUILTIN_ROLES.map((r) => (
              <tr key={r}>
                <td>
                  <span className="row">
                    <strong className="strong">{builtinRole(r).label}</strong>
                    <Badge tone="neutral">Built-in</Badge>
                  </span>
                </td>
                <td className="muted wrap grow">
                  {builtinRole(r).description}
                </td>
                <td className="num">{people(held(r))}</td>
                <td className="dim">None</td>
                <td className="row-actions" hidden={!!readOnly}>
                  {r !== "owner" && (
                    <Link href={`/admin/people/roles/new?from=${r}`} className="btn btn-ghost">
                      Duplicate
                    </Link>
                  )}
                </td>
              </tr>
            ))}
            {custom.map((r) => (
              <tr key={r.id}>
                <td>
                  <Link href={`/admin/people/roles/${r.id}`} className="cell">
                    {r.name}
                  </Link>
                </td>
                <td className="muted wrap grow">
                  {r.description || <span className="dim">No description</span>}
                </td>
                <td className="num">{people(held(r.id))}</td>
                <td>{builtinRole(r.basedOn).label}</td>
                <td className="row-actions" hidden={!!readOnly}>
                  <Link href={`/admin/people/roles/${r.id}`} className="btn btn-ghost">
                    Edit
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {custom.length === 0 && <p className="table-foot">No custom roles. Duplicate a built-in role to make one.</p>}
    </div>
  );
}
