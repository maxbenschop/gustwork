import { BUILTIN_ROLES, OWNER_ONLY, PERMISSION_GROUPS, permissionLabel, resolveRole, type AnyPermission, type Role } from "@gustwork/core";
import Link from "next/link";
import { PageHeader } from "@/components/PageHeader";
import { customRoles } from "@/lib/auth";

export const metadata = { title: "Compare roles" };

/** The permission matrix, with custom roles as extra columns. A real table: every cell is text. */
export default async function CompareRolesPage() {
  const custom = await customRoles();
  const cols: Role[] = [...BUILTIN_ROLES.map((r) => resolveRole(r)), ...custom.map((r) => resolveRole(r.id, custom))];
  const cell = (r: Role, p: AnyPermission) => {
    const yes = r.permissions.has(p);
    const scoped = p === "cancel_runs" && yes && !r.permissions.has("cancel_any_run");
    return (
      <td key={r.key} className={yes ? "yes" : "no"}>
        {yes ? (scoped ? "Own (leads: team's)" : "Yes") : "No"}
      </td>
    );
  };
  return (
    <div className="page">
      <PageHeader kicker={<Link href="/admin/people/roles">Roles</Link>} title="Compare roles" description="What each role can do. One role per person; roles never add together." />
      <div className="table-wrap">
        <table className="table matrix">
          <caption className="sr-only">Permissions by role</caption>
          <thead>
            <tr>
              <th scope="col">Permission</th>
              {cols.map((r) => (
                <th key={r.key} scope="col">
                  {r.name}
                </th>
              ))}
            </tr>
          </thead>
          {PERMISSION_GROUPS.map((g) => (
            <tbody key={g.id}>
              <tr>
                <th scope="rowgroup" colSpan={cols.length + 1} style={{ paddingTop: 16 }}>
                  {g.label}
                </th>
              </tr>
              {g.permissions.map((p) => (
                <tr key={p.id}>
                  <th scope="row">{p.label}</th>
                  {cols.map((r) => cell(r, p.id))}
                </tr>
              ))}
            </tbody>
          ))}
          <tbody>
            <tr>
              <th scope="rowgroup" colSpan={cols.length + 1} style={{ paddingTop: 16 }}>
                Owner only
              </th>
            </tr>
            {OWNER_ONLY.map((p) => (
              <tr key={p}>
                <th scope="row">{permissionLabel(p)}</th>
                {cols.map((r) => cell(r, p))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
