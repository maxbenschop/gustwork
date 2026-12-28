import { SIGNUP_CODE_MINUTES } from "@gustwork/auth";
import { hostedTerms, isHosted } from "@gustwork/db";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { requestOrganizationId } from "@/lib/db";
import { hostedDomain, isSignUpHost, signUpRegions, thisRegion } from "@/lib/hosted";
import { SignUpForm } from "./SignUpForm";

export const metadata = { title: "Sign up" };

/**
 * Hosted sign-up (HALL-49): a new organization at its own address. Only on the bare hosted
 * domain; a self-hosted install is claimed with its setup code instead (/setup).
 */
export default async function SignUpPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if (!isHosted() || (await requestOrganizationId()) || !isSignUpHost((await headers()).get("host"))) notFound();
  // The organization's name and address, carried over from another region's sign-up page (lib/hosted.ts regionSignUpUrl).
  const q = await searchParams;
  const one = (k: string) => (typeof q[k] === "string" ? (q[k] as string).slice(0, 200) : undefined);
  const initial = { orgName: one("orgName"), slug: one("slug") };
  return (
    <>
      <SignUpForm domain={hostedDomain()} minutes={SIGNUP_CODE_MINUTES} regions={signUpRegions().map((r) => r.id)} region={thisRegion()} initial={initial} terms={hostedTerms()} />
      <p className="auth-foot">No passwords: you sign in with a link or code sent to your work email.</p>
    </>
  );
}
