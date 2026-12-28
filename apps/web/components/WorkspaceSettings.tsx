"use client";

import { Trash2 } from "lucide-react";
import { BaseBranchField } from "./BaseBranchField";
import { BranchPatternField } from "./BranchPatternField";
import { ConfirmDialog } from "./Dialog";
import { useHostTerms } from "./HostTerms";
import { ActionForm, type FormAction, SubmitButton } from "./forms";
import { Unavailable } from "./Unavailable";
import type { ActionResult } from "@/lib/result";

export function WorkspaceSettingsForm({
  workspace,
  branches,
  update,
  suggestBranches,
  readOnly,
}: {
  workspace: { name: string; repo: string; baseBranch: string; branchPattern: string | null };
  /** The organization's branch pattern as it applies here, and its prefix (`{prefix}` in this workspace's own). */
  branches: { pattern: string; prefix: string; stored: string | null };
  update: FormAction;
  /** Branches of the repository on the code host, narrowed by what was typed. */
  suggestBranches: (query: string) => Promise<ActionResult<string[]>>;
  readOnly: string | null;
}) {
  const t = useHostTerms();
  return (
    <ActionForm action={update} success="Workspace saved" inlineError keepValues className="stack" style={{ maxWidth: 480 }}>
      <fieldset disabled={!!readOnly} className="stack" style={{ border: 0, padding: 0, margin: 0 }}>
        <label className="field">
          Name
          <input name="name" className="input" defaultValue={workspace.name} required maxLength={120} />
        </label>
        <div className="field">
          <span>Repository</span>
          <span className="code" style={{ fontWeight: 400 }}>
            {workspace.repo}
          </span>
          <span className="hint">To work on another repository, create a new workspace.</span>
        </div>
        <BaseBranchField name="baseBranch" defaultValue={workspace.baseBranch} suggest={suggestBranches} hint={`Agents branch from here and open ${t.changes} against it, unless a hand-off picks another branch.`} />
        <BranchPatternField
          label="Agent branch names"
          value={workspace.branchPattern ?? ""}
          inherited={branches.pattern}
          parentPrefix={branches.prefix}
          baseBranch={workspace.baseBranch}
          inheritNote={branches.stored ? "Empty uses the organization's pattern; {prefix} is its fixed text." : "Empty uses Gustwork's default; {prefix} is gustwork/."}
        />
      </fieldset>
      <div className="row">
        {readOnly ? (
          <Unavailable reason={readOnly} className="btn btn-primary btn-md" inline>
            Save changes
          </Unavailable>
        ) : (
          <SubmitButton pendingLabel="Saving…">Save changes</SubmitButton>
        )}
      </div>
    </ActionForm>
  );
}

export function DeleteWorkspace({ name, counts, remove, unavailable }: { name: string; counts: { sessions: number; runs: number; active: number }; remove: FormAction; unavailable: string | null }) {
  const t = useHostTerms();
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  return (
    <div className="danger-zone">
      <div>
        <strong>Delete this workspace</strong>
        <span className="muted">Removes it and everything in it from Gustwork. This can't be undone.</span>
      </div>
      <ConfirmDialog
        trigger={
          <>
            <Trash2 size={14} /> Delete workspace
          </>
        }
        triggerClassName="btn btn-md btn-danger-quiet"
        unavailable={unavailable ?? (counts.active > 0 ? `${plural(counts.active, "run is", "runs are")} still queued or running here. Wait for them to finish or cancel them first.` : null)}
        title={`Delete ${name}?`}
        consequences={
          <>
            <p>
              This permanently deletes {plural(counts.sessions, "session", "sessions")} with their messages, plans and comments, and {plural(counts.runs, "run", "runs")} with their logs.
            </p>
            <p>The repository and any {t.changes} agents opened on {t.name} are not touched.</p>
          </>
        }
        confirmLabel="Delete workspace"
        pendingLabel="Deleting…"
        successMessage="Workspace deleted"
        typeToConfirm={name}
        action={remove}
      />
    </div>
  );
}
