"use server";

import { builtinRole, emailDomain, emailError, isBuiltinRole } from "@gustwork/core";
import { invitations, joinRequests, organizations, roles, seatProblem, teamMembers, teams, users } from "@gustwork/db";
import { and, eq, gt, inArray, isNull } from "drizzle-orm";
import { issueSignInLink, signInEmail, SIGN_IN_LINK_MINUTES, ssoRequiredDomain } from "@gustwork/auth";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { isUuid } from "@/lib/access";
import { audit } from "@/lib/audit";
import { activeMember, signInBrowser, SsoRequiredError } from "@/lib/auth";
import { currentOrganizationId, db } from "@/lib/db";
import { mappedTeamIds } from "@/lib/identity";
import { dropFormerAccess } from "@/lib/deprovision";
import { cameByEmail, emailConfigured, hashToken, invitePath, joinPath } from "@/lib/invites";
import { baseUrl, emailSignInAvailable, mailer, SIGN_IN_ERROR_COOKIE } from "@/lib/sign-in";
import { passkeyPrompt } from "@/lib/sign-in-options";
import { type ActionResult, attempt } from "@/lib/result";

/*
 * Actions that need no permission: the person isn't in the organization yet.
 * The link's token is the credential. Email invitations store only its hash; the shared
 * invite link is checked against the organization's current token and its on/off switch.
 */

const field = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();
const name = (fd: FormData) => {
  const n = field(fd, "name").slice(0, 80);
  if (!n) throw new Error("Enter your name.");
  return n;
};

/**
 * Joining through the shared link, or an invitation's link that somebody passed on, proves nothing about
 * the email address, so it never signs anyone in: Gustwork emails a sign-in link to that address instead.
 * Returns whether one was sent.
 */
async function emailSignInLink(organizationId: string, email: string): Promise<boolean> {
  if (!(await emailSignInAvailable())) return false;
  const [org] = await db.select().from(organizations).where(eq(organizations.id, organizationId));
  if (!org) return false;
  const link = await issueSignInLink(db, organizationId, email, { returnTo: await passkeyPrompt(org) });
  if (!link.ok) return false;
  const url = `${await baseUrl(org)}/auth/email?token=${link.token}`;
  return mailer()
    .send({ to: link.user.email, ...signInEmail({ orgName: org.name, link: url, code: link.code, minutes: SIGN_IN_LINK_MINUTES }) })
    .then(() => true)
    .catch((e) => (console.error(`[gustwork] Couldn't send the sign-in email: ${e instanceof Error ? e.message : e}`), false));
}

/** `mailed` is what only the link in the email says (lib/invites.ts), or empty. */
export async function acceptInvite(token: string, mailed: string, fd: FormData) {
  return attempt(async () => {
    const personName = name(fd);
    const joined = await db.transaction(async (tx) => {
      const [inv] = await tx
        .update(invitations)
        .set({ acceptedAt: new Date() })
        .where(and(eq(invitations.tokenHash, hashToken(token)), isNull(invitations.acceptedAt), isNull(invitations.revokedAt), gt(invitations.expiresAt, new Date())))
        .returning();
      if (!inv) throw new Error("This invitation has expired or was revoked. Ask whoever invited you to send a new one.");
      const [existing] = await tx.select().from(users).where(and(eq(users.organizationId, inv.organizationId), eq(users.email, inv.email)));
      // Hosted: joining takes a seat of the plan (docs/hosted.md section 4).
      const seats = existing?.status === "active" ? null : await seatProblem(tx);
      if (seats) throw new Error(`${seats} Ask whoever invited you.`);
      let id = existing?.id;
      if (existing?.status === "removed") {
        // They get what this invitation grants, not the teams and unit admin flags a removal by hand kept for a Restore.
        await dropFormerAccess(tx, existing.id);
        await tx.update(users).set({ status: "active", role: inv.role, roleManagedBy: null, removedAt: null, removedBy: null }).where(eq(users.id, existing.id));
      } else if (!existing) {
        id = (await tx.insert(users).values({ organizationId: inv.organizationId, name: personName, email: inv.email, role: inv.role }).returning())[0]!.id;
      }
      // Teams deleted since the invitation was sent are skipped, and so are teams that have since
      // started following an identity provider's groups: people join those by signing in (docs/sign-in.md).
      const mapped = inv.teamIds.length ? await mappedTeamIds(tx, inv.organizationId) : new Set<string>();
      const stillThere = inv.teamIds.length
        ? (await tx.select({ id: teams.id }).from(teams).where(and(eq(teams.organizationId, inv.organizationId), inArray(teams.id, inv.teamIds)))).filter((t) => !mapped.has(t.id))
        : [];
      if (stillThere.length) await tx.insert(teamMembers).values(stillThere.map((t) => ({ teamId: t.id, userId: id! }))).onConflictDoNothing();
      await tx.update(invitations).set({ acceptedBy: id }).where(eq(invitations.id, inv.id));
      const who = { id: id!, name: existing?.name ?? personName, organizationId: inv.organizationId };
      const role = isBuiltinRole(inv.role) ? builtinRole(inv.role).label : ((await tx.select({ name: roles.name }).from(roles).where(eq(roles.id, inv.role)))[0]?.name ?? "a custom role");
      await audit(who, { action: "member.joined", target: { type: "person", id: id!, name: who.name }, data: { email: inv.email, role, via: "invitation", invitationId: inv.id } }, tx);
      return { id: id!, isNew: !existing, email: inv.email };
    });
    // An existing account (or a restored one) signs in the usual way, so an invitation can't be used to
    // become someone who already has an account.
    const user = joined.isNew ? await activeMember(joined.id) : null;
    if (!user) return redirect(`${invitePath(token)}?done=1`);
    // Whoever sent the invitation can open its link too. Only the one in the email signs a new account in,
    // or they could work under this person's name (gustwork#446). Without email the link is the only way in.
    if (!cameByEmail(token, mailed) && (await emailConfigured()) && !(await ssoRequiredDomain(db, user.organizationId, joined.email))) {
      redirect(`${invitePath(token)}?done=${(await emailSignInLink(user.organizationId, joined.email)) ? "check_email" : "not_emailed"}`);
    }
    const [org] = await db.select().from(organizations).where(eq(organizations.id, user.organizationId));
    try {
      await signInBrowser(user, org ?? null, "invite");
    } catch (e) {
      // The account exists now; its domain requires single sign-on, so the person signs in with it.
      if (e instanceof SsoRequiredError) {
        (await cookies()).set(SIGN_IN_ERROR_COOKIE, `You've joined. ${e.message}`, { httpOnly: true, sameSite: "lax", path: "/", maxAge: 60 });
        redirect("/sign-in");
      }
      throw e;
    }
    // Decision 2: invited members register a passkey when they accept (they can skip it).
    redirect(org ? await passkeyPrompt(org) : "/");
  });
}

