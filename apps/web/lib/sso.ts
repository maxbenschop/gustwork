import "server-only";
import { matchIdentity, removeAllPasskeys, revokeAllSessions, unlinkGitHubAccount, type OidcClaims } from "@gustwork/auth";
import { users } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { audit, auditAs } from "./audit";
import { activeMember, adminNames, signInBrowser } from "./auth";
import { db } from "./db";
import { revokeSandboxAccess } from "./deprovision";
import { syncSignIn, type Provider } from "./identity";
import { revokeCliAccess } from "./tokens";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Someone's first single sign-on proves the account is theirs. Until then it belonged to whoever
 * opened its invitation, which can be the person who sent it: everything that can sign in or act
 * as them from before ends now, not only the browser sessions (gustwork#364). Someone who has used
 * single sign-on before only loses their sessions when they arrive from another provider.
 */
async function endEarlierAccess(tx: Tx, provider: Provider, userId: string) {
  const [user] = await tx.select().from(users).where(eq(users.id, userId)).for("update");
  if (!user) return;
  const sessions = await revokeAllSessions(tx, user.id);
  if (user.lastSignInAt) return;
  const ended = {
    sessions,
    passkeys: await removeAllPasskeys(tx, user.id),
    githubAccounts: (await unlinkGitHubAccount(tx, user.id)) ? 1 : 0,
    cliLogins: await revokeCliAccess(tx, user.id),
    sandboxAccess: await revokeSandboxAccess(tx, user.id),
  };
  if (!Object.values(ended).some(Boolean)) return;
  await audit(user, { action: "sign_in.earlier_access_ended", target: { type: "person", id: user.id, name: user.name }, data: { provider: provider.name, ...ended } }, tx, "sso");
}

/**
 * The end of every single sign-on, OIDC or SAML, once the provider's answer has been verified:
 * match the identity to an active member, apply group mappings, start the session. Returns the
 * sentence to show on the sign-in page when it doesn't go ahead.
 */
export async function completeSsoSignIn(provider: Provider, org: { id: string; name: string; baseUrl: string | null }, claims: OidcClaims): Promise<{ ok: true } | { ok: false; error: string }> {
  // In one transaction: linked but not cleaned up would never be cleaned up, since the next sign-in isn't the first.
  const match = await db.transaction(async (tx) => {
    const m = await matchIdentity(tx, provider.id, claims);
    if (m.ok && m.linked) await endEarlierAccess(tx, provider, m.userId);
    return m;
  });
  const user = match.ok ? await activeMember(match.userId) : null;
  if (!match.ok || !user) {
    const who = (claims.email ?? `${provider.name} user ${claims.subject}`).slice(0, 200);
    await auditAs(org.id, { id: null, name: who, kind: "person" }, { action: "sign_in.failed", target: { type: "person", name: who }, data: { method: provider.kind, provider: provider.name, reason: match.ok ? "not_member" : match.error } }, "sso").catch(() => {});
    if (match.ok) return { ok: false, error: `You aren't in ${org.name}. Ask an admin to add you.` };
    if (match.error === "email_unverified") return { ok: false, error: `${provider.name} didn't confirm your email address is verified, so Gustwork can't match it to an account. Ask your IT admin to check the Gustwork app's claims in ${provider.name}.` };
    const admins = await adminNames().catch(() => []);
    return { ok: false, error: `You aren't in ${org.name} yet${claims.email ? ` as ${claims.email}` : ""}. ${admins.length ? `Ask ${admins.join(" or ")} to add you.` : "Ask an admin to add you."}` };
  }
  // Group mappings (docs/sign-in.md): teams and roles follow the provider's groups at every sign-in.
  // Unreadable groups remove mapped access rather than keep it; a failure here stops the sign-in.
  try {
    await syncSignIn(provider, user, claims.raw ?? {});
  } catch (e) {
    console.error("[gustwork] group sync failed at sign-in", e);
    return { ok: false, error: `Signed in with ${provider.name}, but Gustwork couldn't update your teams from its groups. Try again, or ask an admin.` };
  }
  await signInBrowser(user, org, provider.kind === "saml" ? "saml" : "oidc", provider.name);
  return { ok: true };
}
