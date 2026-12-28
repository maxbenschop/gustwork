"use client";

import { LoaderCircle } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { useToast } from "@/components/Toast";
import { createPasskey, passkeyError, passkeysSupported } from "@/lib/webauthn-client";
import { finishPasskeyRegistration, startPasskeyRegistration } from "@/app/(app)/account/actions";

/**
 * "Add a passkey": the browser asks the device (or a phone, or a security key) to make one, and the
 * person confirms with a fingerprint, face or device PIN. `next`: where to go once it is added (the
 * prompt after setup and after accepting an invitation); otherwise the page refreshes.
 */
export function AddPasskey({ primary, next, label = "Add a passkey" }: { primary?: boolean; next?: string; label?: string }) {
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const router = useRouter();
  const toast = useToast();

  const add = () =>
    start(async () => {
      setError(null);
      if (!passkeysSupported()) return setError("This browser can't make passkeys. Try another browser, or your phone.");
      const begun = await startPasskeyRegistration();
      if (!begun.ok) return setError(begun.error);
      let response;
      try {
        response = await createPasskey(begun.data);
      } catch (e) {
        return setError(passkeyError(e, "add"));
      }
      const r = await finishPasskeyRegistration(response);
      if (!r.ok) return setError(r.error);
      toast(`Passkey added: ${r.data.name}`);
      if (next) router.push(next);
      else router.refresh();
    });

  return (
    <div className="stack" style={{ gap: 8 }}>
      <button type="button" className={primary ? "btn btn-primary btn-md" : "btn btn-md"} onClick={add} disabled={pending} aria-busy={pending}>
        {pending && <LoaderCircle size={14} className="spin" aria-hidden />}
        {label}
      </button>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
