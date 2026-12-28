import { builtinRole, isBuiltinRole } from "@gustwork/core";
import Link from "next/link";
import { NoAccess } from "@/components/NoAccess";
import { PageHeader } from "@/components/PageHeader";
import { currentUser, denial } from "@/lib/auth";
import { createRole } from "../../actions";
import { editorData } from "../editor-data";
import { RoleEditor } from "../RoleEditor";

export const metadata = { title: "New role" };

export default async function NewRolePage({ searchParams }: { searchParams: Promise<{ from?: string }> }) {
  const blocked = await denial("manage_members");
  if (blocked) return <NoAccess reason={blocked} />;
  const { from } = await searchParams;
  const basedOn = from && isBuiltinRole(from) && from !== "owner" ? from : "member";
  return (
    <div className="page page-form">
      <PageHeader kicker={<Link href="/admin/people/roles">Roles</Link>} title="New role" description="Start from a built-in role, then turn permissions on or off. Permissions a role needs turn on automatically." />
      <RoleEditor
        {...editorData(await currentUser())}
        initial={{ name: from ? `${builtinRole(basedOn).label} (copy)` : "", description: "", basedOn, permissions: [...builtinRole(basedOn).permissions] }}
        submitLabel="Create role"
        action={createRole}
      />
    </div>
  );
}
