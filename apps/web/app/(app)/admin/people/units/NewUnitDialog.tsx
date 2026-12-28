import { Plus } from "lucide-react";
import { FormDialog } from "@/components/Dialog";
import { createUnit } from "./actions";

/** "New business unit", from the Business units tab and, before the first unit exists, from Teams. */
export function NewUnitDialog({ unavailable, trigger, triggerClassName }: { unavailable?: string | null; trigger?: React.ReactNode; triggerClassName?: string }) {
  return (
    <FormDialog
      trigger={
        trigger ?? (
          <>
            <Plus size={14} strokeWidth={2.5} /> New business unit
          </>
        )
      }
      triggerClassName={triggerClassName}
      unavailable={unavailable}
      title="New business unit"
      description="A set of teams that runs itself. Its admins manage its teams, workspaces, budgets and its own models, environments and tools, and nothing outside it."
      submitLabel="Create business unit"
      pendingLabel="Creating…"
      successMessage="Business unit created"
      action={createUnit}
    >
      <label className="field">
        Name
        <input name="name" className="input" placeholder="Payments" required autoComplete="off" maxLength={120} />
      </label>
      <label className="field">
        Cost centre
        <input name="costCentre" className="input" placeholder="CC-4100" autoComplete="off" maxLength={80} />
        <span className="hint">Optional. Usage and the chargeback export charge the unit&rsquo;s spend to it, unless a team has its own.</span>
      </label>
    </FormDialog>
  );
}
