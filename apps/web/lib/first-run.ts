import { isSetUp, issueServerSignInLink, issueSetupCode, normalizeBaseUrl, SETUP_CODE_HOURS, setupFromEnvironment, SIGN_IN_LINK_MINUTES } from "@gustwork/auth";
import { auditEvent, SYSTEM_ACTOR } from "@gustwork/core";
import { auditEvents, isHosted, orgDb, resolverDb } from "@gustwork/db";

/**
 * On boot, before setup: print the setup code to the server log, the one place only the
 * installer can read. With GUSTWORK_OWNER_EMAIL set (automated installs), set up directly and
 * print a sign-in link for the owner instead.
 */
export async function announceFirstRun() {
  // Hosted organizations are made by sign-up; there is no install to claim.
  if (isHosted()) return;
  // Before setup there is no organization to scope to: setup itself goes through the resolver's functions.
  const db = resolverDb();
  if (await isSetUp(db)) return;
  const url = normalizeBaseUrl(process.env.GUSTWORK_URL ?? "") ?? `http://localhost:${process.env.PORT ?? 3000}`;
  const ownerEmail = process.env.GUSTWORK_OWNER_EMAIL?.trim();
  if (ownerEmail) {
    const done = await setupFromEnvironment(db, { ownerEmail, ownerName: process.env.GUSTWORK_OWNER_NAME?.trim() || ownerEmail.split("@")[0]!, orgName: process.env.GUSTWORK_ORG_NAME?.trim() || "Gustwork", baseUrl: url });
    if (!done) return;
    const scoped = orgDb(done.organizationId);
    await scoped.insert(auditEvents).values(auditEvent({ action: "setup.completed", target: { type: "organization", id: done.organizationId, name: process.env.GUSTWORK_ORG_NAME?.trim() || "Gustwork" }, data: { via: "environment", owner: ownerEmail } }, { organizationId: done.organizationId, actor: SYSTEM_ACTOR }));
    const link = await issueServerSignInLink(scoped, done.organizationId, ownerEmail);
    if (!link.ok) return;
    console.log(
      `\nGustwork is set up with ${ownerEmail} as owner (from GUSTWORK_OWNER_EMAIL).\n` +
        `Sign in within ${SIGN_IN_LINK_MINUTES} minutes: ${url}/auth/email?token=${link.token}\n` +
        `Later, sign in with email or get a new link with: pnpm gustwork auth link ${ownerEmail}\n`,
    );
    return;
  }
  const code = await issueSetupCode(db);
  console.log(`\nGustwork is not set up. Open ${url}/setup and enter setup code ${code}. It expires in ${SETUP_CODE_HOURS} hours.\n`);
}
