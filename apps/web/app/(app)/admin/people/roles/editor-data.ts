import "server-only";
import { PERMISSION_GROUPS, builtinRole, dependenciesOf, type Actor } from "@gustwork/core";
import type { EditorProps } from "./RoleEditor";

/** Custom roles start from Admin, Member or Viewer; Owner can't be copied. */
const BASES = ["admin", "member", "viewer"] as const;

export function editorData(actor: Actor): Pick<EditorProps, "groups" | "bases"> {
  return {
    groups: PERMISSION_GROUPS.map((g) => ({
      id: g.id,
      label: g.label,
      permissions: g.permissions.map((p) => ({ id: p.id, label: p.label, description: p.description, needs: dependenciesOf(p.id), grantable: actor.role.permissions.has(p.id) })),
    })),
    bases: BASES.map((b) => ({ key: b, label: builtinRole(b).label, permissions: [...builtinRole(b).permissions] })),
  };
}
