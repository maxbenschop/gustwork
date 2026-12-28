import { inspectSignUpLink } from "@gustwork/auth";
import { isHosted } from "@gustwork/db";
import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { db, requestOrganizationId } from "@/lib/db";
import { hostedDomain, isSignUpHost } from "@/lib/hosted";
import { LinkSignUp } from "./LinkSignUp";

// The token is in this page's URL: never send it to another site in a Referer header.
export const metadata: Metadata = { title: "Create your organization", referrer: "no-referrer" };

/**
 * Where the sign-up email's link lands. Creating the organization takes a click, so mail
 * scanners that open every link don't use it up first.
 */
export default async function SignUpLinkPage({ searchParams }: { searchParams: Promise<{ token?: string }> }) {
  if (!isHosted() || (await requestOrganizationId()) || !isSignUpHost((await headers()).get("host"))) notFound();
  const token = (await searchParams).token ?? "";
  const request = await inspectSignUpLink(db, token);
  return (
    <div className="auth-card">
      {request ? (
        <>
          <h1>Create {request.orgName}</h1>
          <p className="muted">
            {request.email} becomes the owner of {request.orgName} at <strong>{request.slug}.{hostedDomain()}</strong>.
          </p>
          <LinkSignUp token={token} />
        </>
      ) : (
        <>
          <h1>Create your organization</h1>
          <p className="form-error" role="alert">
            This link has expired, or was already used.
          </p>
          <a href="/sign-up" className="btn btn-primary btn-md">
            Start again
          </a>
        </>
      )}
    </div>
  );
}
