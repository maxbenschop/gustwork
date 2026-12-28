import { isSetUp } from "@gustwork/auth";
import { isHosted } from "@gustwork/db";
import { notFound, redirect } from "next/navigation";
import { db } from "@/lib/db";
import { detectedBaseUrl, emailSignInAvailable, mailToLog } from "@/lib/sign-in";
import { SetupWizard } from "./SetupWizard";

export const metadata = { title: "Set up Gustwork" };

export default async function SetupPage() {
  // Hosted organizations are made by sign-up; there is no install to claim.
  if (isHosted()) notFound();
  if (await isSetUp(db)) redirect("/sign-in");
  return <SetupWizard detectedUrl={process.env.GUSTWORK_URL || (await detectedBaseUrl())} email={{ ready: await emailSignInAvailable(), toLog: await mailToLog() }} />;
}
