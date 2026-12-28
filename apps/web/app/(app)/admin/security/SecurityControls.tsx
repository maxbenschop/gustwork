"use client";

import { Plus } from "lucide-react";
import { useState } from "react";
import { CopyField } from "@/components/auth/CopyField";
import { FormDialog } from "@/components/Dialog";
import { useAction } from "@/components/forms";
import { useToast } from "@/components/Toast";
import type { ActionResult } from "@/lib/result";

/** "New SCIM token": the token is shown once, here, after it is created. */
export function NewScimToken({
  providers,
  scimUrl,
  unavailable,
  create,
}: {
  providers: { id: string; name: string }[];
  scimUrl: string;
  unavailable: string | null;
  create: (fd: FormData) => Promise<ActionResult<{ token: string }>>;
}) {
  const [token, setToken] = useState<string | null>(null);
  return (
    <>
      <FormDialog
        trigger={
          <>
            <Plus size={14} strokeWidth={2.5} /> New SCIM token
          </>
        }
        triggerClassName="btn btn-md"
        unavailable={unavailable ?? (providers.length ? null : "Set up an identity provider first: SCIM provisions for one.")}
        title="New SCIM token"
        description="Your identity provider uses this token to create, update and deactivate people in Gustwork. It is shown once."
        submitLabel="Create token"
        pendingLabel="Creating…"
        action={async (fd) => {
          const r = await create(fd);
          if (r.ok) setToken(r.data.token);
          return r;
        }}
      >
        <label className="field">
          Identity provider
          <select name="providerId" className="select" required defaultValue={providers[0]?.id}>
            {providers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <span className="hint">The groups it pushes feed this provider&apos;s group mappings.</span>
        </label>
        <label className="field">
          Name
          <input name="name" className="input" placeholder="Okta provisioning" maxLength={100} />
        </label>
      </FormDialog>
      {token && (
        <div className="form-note stack" role="status" style={{ gap: 8, marginTop: 12 }}>
          <p>
            <strong>Copy this token now.</strong> Gustwork keeps only a hash of it, so it can&apos;t be shown again. Enter it in your identity provider with the base URL.
          </p>
          <div className="field">
            SCIM base URL
            <CopyField value={scimUrl} label="SCIM base URL" />
          </div>
          <div className="field">
            Bearer token
            <CopyField value={token} label="SCIM bearer token" />
          </div>
          <div>
            <button type="button" className="btn btn-ghost" onClick={() => setToken(null)}>
              I&apos;ve copied it
            </button>
          </div>
        </div>
      )}
    </>
  );
}

/** "Check DNS": looks the TXT record up now and says what it found. */
export function CheckDomainButton({ check }: { check: () => Promise<ActionResult<{ verified: boolean; message: string }>> }) {
  const toast = useToast();
  const { run, pending } = useAction();
  return (
    <button
      type="button"
      className="btn btn-ghost"
      disabled={pending}
      aria-busy={pending || undefined}
      onClick={() =>
        run(async () => {
          const r = await check();
          if (r.ok) toast(r.data.message, { tone: r.data.verified ? undefined : "bad" });
          return r;
        })
      }
    >
      {pending ? "Checking…" : "Check DNS"}
    </button>
  );
}
