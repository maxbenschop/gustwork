"use client";

import { LoaderCircle } from "lucide-react";
import { useState, useTransition } from "react";
import { getPasskey, passkeyError, passkeysSupported } from "@/lib/webauthn-client";
import { finishPasskeySignIn, startPasskeySignIn } from "../actions";

/**
 * "Sign in with a passkey": one button, no email to type. The browser shows the passkeys it has for
 * this Gustwork (on this device, a synced one, or a phone nearby) and the person confirms with a
 * fingerprint, face or device PIN.
 */
export function PasskeySignIn({ next, primary }: { next: string; primary: boolean }) {
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const signIn = () =>
    start(async () => {
      setError(null);
      if (!passkeysSupported()) return setError("This browser can't use passkeys. Sign in another way.");
      const begun = await startPasskeySignIn();
      if (!begun.options) return setError(begun.error ?? "Passkeys aren't available right now. Sign in another way.");
      let response;
      try {
        response = await getPasskey(begun.options);
      } catch (e) {
        return setError(passkeyError(e, "sign_in"));
      }
      // Redirects when it works.
      const r = await finishPasskeySignIn(response, next);
      if (r?.error) setError(r.error);
    });

  return (
    <div className="stack" style={{ gap: 8 }}>
      <button type="button" className={primary ? "btn btn-primary btn-md" : "btn btn-md"} onClick={signIn} disabled={pending} aria-busy={pending} autoFocus={primary}>
        {pending && <LoaderCircle size={14} className="spin" aria-hidden />}
        Sign in with a passkey
      </button>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
