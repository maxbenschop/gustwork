"use client";

import { useActionState, useEffect, useRef, useState } from "react";
import { suggestSlug } from "@gustwork/auth/slug";
import { SubmitButton } from "@/components/auth/SubmitButton";
import { startSignUp, verifySignUpCode } from "./actions";

const REGION_NAMES: Record<string, string> = { eu: "European Union", us: "United States" };

/** Name the organization and its address, then the 6-digit code from the email. */
export function SignUpForm({
  domain,
  minutes,
  regions = [],
  region = "",
  initial = {},
  terms = null,
}: {
  domain: string;
  minutes: number;
  /** Every region's id; with more than one the form asks where the data should live. */
  regions?: string[];
  /** This deployment's region. */
  region?: string;
  /** Answers carried over from another region's sign-up page. */
  initial?: Partial<Record<"ownerName" | "email" | "orgName" | "slug", string>>;
  /** The published terms and privacy policy (GUSTWORK_TERMS_URL, GUSTWORK_PRIVACY_URL); null asks nothing. */
  terms?: { termsUrl: string; privacyUrl: string } | null;
}) {
  const [started, start] = useActionState(startSignUp, null);
  const [checked, check] = useActionState(verifySignUpCode, null);
  const [orgName, setOrgName] = useState(started?.values?.orgName ?? initial.orgName ?? "");
  const [slug, setSlug] = useState(started?.values?.slug ?? initial.slug ?? "");
  const [slugEdited, setSlugEdited] = useState(Boolean(initial.slug));
  const codeRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (started?.sent) codeRef.current?.focus();
  }, [started]);

  if (started?.sent) {
    return (
      <div className="auth-card">
        <h1>Check your email</h1>
        <p className="form-note" role="status">
          We sent a 6-digit code and a link to <strong>{started.sent}</strong>. Both expire in {minutes} minutes.
        </p>
        <form action={check} className="stack">
          <input type="hidden" name="email" value={started.sent} />
          <label className="field">
            Code
            <input ref={codeRef} name="code" className="input code-input" autoComplete="one-time-code" inputMode="numeric" pattern="[0-9 ]{6,7}" maxLength={7} placeholder="000000" required aria-invalid={Boolean(checked?.error)} />
          </label>
          {checked?.error && (
            <p className="form-error" role="alert">
              {checked.error}
            </p>
          )}
          <SubmitButton>Create {started.values?.orgName || "organization"}</SubmitButton>
        </form>
        <a href="/sign-up" className="btn btn-ghost btn-md">
          Start again
        </a>
      </div>
    );
  }

  const v = started?.values ?? initial;
  const invalid = (field: string) => started?.field === field;
  return (
    <div className="auth-card">
      <h1>Create your organization</h1>
      <form action={start} className="stack">
        <label className="field">
          Your name
          <input className="input" name="ownerName" defaultValue={v.ownerName} autoComplete="name" required autoFocus aria-invalid={invalid("ownerName")} />
        </label>
        <label className="field">
          Work email
          <input className="input" name="email" type="email" defaultValue={v.email} autoComplete="email" placeholder="ana@acme.com" required aria-invalid={invalid("email")} />
          <span className="hint">You become the owner, and sign in with this address.</span>
        </label>
        <label className="field">
          Organization name
          <input
            className="input"
            name="orgName"
            value={orgName}
            onChange={(e) => {
              setOrgName(e.target.value);
              if (!slugEdited) setSlug(suggestSlug(e.target.value));
            }}
            placeholder="Acme"
            maxLength={100}
            required
            aria-invalid={invalid("orgName")}
          />
        </label>
        <label className="field">
          Address
          <input
            className="input code"
            name="slug"
            value={slug}
            onChange={(e) => {
              setSlugEdited(true);
              setSlug(e.target.value.toLowerCase());
            }}
            placeholder="acme"
            minLength={3}
            maxLength={40}
            pattern="[a-z0-9-]{3,40}"
            autoCapitalize="none"
            spellCheck={false}
            required
            aria-invalid={invalid("slug")}
            aria-describedby="slug-hint"
          />
          <span className="hint" id="slug-hint">
            Your team opens Gustwork at <strong>{slug || "acme"}.{domain}</strong>. Lowercase letters, digits and hyphens. It can&apos;t be changed later.
          </span>
        </label>
        {regions.length > 1 && (
          <label className="field">
            Where your data lives
            <select className="select" name="region" defaultValue={region} aria-invalid={invalid("region")}>
              {regions.map((r) => (
                <option key={r} value={r}>
                  {REGION_NAMES[r] ?? r.toUpperCase()}
                </option>
              ))}
            </select>
            <span className="hint">Plans, code indexes and runs stay in this region. It can&apos;t be changed later.</span>
          </label>
        )}
        {terms && (
          <label className="field-check">
            <input type="checkbox" name="terms" required aria-invalid={invalid("terms")} />
            <span>
              I agree to the{" "}
              <a href={terms.termsUrl} target="_blank" rel="noopener noreferrer">
                terms of service
              </a>{" "}
              and the{" "}
              <a href={terms.privacyUrl} target="_blank" rel="noopener noreferrer">
                privacy policy
              </a>{" "}
              on behalf of the organization.
            </span>
          </label>
        )}
        {started?.error && (
          <p className="form-error" role="alert">
            {started.error}
          </p>
        )}
        <SubmitButton>Email me a code</SubmitButton>
      </form>
    </div>
  );
}
