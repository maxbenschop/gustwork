"use server";

import {
  describeDevice,
  passkeyRegistrationOptions,
  registerPasskey,
  removePasskey,
  renamePasskey,
  revokeOtherSessions,
  revokeSession,
  unlinkGitHubAccount,
} from "@gustwork/auth";
import type { PublicKeyCredentialCreationOptionsJSON, RegistrationResponseJSON } from "@gustwork/auth/webauthn-types";
import { users } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { audit } from "@/lib/audit";
import { activeMember, currentSession, organization } from "@/lib/auth";
import { db } from "@/lib/db";
import { type ActionResult, attempt, UserError } from "@/lib/result";
import { accountChoices, passkeyRelyingParty, rememberChallenge, takeChallenge } from "@/lib/sign-in-options";

/** Your own sessions, passkeys and GitHub link only: these act on the signed-in person, never on someone they view Gustwork as. */

export async function signOutSession(sessionId: string) {
  return attempt(async () => {
    const session = await currentSession();
    await revokeSession(db, session.userId, sessionId);
    revalidatePath("/account");
  });
}

/** For a lost device: ends every session but this one, and records it. */
export async function signOutOtherSessions() {
  return attempt(async () => {
    const session = await currentSession();
    const count = await revokeOtherSessions(db, session.userId, session.sessionId);
    const me = await activeMember(session.userId);
    if (me && count) await audit(me, { action: "sign_in.signed_out_elsewhere", data: { count } });
    revalidatePath("/account");
  });
}

// ── Passkeys ───────────────────────────────────────────────────────────────

/** The signed-in person, and the relying party, when they may add a passkey. */
async function passkeyOwner() {
  const [session, org] = await Promise.all([currentSession(), organization()]);
  const me = await activeMember(session.userId);
  if (!me) throw new UserError("Sign in again to add a passkey.");
  const rp = await passkeyRelyingParty(org);
  if (!rp) throw new UserError("Passkeys need Gustwork on https. Ask the owner to set the Gustwork URL to an https address.");
  if (!(await accountChoices(org)).passkey) throw new UserError("This Gustwork requires single sign-on, so passkeys aren't available. Sign in through your identity provider.");
  return { session, org, me, rp };
}

/** Step 1 of "Add a passkey": options for the browser, and a challenge bound to this person and session. */
export async function startPasskeyRegistration(): Promise<ActionResult<PublicKeyCredentialCreationOptionsJSON>> {
  return attempt(async () => {
    const { session, org, me, rp } = await passkeyOwner();
    const options = await passkeyRegistrationOptions(db, rp, me);
    await rememberChallenge(org, `register:${session.sessionId}`, options.challenge);
    return options;
  });
}

/** Step 2: stores the passkey the device made. Its name defaults to the device ("Chrome on macOS"). */
export async function finishPasskeyRegistration(response: RegistrationResponseJSON): Promise<ActionResult<{ name: string }>> {
  return attempt(async () => {
    const { session, me, rp } = await passkeyOwner();
    const challenge = await takeChallenge(`register:${session.sessionId}`);
    const r = await registerPasskey(db, rp, me, { response, expectedChallenge: challenge, name: describeDevice((await headers()).get("user-agent")) });
    if (!r.ok) throw new UserError(r.error);
    await audit(me, { action: "passkey.added", target: { type: "passkey", id: r.id, name: r.name } });
    revalidatePath("/account");
    return { name: r.name };
  });
}

export async function renameMyPasskey(passkeyId: string, fd: FormData) {
  return attempt(async () => {
    const session = await currentSession();
    const name = String(fd.get("name") ?? "").trim();
    if (!name) throw new UserError("Enter a name.", "name");
    const r = await renamePasskey(db, session.userId, passkeyId, name);
    if (!r) throw new UserError("That passkey is gone. Reload the page.");
    const me = await activeMember(session.userId);
    if (me && r.before !== r.after) await audit(me, { action: "passkey.renamed", target: { type: "passkey", id: passkeyId, name: r.after }, changes: [{ field: "Name", before: r.before, after: r.after }] });
    revalidatePath("/account");
  });
}

/** Removes a passkey. Sessions it started stay signed in; "Sign out of other sessions" ends them. */
export async function removeMyPasskey(passkeyId: string) {
  return attempt(async () => {
    const session = await currentSession();
    const name = await removePasskey(db, session.userId, passkeyId);
    if (!name) throw new UserError("That passkey is already removed.");
    const me = await activeMember(session.userId);
    if (me) await audit(me, { action: "passkey.removed", target: { type: "passkey", id: passkeyId, name } });
    revalidatePath("/account");
  });
}

// ── GitHub ─────────────────────────────────────────────────────────────────

export async function unlinkGitHub() {
  return attempt(async () => {
    const session = await currentSession();
    const [row] = await db.select({ login: users.githubLogin }).from(users).where(eq(users.id, session.userId));
    const id = await unlinkGitHubAccount(db, session.userId);
    const me = await activeMember(session.userId);
    if (me && id) await audit(me, { action: "github.account_unlinked", target: { type: "github_account", id: String(id), name: row?.login ? `@${row.login}` : `GitHub user ${id}` } });
    revalidatePath("/account");
  });
}
