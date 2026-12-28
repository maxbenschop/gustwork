import { Hand, Undo2 } from "lucide-react";
import { handBackRun, takeOverRun } from "@/app/actions";
import { FormDialog } from "@/components/Dialog";

export function TakeOverDialog({ runId, unavailable, variant = "primary" }: { runId: string; unavailable?: string | null; variant?: "primary" | "outline" }) {
  return (
    <FormDialog
      trigger={
        <>
          <Hand size={14} strokeWidth={2.25} /> Take over
        </>
      }
      triggerClassName={variant === "primary" ? "btn btn-primary btn-md" : "btn btn-md"}
      unavailable={unavailable}
      title="Take over this run?"
      description="The agent stops and waits. You get a writable shell and editor access until you hand back."
      submitLabel="Take over"
      pendingLabel="Taking over…"
      action={takeOverRun.bind(null, runId)}
    >
      <p className="hint">The agent and any command it is running get up to 60 seconds to finish, then they are stopped. A clone or a push that is under way finishes first. Stopped commands run again after you hand back.</p>
    </FormDialog>
  );
}

export function HandBackDialog({ runId, driver, own }: { runId: string; driver: string; own: boolean }) {
  return (
    <FormDialog
      trigger={
        <>
          <Undo2 size={14} strokeWidth={2.25} /> Hand back
        </>
      }
      title="Hand back to the agent"
      description={
        own
          ? "The agent continues where it stopped. It is shown what you changed in the working tree, and your note."
          : `${driver} has control. Handing back closes their terminal and lets the agent continue.`
      }
      submitLabel="Hand back"
      pendingLabel="Handing back…"
      successMessage="Handed back to the agent"
      action={handBackRun.bind(null, runId)}
    >
      <label className="field">
        What should the agent know?
        <textarea name="note" className="textarea" maxLength={4000} placeholder="The spec was flaky because of the frozen clock. I fixed ledger_spec.rb:88; don't touch that file again." />
        <span className="hint">Optional. Sent to the agent with the diff of your changes.</span>
      </label>
    </FormDialog>
  );
}
