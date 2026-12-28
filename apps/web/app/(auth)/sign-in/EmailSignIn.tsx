"use client";

import { useActionState, useEffect, useRef } from "react";
import { SubmitButton } from "@/components/auth/SubmitButton";
import { sendSignInLink, signInWithCode, type FormState } from "../actions";

/** "Email me a sign-in link", then the 6-digit code from that email for signing in on this device. */
export function EmailSignIn({ next, primary, minutes }: { next: string; primary: boolean; minutes: number }) {
  const [sent, send] = useActionState(sendSignInLink, null);
  const [checked, check] = useActionState(signInWithCode, null);
  const state: FormState = checked ?? sent;
  const codeRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (sent?.sent) codeRef.current?.focus();
  }, [sent]);

  if (sent?.sent) {
    return (
      <div className="stack">
        <p className="form-note" role="status">
          {sent.error ?? (
            <>
              We sent a link and a 6-digit code to <strong>{sent.sent}</strong>. Both expire in {minutes} minutes. If nothing arrives, check the address, or ask the owner for a sign-in link.
            </>
          )}
        </p>
        <form action={check} className="stack">
          <input type="hidden" name="email" value={sent.sent} />
          <input type="hidden" name="next" value={next} />
          <label className="field">
            Code
            <input ref={codeRef} name="code" className="input code-input" autoComplete="one-time-code" inputMode="numeric" pattern="[0-9 ]{6,7}" maxLength={7} placeholder="000000" required aria-invalid={Boolean(checked?.error)} />
          </label>
          {checked?.error && (
            <p className="form-error" role="alert">
              {checked.error}
            </p>
          )}
          <SubmitButton>Sign in</SubmitButton>
        </form>
        <form action={send}>
          <input type="hidden" name="email" value={sent.sent} />
          <input type="hidden" name="next" value={next} />
          <SubmitButton className="btn btn-ghost btn-md">Email me a new link</SubmitButton>
        </form>
      </div>
    );
  }

  return (
    <form action={send} className="stack">
      <input type="hidden" name="next" value={next} />
      <label className="field">
        Work email
        <input name="email" type="email" className="input" autoComplete="email" placeholder="ana@acme.com" required autoFocus={primary} />
      </label>
      {state?.error && (
        <p className="form-error" role="alert">
          {state.error}
        </p>
      )}
      <SubmitButton className={primary ? "btn btn-primary btn-md" : "btn btn-md"}>Email me a sign-in link</SubmitButton>
    </form>
  );
}
