import { listPasskeys, safeReturnTo } from "@gustwork/auth";
import { users } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { redirect } from "next/navigation";
import { AddPasskey } from "@/components/auth/AddPasskey";
import { currentSession, organization } from "@/lib/auth";
import { db } from "@/lib/db";
import { emailSignInAvailable } from "@/lib/sign-in";
import { accountChoices } from "@/lib/sign-in-options";

export const metadata = { title: "Add a passkey" };

/**
 * After first-run setup and after accepting an invitation (decision 2): one step to add a passkey,
 * so the person can sign in again later without SMTP, SSO or the owner. Skippable; Your account
 * offers it again.
 */
export default async function AddPasskeyPage({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  const next = safeReturnTo((await searchParams).next);
  const [session, org] = await Promise.all([currentSession(), organization()]);
  const [[me], keys] = await Promise.all([db.select({ email: users.email }).from(users).where(eq(users.id, session.userId)), listPasskeys(db, session.userId)]);
  // Nothing to add: passkeys don't work here, a domain requires SSO, or they already have one.
  if (!me || !(await accountChoices(org)).passkey || keys.length > 0) redirect(next);
  const fallback = (await emailSignInAvailable()) ? "a link sent to your email" : "a link the owner makes on the server";

  return (
    <div className="auth-card">
      <div className="stack" style={{ gap: 8 }}>
        <h1>Add a passkey</h1>
        <p className="muted">
          Next time, sign in to {org.name} with your fingerprint, face or device PIN instead of {fallback}. Your device keeps the passkey; Gustwork never sees your fingerprint or PIN.
        </p>
      </div>
      <AddPasskey primary next={next} />
      <a href={next} className="btn btn-ghost btn-md">
        Skip for now
      </a>
      <p className="muted">You can add passkeys later under Your account.</p>
    </div>
  );
}
