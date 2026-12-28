"use client";

import { useRouter } from "next/navigation";
import { AllowedHostsField } from "@/components/AllowedHostsField";
import { FormDialog } from "@/components/Dialog";
import type { FormAction } from "@/components/forms";
import { useToast } from "@/components/Toast";

/**
 * An environment's "Allowed hosts" dialog, opened from a blocked request on a run ("Allow this
 * host"): it opens on arrival with the blocked host added to the list and its preset suggested.
 * After saving, a toast offers the way back to the run.
 */
export function AllowHostDialog(props: {
  envName: string;
  initial: string[];
  host: string;
  suggest?: string;
  runId?: string;
  action: FormAction;
}) {
  const toast = useToast();
  const router = useRouter();
  const already = props.initial.includes(props.host);
  const initial = already ? props.initial : [...props.initial, props.host];
  return (
    <FormDialog
      trigger="Allowed hosts"
      triggerClassName="btn btn-ghost"
      title={`Allowed hosts for ${props.envName}`}
      description={`${already ? `${props.host} is already on the list.` : `${props.host} was added at the end of the list.`} Sandboxes have no internet access except to these hosts, the model gateway and the git host.`}
      submitLabel="Save hosts"
      pendingLabel="Saving…"
      defaultOpen
      action={props.action}
      onSuccess={() => {
        const runId = props.runId;
        toast(
          `Allowed hosts for ${props.envName} saved. They apply to runs that start from now on.`,
          runId ? { action: { label: "Back to run", onClick: () => router.push(`/runs/${runId}`) } } : undefined,
        );
        // Drop ?allow= so a reload doesn't open the dialog again.
        router.replace("/admin/environments");
      }}
    >
      <AllowedHostsField initial={initial} suggest={props.suggest ? { presetId: props.suggest, host: props.host } : undefined} focusHost />
    </FormDialog>
  );
}
