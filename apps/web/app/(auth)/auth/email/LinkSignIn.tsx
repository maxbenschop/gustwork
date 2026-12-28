"use client";

import { useActionState } from "react";
import { SubmitButton } from "@/components/auth/SubmitButton";
import { signInWithLink } from "../../actions";

export function LinkSignIn({ token }: { token: string }) {
  const [state, act] = useActionState(signInWithLink.bind(null, token), null);
  if (state?.error) {
    return (
      <div className="stack">
        <p className="form-error" role="alert">
          {state.error}
        </p>
        <a href="/sign-in" className="btn btn-primary btn-md">
          Email me a new link
        </a>
      </div>
    );
  }
  return (
    <form action={act}>
      <SubmitButton>Sign in</SubmitButton>
    </form>
  );
}
