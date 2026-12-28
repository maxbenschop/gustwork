import "server-only";
import { identities, identityProviders, passkeys, users } from "@gustwork/db";
import { and, eq, isNotNull } from "drizzle-orm";
import { db } from "./db";
import { emailSignInAvailable } from "./sign-in";

/**
 * The "Sign-in method" column on Members: the SSO providers someone has signed in with, else their
 * passkeys and linked GitHub account, else email (or a link from the owner, without SMTP).
 */
export async function signInMethods(organizationId: string) {
  const [rows, keys, linked] = await Promise.all([
    db
      .select({ userId: identities.userId, provider: identityProviders.name })
      .from(identities)
      .innerJoin(identityProviders, eq(identityProviders.id, identities.providerId))
      .where(eq(identityProviders.organizationId, organizationId)),
    db.selectDistinct({ userId: passkeys.userId }).from(passkeys).where(eq(passkeys.organizationId, organizationId)),
    db.select({ userId: users.id }).from(users).where(and(eq(users.organizationId, organizationId), isNotNull(users.githubUserId))),
  ]);
  const sso = new Map<string, string[]>();
  for (const r of rows) sso.set(r.userId, [...(sso.get(r.userId) ?? []), r.provider]);
  const withPasskey = new Set(keys.map((k) => k.userId));
  const withGitHub = new Set(linked.map((l) => l.userId));
  const fallback = (await emailSignInAvailable()) ? "Email link" : "Link from the owner";
  return {
    of: (userId: string) => {
      if (sso.has(userId)) return `SSO: ${sso.get(userId)!.join(", ")}`;
      const own = [withPasskey.has(userId) && "Passkey", withGitHub.has(userId) && "GitHub"].filter(Boolean);
      return own.length ? own.join(", ") : fallback;
    },
  };
}
