import { BUILTIN_ROLES, builtinRole } from "@gustwork/core";
import { users } from "@gustwork/db";
import { and, count, eq } from "drizzle-orm";
import Link from "next/link";
import { notFound } from "next/navigation";
import { NoAccess } from "@/components/NoAccess";
import { PageHeader } from "@/components/PageHeader";
import { currentUser, customRoles, denial } from "@/lib/auth";
import { db } from "@/lib/db";
import { deleteRole, updateRole } from "../../actions";
import { editorData } from "../editor-data";
import { RoleEditor } from "../RoleEditor";
import { FormDialog } from "@/components/Dialog";

export const metadata = { title: "Edit role" };

export default async function EditRolePage({ params }: { params: Promise<{ roleId: string }> }) {
  const blocked = await denial("manage_members");
  if (blocked) return <NoAccess reason={blocked} />;
  const { roleId } = await params;
  const me = await currentUser();
  const custom = await customRoles();
  const role = custom.find((r) => r.id === roleId);
  if (!role) notFound();
  const [{ n } = { n: 0 }] = await db.select({ n: count() }).from(users).where(and(eq(users.organizationId, me.organizationId), eq(users.role, role.id)));
  const replacements = [...BUILTIN_ROLES.filter((r) => r !== "owner").map((r) => ({ key: r, name: builtinRole(r).label })), ...custom.filter((r) => r.id !== role.id).map((r) => ({ key: r.id, name: r.name }))];

  return (
    <div className="page page-read">
      <PageHeader
        kicker={<Link href="/admin/people/roles">Roles</Link>}
        title={role.name}
        description={n === 1 ? "1 person has this role. Changes apply from their next action." : `${n} people have this role. Changes apply from their next action.`}
        actions={
          <FormDialog
            trigger="Delete role"
            triggerClassName="btn btn-md"
            title={`Delete ${role.name}?`}
            description={
              n > 0
                ? `${n === 1 ? "1 person has" : `${n} people have`} this role and ${n === 1 ? "gets" : "get"} the role you choose below, from their next action. Deleting a role can't be undone.`
                : "No one has this role. Deleting it can't be undone."
            }
            danger
            submitLabel="Delete role"
            pendingLabel="Deleting…"
            action={deleteRole.bind(null, role.id)}
          >
            {n > 0 ? (
              <label className="field">
                Role to give {n === 1 ? "them" : `those ${n} people`}
                <select name="replacement" className="select" required defaultValue="member">
                  {replacements.map((r) => (
                    <option key={r.key} value={r.key}>
                      {r.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
          </FormDialog>
        }
      />
      <RoleEditor {...editorData(me)} initial={{ name: role.name, description: role.description, basedOn: role.basedOn, permissions: [...role.permissions] }} submitLabel="Save role" action={updateRole.bind(null, role.id)} />
    </div>
  );
}