/**
 * The shared invite link. People whose email is in one of the link's domains join as Members;
 * anyone else (and anyone who was removed) becomes a join request for an admin or team lead.
 */
export async function requestToJoin(token: string, fd: FormData) {
  return attempt(async () => {
    const orgId = await currentOrganizationId();
    const [org] = orgId ? await db.select().from(organizations).where(and(eq(organizations.id, orgId), eq(organizations.inviteLinkToken, token))) : [];
    if (!org || !org.inviteLinkEnabled) throw new Error("This invite link is turned off or was reset. Ask an admin for a new one.");
    const personName = name(fd);
    const email = field(fd, "email").toLowerCase();
    const problem = emailError(email);
    if (problem) throw new Error(problem);
    const teamId = field(fd, "teamId");
    const [picked] = teamId && isUuid(teamId) ? await db.select({ id: teams.id }).from(teams).where(and(eq(teams.id, teamId), eq(teams.organizationId, org.id))) : [];
    // A team that follows an identity provider's groups isn't joined through the link (docs/sign-in.md).
    const team = picked && !(await mappedTeamIds(db, org.id)).has(picked.id) ? picked : undefined;
    const [existing] = await db.select().from(users).where(and(eq(users.organizationId, org.id), eq(users.email, email)));
    const joins = org.inviteDomains.includes(emailDomain(email));
    // The answer is the one a new address gets, or anyone with the link could find out who is a member.
    // The address's own inbox is told: a member gets a sign-in link there, as someone who just joined does.
    const signInSent = async () => redirect(`${joinPath(token)}?done=${(await emailSignInLink(org.id, email)) ? "joined_check_email" : "joined"}`);
    if (existing?.status === "active") return joins ? signInSent() : redirect(`${joinPath(token)}?done=requested`);

    if (!existing && joins) {
      const seats = await seatProblem(db);
      if (seats) throw new Error(`${seats} Ask an admin of ${org.name}.`);
      const u = await db.transaction(async (tx) => {
        const [u] = await tx.insert(users).values({ organizationId: org.id, name: personName, email, role: "member" }).onConflictDoNothing().returning();
        if (!u) return null;
        if (team) await tx.insert(teamMembers).values({ teamId: team.id, userId: u.id }).onConflictDoNothing();
        await audit(u, { action: "member.joined", target: { type: "person", id: u.id, name: u.name }, data: { email, role: "Member", via: "link" } }, tx);
        return u;
      });
      // `u` is null when the same address joined at the same moment: it is a member now either way.
      return signInSent();
    }

    const [pending] = await db
      .select({ id: joinRequests.id })
      .from(joinRequests)
      .where(and(eq(joinRequests.organizationId, org.id), eq(joinRequests.email, email), eq(joinRequests.status, "pending")));
    if (!pending) await db.insert(joinRequests).values({ organizationId: org.id, name: personName, email, teamId: team?.id ?? null });
    redirect(`${joinPath(token)}?done=requested`);
  });
}
