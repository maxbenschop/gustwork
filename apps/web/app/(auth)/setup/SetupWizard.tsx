"use client";

import { useActionState, useEffect, useRef, useState, useTransition } from "react";
import { LoaderCircle } from "lucide-react";
import { SubmitButton } from "@/components/auth/SubmitButton";
import { finishSetup, verifySetupCode } from "../actions";

const STEPS = ["Enter setup code", "Create the owner account", "Name your organization"] as const;

/**
 * First-run setup in three steps. Nothing is saved until "Finish setup", which checks the code
 * again, so an abandoned setup leaves no half-made owner behind. No time limit on any step.
 */
export function SetupWizard({ detectedUrl, email }: { detectedUrl: string; email: { ready: boolean; toLog: boolean } }) {
  const [step, setStep] = useState(0);
  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState<string | null>(null);
  const [checking, startCheck] = useTransition();
  const [owner, setOwner] = useState({ name: "", email: "" });
  const [state, finish] = useActionState(finishSetup, null);
  const heading = useRef<HTMLHeadingElement>(null);
  const first = useRef(true);

  // Each step moves focus to its heading, so screen readers announce "Step 2 of 3" and the title.
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    heading.current?.focus();
  }, [step]);

  // A wrong or expired code at the end sends you back to step 1 with the reason.
  useEffect(() => {
    if (state?.error && /setup code|wrong codes/.test(state.error)) {
      setCodeError(state.error);
      setStep(0);
    }
  }, [state]);

  return (
    <div className="auth-card">
      <div>
        <p className="auth-step" aria-live="polite">
          Step {step + 1} of 3
        </p>
        <h1 ref={heading} tabIndex={-1}>
          {STEPS[step]}
        </h1>
      </div>

      {step === 0 && (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            startCheck(async () => {
              const r = await verifySetupCode(code);
              setCodeError(r.ok ? null : (r.error ?? null));
              if (r.ok) setStep(1);
            });
          }}
        >
          <p className="muted">Gustwork printed a setup code in its server log when it started. Entering it proves you installed Gustwork, so nobody else can claim it.</p>
          <label className="field">
            Setup code
            <input
              className="input code-input"
              name="code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              autoComplete="one-time-code"
              inputMode="numeric"
              placeholder="0000-0000"
              maxLength={12}
              required
              autoFocus
              aria-invalid={Boolean(codeError)}
              aria-describedby="code-hint"
            />
            <span className="hint" id="code-hint">
              Look for &quot;Gustwork is not set up&quot; in the log, e.g. <code>docker compose logs web</code>. Restarting Gustwork prints a new code.
            </span>
          </label>
          {codeError && (
            <p className="form-error" role="alert">
              {codeError}
            </p>
          )}
          <button className="btn btn-primary btn-md" disabled={checking} aria-busy={checking}>
            {checking && <LoaderCircle size={14} className="spin" aria-hidden />}
            Continue
          </button>
        </form>
      )}

      {step === 1 && (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            setStep(2);
          }}
        >
          <p className="muted">The owner has full access, including sign-in settings. You can add admins later.</p>
          <label className="field">
            Your name
            <input className="input" value={owner.name} onChange={(e) => setOwner({ ...owner, name: e.target.value })} autoComplete="name" required autoFocus />
          </label>
          <label className="field">
            Work email
            <input className="input" type="email" value={owner.email} onChange={(e) => setOwner({ ...owner, email: e.target.value })} autoComplete="email" placeholder="ana@acme.com" required />
            <span className="hint">You sign in with this address. It must match your account at your identity provider if you set up SSO.</span>
          </label>
          <div className="row between">
            <button type="button" className="btn btn-ghost btn-md" onClick={() => setStep(0)}>
              Back
            </button>
            <button className="btn btn-primary btn-md">Continue</button>
          </div>
        </form>
      )}

      {step === 2 && (
        <form action={finish} className="stack">
          <input type="hidden" name="code" value={code} />
          <input type="hidden" name="ownerName" value={owner.name} />
          <input type="hidden" name="ownerEmail" value={owner.email} />
          <label className="field">
            Organization name
            <input className="input" name="orgName" placeholder="Acme" required autoFocus />
          </label>
          <label className="field">
            Gustwork URL
            <input className="input code" name="baseUrl" type="url" defaultValue={detectedUrl} required />
            <span className="hint">Where your team opens Gustwork. Detected from this request; change it if Gustwork sits behind a proxy, or sign-in links will break.</span>
          </label>
          <div className="field">
            How people sign in
            <div className="methods">
              <div className="method">
                <div>
                  <strong>Email link</strong>
                  <span className="faint">{email.ready ? (email.toLog ? "Development: links are printed to the server log." : "People get a link and a code by email.") : "Set up email on Admin → Security after setup. Until then, get sign-in links on the server with pnpm gustwork auth link."}</span>
                </div>
                <span className="badge" data-tone={email.ready ? "ok" : "neutral"}>
                  {email.ready ? "Ready" : "Needs email"}
                </span>
              </div>
              <div className="method">
                <div>
                  <strong>Single sign-on (OIDC)</strong>
                  <span className="faint">Google Workspace, Okta, Entra ID or Keycloak. Set it up later in Settings, Security.</span>
                </div>
                <span className="badge" data-tone="neutral">
                  Later
                </span>
              </div>
            </div>
          </div>
          {state?.error && (
            <p className="form-error" role="alert">
              {state.error}
            </p>
          )}
          <div className="row between">
            <button type="button" className="btn btn-ghost btn-md" onClick={() => setStep(1)}>
              Back
            </button>
            <SubmitButton>Finish setup</SubmitButton>
          </div>
        </form>
      )}
    </div>
  );
}
