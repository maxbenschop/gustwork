"use client";

import { useActionState } from "react";
import { SubmitButton } from "@/components/auth/SubmitButton";
import { verifySignUpLink } from "../actions";

export function LinkSignUp({ token }: { token: string }) {
  const [state, act] = useActionState(verifySignUpLink.bind(null, token), null);
  if (state?.error) {
    return (
      <div className="stack">
        <p className="form-error" role="alert">
          {state.error}
        </p>
        <a href="/sign-up" className="btn btn-primary btn-md">
          Start again
        </a>
      </div>
    );
  }
  return (
    <form action={act}>
      <SubmitButton>Create organization</SubmitButton>
    </form>
  );
}
