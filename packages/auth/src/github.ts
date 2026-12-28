import { users } from "@gustwork/db";
import { and, eq, isNotNull, ne } from "drizzle-orm";
import type { AuthDb } from "./db";

/**
 * "Sign in with GitHub" (docs/sign-in.md): a member links their GitHub account once from Your
 * account, proved through the install's GitHub App; after that GitHub can sign them in. Matched by
 * GitHub's numeric user id, never the login, which can be renamed and then taken by someone else.
 * A GitHub sign-in never creates an account: invitations decide who gets in.
 */

export interface LinkedGitHub {
  id: number;
  login: string;
}

const validId = (id: number) => Number.isSafeInteger(id) && id > 0;

/** The active member in this organization who linked this GitHub account, or null. */
export async function memberByGitHubId(db: AuthDb, organizationId: string, githubUserId: number) {
  if (!validId(githubUserId)) return null;
  const [u] = await db
    .select({ id: users.id, name: users.name, email: users.email, organizationId: users.organizationId })
    .from(users)
    .where(and(eq(users.organizationId, organizationId), eq(users.githubUserId, githubUserId), eq(users.status, "active")));
  return u ?? null;
}

export type LinkResult = { ok: true; previous: number | null } | { ok: false; reason: "taken" };

/**
 * Links a GitHub account to a person, and records its login for CODEOWNERS routing. Another active
 * member who linked the same account keeps it ("taken"); a removed member's link is released, since
 * they can't sign in anyway.
 */
export async function linkGitHubAccount(db: AuthDb, user: { id: string; organizationId: string }, github: LinkedGitHub): Promise<LinkResult> {
  if (!validId(github.id)) return { ok: false, reason: "taken" };
  return db.transaction(async (tx) => {
    const [holder] = await tx
      .select({ id: users.id, status: users.status })
      .from(users)
      .where(and(eq(users.organizationId, user.organizationId), eq(users.githubUserId, github.id), ne(users.id, user.id)))
      .for("update");
    if (holder?.status === "active") return { ok: false as const, reason: "taken" as const };
    if (holder) await tx.update(users).set({ githubUserId: null }).where(eq(users.id, holder.id));
    const [me] = await tx.select({ previous: users.githubUserId }).from(users).where(eq(users.id, user.id)).for("update");
    await tx.update(users).set({ githubUserId: github.id, githubLogin: github.login.slice(0, 39) }).where(eq(users.id, user.id));
    return { ok: true as const, previous: me?.previous ?? null };
  });
}

/** Unlinks the person's GitHub account. Returns the id that was linked, or null. The login stays for CODEOWNERS routing. */
export async function unlinkGitHubAccount(db: AuthDb, userId: string): Promise<number | null> {
  const [row] = await db.select({ id: users.githubUserId }).from(users).where(eq(users.id, userId));
  if (!row?.id) return null;
  await db.update(users).set({ githubUserId: null }).where(eq(users.id, userId));
  return row.id;
}

/** Whether any active member has linked GitHub: the sign-in page offers the button only then. */
export async function organizationHasGitHubLinks(db: AuthDb, organizationId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.organizationId, organizationId), eq(users.status, "active"), isNotNull(users.githubUserId)))
    .limit(1);
  return Boolean(row);
}
