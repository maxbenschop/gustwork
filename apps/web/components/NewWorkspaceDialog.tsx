import { Plus } from "lucide-react";
import { createWorkspace, repoDefaultBranch } from "@/app/actions";
import { codeHosts, repoField } from "@/lib/code-host";
import { AutoReviewChoice } from "./AutoReviewChoice";
import { NewWorkspaceRepoFields } from "./BaseBranchField";
import { FormDialog } from "./Dialog";

export async function NewWorkspaceDialog({
  primary = false,
  trigger,
  triggerClassName,
  unavailable,
  teams = [],
  defaultTeamId = null,
  noTeam = true,
  defaultOpen = false,
}: {
  primary?: boolean;
  /** Replaces the "New workspace" button's content and class, for a step in a checklist. */
  trigger?: React.ReactNode;
  triggerClassName?: string;
  unavailable?: string | null;
  teams?: { id: string; name: string }[];
  defaultTeamId?: string | null;
  /** Whether "No team" is offered: not to a business unit's admin, who adds workspaces to their own teams. */
  noTeam?: boolean;
  /** Open on first render, for links to /?new=workspace. Ignored when the person can't create workspaces. */
  defaultOpen?: boolean;
}) {
  // Every code host the install reaches, the default first (gustwork#212): with more than one, the dialog asks which.
  const hosts = (await codeHosts()).map((h) => ({ kind: h.kind, name: h.terms.name, ...repoField(h.kind), placeholder: h.kind === "azure-devops" ? "acme/Payments/payments-api" : "acme/payments-api" }));
  return (
    <FormDialog
      trigger={
        trigger ?? (
          <>
            <Plus size={14} strokeWidth={2.5} /> New workspace
          </>
        )
      }
      triggerClassName={triggerClassName ?? (primary ? "btn btn-primary btn-md" : "btn")}
      unavailable={unavailable}
      title="New workspace"
      description="A workspace connects one repository to a team's sessions, plans and runs. Only that team, and admins, can see it."
      submitLabel="Create workspace"
      pendingLabel="Creating…"
      defaultOpen={defaultOpen}
      action={createWorkspace}
    >
      <NewWorkspaceRepoFields hosts={hosts} defaultBranch={repoDefaultBranch} />
      <label className="field">
        Team
        <select name="teamId" className="select" defaultValue={defaultTeamId ?? teams[0]?.id ?? ""}>
          {teams.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
          {noTeam && <option value="">No team (admins only)</option>}
        </select>
        <span className="hint">{teams.length ? "You can move it to another team later." : "No teams yet. Create one in Settings > People > Teams, then move the workspace there."}</span>
      </label>
      <AutoReviewChoice teamId={defaultTeamId ?? teams[0]?.id ?? null} />
    </FormDialog>
  );
}
