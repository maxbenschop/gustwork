"use client";

import { Plus } from "lucide-react";
import { useState } from "react";
import { CopyField } from "@/components/auth/CopyField";
import { ConfirmDialog, FormDialog } from "@/components/Dialog";
import { useAction } from "@/components/forms";
import { useToast } from "@/components/Toast";
import type { ActionResult } from "@/lib/result";
import { DEFAULT_SERVICE_TOKEN_DAYS, SERVICE_TOKEN_DAY_OPTIONS } from "@/lib/service-token-days";

type TokenAction = (fd: FormData) => Promise<ActionResult<{ token: string }>>;

const dayLabel = (d: number) => (d === 365 ? "1 year" : `${d} days`);

/** A new token, shown once after it is created or rotated. */
function Reveal({ token, onDone }: { token: string; onDone: () => void }) {
  return (
    <div className="form-note stack" role="status" aria-live="polite" style={{ gap: 8, marginTop: 12 }}>
      <p>
        <strong>Copy this token now.</strong> Gustwork keeps only a hash of it, so it can&apos;t be shown again. Store it as a secret in your CI or deploy system and send it as{" "}
        <code>Authorization: Bearer …</code>.
      </p>
      <CopyField value={token} label="Service account token" />
      <div>
        <button type="button" className="btn btn-ghost" onClick={onDone}>
          I&apos;ve copied it
        </button>
      </div>
    </div>
  );
}

/** "New token": a name, an expiry and the workspaces it reaches. */
export function NewServiceToken({ accountName, workspaces, unavailable, create }: { accountName: string; workspaces: { id: string; name: string }[]; unavailable: string | null; create: TokenAction }) {
  const [token, setToken] = useState<string | null>(null);
  const [reach, setReach] = useState<"all" | "some">("all");
  return (
    <>
      <FormDialog
        trigger={
          <>
            <Plus size={14} strokeWidth={2.5} /> New token
          </>
        }
        triggerClassName="btn btn-md"
        unavailable={unavailable}
        title={`New token for ${accountName}`}
        description="Create one token for each pipeline that uses this account, so you can rotate or revoke it on its own. It is shown once."
        submitLabel="Create token"
        pendingLabel="Creating…"
        action={async (fd) => {
          const r = await create(fd);
          if (r.ok) setToken(r.data.token);
          return r;
        }}
      >
        <label className="field">
          Name
          <input name="name" className="input" placeholder="GitHub Actions" maxLength={100} autoComplete="off" />
        </label>
        <label className="field">
          Expires
          <select name="days" className="select" defaultValue={DEFAULT_SERVICE_TOKEN_DAYS}>
            {SERVICE_TOKEN_DAY_OPTIONS.map((d) => (
              <option key={d} value={d}>
                {dayLabel(d)}
              </option>
            ))}
          </select>
          <span className="hint">Rotate it before then: the old token keeps working for 24 hours.</span>
        </label>
        <fieldset className="field choice">
          <legend>Workspaces</legend>
          <label className="choice-row">
            <input type="radio" name="reach" value="all" checked={reach === "all"} onChange={() => setReach("all")} />
            <span>All workspaces</span>
          </label>
          <label className="choice-row">
            <input type="radio" name="reach" value="some" checked={reach === "some"} onChange={() => setReach("some")} disabled={workspaces.length === 0} />
            <span>Only these</span>
          </label>
          {reach === "some" &&
            workspaces.map((w) => (
              <label key={w.id} className="choice-row">
                <input type="checkbox" name="workspace" value={w.id} />
                <span>{w.name}</span>
              </label>
            ))}
        </fieldset>
      </FormDialog>
      {token && <Reveal token={token} onDone={() => setToken(null)} />}
    </>
  );
}

/** "Rotate": a replacement with the same settings; the old token stops 24 hours later. */
export function RotateServiceToken({ tokenName, unavailable, rotate }: { tokenName: string; unavailable: string | null; rotate: TokenAction }) {
  const [token, setToken] = useState<string | null>(null);
  return (
    <>
      <ConfirmDialog
        trigger={
          <>
            Rotate<span className="sr-only"> {tokenName}</span>
          </>
        }
        triggerClassName="btn btn-ghost"
        unavailable={unavailable}
        title={`Rotate ${tokenName}?`}
        consequences={<p>A new token is issued with the same workspaces and lifetime. The old one keeps working for 24 hours, so you can update the secret without a failed run.</p>}
        confirmLabel="Rotate token"
        pendingLabel="Rotating…"
        action={async (fd) => {
          const r = await rotate(fd);
          if (r.ok) setToken(r.data.token);
          return r;
        }}
      />
      {token && <Reveal token={token} onDone={() => setToken(null)} />}
    </>
  );
}

/** Disable is reversible, so it acts at once and offers Undo. */
export function DisableServiceAccount({ disabled, setEnabled }: { disabled: boolean; setEnabled: (enabled: boolean) => Promise<ActionResult> }) {
  const toast = useToast();
  const { run, pending } = useAction();
  const label = disabled ? "Enable" : "Disable";
  return (
    <button
      type="button"
      className="btn btn-md"
      disabled={pending}
      aria-busy={pending || undefined}
      onClick={() =>
        run(() => setEnabled(disabled), {
          onSuccess: () =>
            disabled ? toast("Service account enabled") : toast("Service account disabled: its tokens stop working", { action: { label: "Undo", onClick: () => void setEnabled(true) } }),
        })
      }
    >
      {label}
    </button>
  );
}
