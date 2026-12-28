import { inspectSignInLink } from "@gustwork/auth";
import { requestOrganization } from "@/lib/auth";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { LinkSignIn } from "./LinkSignIn";

// The token is in this page's URL: never send it to another site in a Referer header.
export const metadata: Metadata = { title: "Sign in", referrer: "no-referrer" };

/**
 * Where a sign-in link lands. Signing in takes a click on "Sign in", so mail scanners that open
 * every link don't use it up first.
 */
export default async function EmailLinkPage({ searchParams }: { searchParams: Promise<{ token?: string }> }) {
  const org = await requestOrganization();
  if (!org?.setupCompletedAt) redirect("/setup");
  const token = (await searchParams).token ?? "";
  const status = await inspectSignInLink(db, token);
  return (
    <div className="auth-card">
      <h1>Sign in to {org.name}</h1>
      {status === "valid" ? (
        <>
          <p className="muted">Continue to sign in on this device.</p>
          <LinkSignIn token={token} />
        </>
      ) : (
        <>
          <p className="form-error" role="alert">
            This link has expired, or was already used.
          </p>
          <a href="/sign-in" className="btn btn-primary btn-md">
            Email me a new link
          </a>
        </>
      )}
    </div>
  );
}
