import { safeReturnTo, SESSION_COOKIE, SIGN_IN_LINK_MINUTES, validateSession } from "@gustwork/auth";
import { requestOrganization } from "@/lib/auth";
import { identityProviders } from "@gustwork/db";
import { and, asc, eq } from "drizzle-orm";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { emailSignInAvailable, SIGN_IN_ERROR_COOKIE } from "@/lib/sign-in";
import { signInChoices } from "@/lib/sign-in-options";
import { EmailSignIn } from "./EmailSignIn";
import { PasskeySignIn } from "./PasskeySignIn";

export const metadata = { title: "Sign in" };

export default async function SignInPage({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  const org = await requestOrganization();
  if (!org?.setupCompletedAt) redirect("/setup");
  const next = safeReturnTo((await searchParams).next);
  // Already signed in (e.g. a second tab): carry on where you were going.
  if (await validateSession(db, (await cookies()).get(SESSION_COOKIE)?.value)) redirect(next);
  const [sso, error, choices] = await Promise.all([
    db
      .select({ id: identityProviders.id, name: identityProviders.name, kind: identityProviders.kind })
      .from(identityProviders)
      .where(and(eq(identityProviders.organizationId, org.id), eq(identityProviders.enabled, true)))
      .orderBy(asc(identityProviders.createdAt)),
    (await cookies()).get(SIGN_IN_ERROR_COOKIE)?.value,
    signInChoices(org),
  ]);
  const email = await emailSignInAvailable();
  // One primary button: the identity provider when there is one, else a passkey, else email.
  const own = choices.passkey || choices.github;

  return (
    <>
      <div className="auth-card">
        <h1>Sign in to {org.name}</h1>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        {sso.length > 0 && (
          <div className="stack" style={{ gap: 8 }}>
            {sso.map((p, i) => (
              // A plain link: the browser leaves for the identity provider.
              <a key={p.id} href={`/auth/${p.kind}/${p.id}?next=${encodeURIComponent(next)}`} className={i === 0 ? "btn btn-primary btn-md" : "btn btn-md"}>
                Continue with {p.name}
              </a>
            ))}
          </div>
        )}
        {sso.length > 0 && own && <div className="auth-or">or</div>}
        {own && (
          <div className="stack" style={{ gap: 8 }}>
            {choices.passkey && <PasskeySignIn next={next} primary={sso.length === 0} />}
            {choices.github && (
              // A plain link: the browser leaves for GitHub.
              <a href={`/auth/github?next=${encodeURIComponent(next)}`} className={sso.length === 0 && !choices.passkey ? "btn btn-primary btn-md" : "btn btn-md"}>
                Sign in with GitHub
              </a>
            )}
          </div>
        )}
        {(sso.length > 0 || own) && email && <div className="auth-or">or</div>}
        {email && <EmailSignIn next={next} primary={sso.length === 0 && !own} minutes={SIGN_IN_LINK_MINUTES} />}
        {sso.length === 0 && !email && (
          <p className="form-note">
            {own ? `${lostWay(choices)} ` : "This Gustwork has no email or single sign-on set up yet. "}
            Ask the owner for a sign-in link; they can create one on the server with <code>gustwork auth link you@acme.com</code>.
          </p>
        )}
      </div>
      <p className="auth-foot">No passwords: Gustwork signs you in {footWays(sso.length > 0, choices, email)}.</p>
    </>
  );
}

/** The fallback note's opening, naming only the ways the page offers: "Lost your passkey, or can't use GitHub?" */
function lostWay(choices: { passkey: boolean; github: boolean }): string {
  if (choices.passkey && choices.github) return "Lost your passkey, or can't use GitHub?";
  return choices.passkey ? "Lost your passkey?" : "Can't use GitHub?";
}

/** "through your company's identity provider, a passkey or a link sent to your work email" */
function footWays(sso: boolean, choices: { passkey: boolean; github: boolean }, email: boolean): string {
  const ways = [sso && "through your company's identity provider", choices.passkey && "with a passkey", choices.github && "with your GitHub account", email && "with a link sent to your work email"].filter(
    (w): w is string => Boolean(w),
  );
  if (ways.length === 0) return "with a one-time link from the owner";
  return ways.length === 1 ? ways[0]! : `${ways.slice(0, -1).join(", ")} or ${ways.at(-1)}`;
}
