import { SIGN_IN_LINK_MINUTES } from "@gustwork/auth";
import { resolveRole } from "@gustwork/core";
import { invitations, organizations, teams, users } from "@gustwork/db";
import { and, eq, inArray } from "drizzle-orm";
import { customRoles } from "@/lib/auth";
import { db } from "@/lib/db";
import { hashToken, inviteState } from "@/lib/invites";
import { acceptInvite } from "../../join/actions";
import { ActionForm, SubmitButton } from "@/components/forms";

export const metadata = { title: "Invitation" };

function Notice({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="auth-card" role="status">
      <h1>{title}</h1>
      <p className="muted">{children}</p>
    </div>
  );
}

export default async function InvitePage({ params, searchParams }: { params: Promise<{ token: string }>; searchParams: Promise<{ done?: string; mail?: string }> }) {
  const { token } = await params;
  const { done, mail } = await searchParams;
  const [inv] = await db.select().from(invitations).where(eq(invitations.tokenHash, hashToken(token)));
  if (!inv) return <Notice title="This invitation link doesn't work">It may have been resent, which replaces the link. Ask whoever invited you for a new one.</Notice>;
  const state = inviteState(inv);
  if (done === "check_email" && state === "accepted")
    return (
      <Notice title="Check your email">
        You&apos;ve joined. We sent a sign-in link to {inv.email}. Open it to sign in; it expires in {SIGN_IN_LINK_MINUTES} minutes.
      </Notice>
    );
  if (done === "not_emailed" && state === "accepted")
    return (
      <Notice title="You've joined">
        Gustwork couldn&apos;t email a sign-in link to {inv.email}. Try again from the <a className="link" href="/sign-in">sign-in page</a>, or ask whoever invited you.
      </Notice>
    );
  if (done && state === "accepted")
    return (
      <Notice title="You're in">
        You already had an account here, so sign in the usual way to continue. <a className="link" href="/sign-in">Sign in</a>
      </Notice>
    );
  if (state === "accepted") return <Notice title="This invitation was already accepted">If that wasn't you, tell an admin.</Notice>;
  if (state === "revoked") return <Notice title="This invitation was revoked">Ask whoever invited you to send a new one.</Notice>;
  if (state === "expired") return <Notice title="This invitation has expired">Invitations last 7 days. Ask whoever invited you to resend it.</Notice>;

  const [[org], [inviter], teamRows, custom] = await Promise.all([
    db.select({ name: organizations.name }).from(organizations).where(eq(organizations.id, inv.organizationId)),
    inv.invitedBy ? db.select({ name: users.name }).from(users).where(eq(users.id, inv.invitedBy)) : Promise.resolve([]),
    inv.teamIds.length ? db.select({ name: teams.name }).from(teams).where(and(eq(teams.organizationId, inv.organizationId), inArray(teams.id, inv.teamIds))) : Promise.resolve([]),
    customRoles(),
  ]);
  const [existing] = await db.select({ status: users.status }).from(users).where(and(eq(users.organizationId, inv.organizationId), eq(users.email, inv.email)));

  return (
    <div className="auth-card">
      <div>
        <h1>Join {org?.name ?? "Gustwork"}</h1>
        <p className="muted">{`${inviter?.name ?? "Someone"} invited ${inv.email} as ${resolveRole(inv.role, custom).name}${teamRows.length ? ` in ${teamRows.map((t) => t.name).join(", ")}` : ""}.`}</p>
      </div>
      {existing?.status === "active" ? (
        <p className="muted">{inv.email} is already a member. Accepting adds the teams above.</p>
      ) : null}
      <ActionForm action={acceptInvite.bind(null, token, mail ?? "")} inlineError className="stack">
        <label className="field">
          Your name
          <input name="name" className="input" required maxLength={80} autoComplete="name" placeholder="Ana Ruiz" />
        </label>
        <SubmitButton pendingLabel="Accepting…">Accept invitation</SubmitButton>
      </ActionForm>
    </div>
  );
}
