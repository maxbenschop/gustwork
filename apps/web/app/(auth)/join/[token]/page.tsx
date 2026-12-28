import { onlyTeamId } from "@gustwork/core";
import { organizations, teams } from "@gustwork/db";
import { and, asc, eq } from "drizzle-orm";
import { currentOrganizationId, db } from "@/lib/db";
import { mappedTeamIds } from "@/lib/identity";
import { requestToJoin } from "../actions";
import { ActionForm, SubmitButton } from "@/components/forms";

export const metadata = { title: "Join" };

const DONE: Record<string, [string, string]> = {
  joined_check_email: ["You're in", "We sent a sign-in link to your work email. Open it to sign in; it expires in 15 minutes."],
  joined: ["You're in", "Email isn't set up on this Gustwork, so ask an admin for a sign-in link to finish signing in."],
  requested: ["Request sent", "An admin or the team's lead will look at it. You'll hear from them."],
  already: ["You're already a member", "That email address already belongs to someone in this organization."],
};

export default async function JoinPage({ params, searchParams }: { params: Promise<{ token: string }>; searchParams: Promise<{ done?: string }> }) {
  const { token } = await params;
  const { done } = await searchParams;
  const orgId = await currentOrganizationId();
  const [org] = orgId ? await db.select().from(organizations).where(and(eq(organizations.id, orgId), eq(organizations.inviteLinkToken, token))) : [];
  const finished = done ? DONE[done] : undefined;
  if (finished) {
    return (
      <div className="auth-card" role="status">
        <h1>{finished[0]}</h1>
        <p className="muted">{finished[1]}</p>
        {done !== "requested" && (
          <a className="btn btn-md" href="/sign-in">
            Go to sign-in
          </a>
        )}
      </div>
    );
  }
  if (!org || !org.inviteLinkEnabled) {
    return (
      <div className="auth-card" role="status">
        <h1>This invite link doesn&apos;t work</h1>
        <p className="muted">It was turned off or reset. Ask an admin for a new one.</p>
      </div>
    );
  }
  // Teams that follow an identity provider's groups are joined by signing in, not through the link.
  const [allTeams, mapped] = await Promise.all([db.select({ id: teams.id, name: teams.name }).from(teams).where(eq(teams.organizationId, org.id)).orderBy(asc(teams.name)), mappedTeamIds(db, org.id)]);
  const teamRows = allTeams.filter((t) => !mapped.has(t.id));
  const domains = org.inviteDomains.map((d) => `@${d}`).join(" or ");
  return (
    <div className="auth-card">
      <div>
        <h1>Join {org.name}</h1>
        <p className="muted">{`People with an ${domains} email join as members and get a sign-in link by email. Anyone else can ask to join.`}</p>
      </div>
      <ActionForm action={requestToJoin.bind(null, token)} inlineError className="stack">
        <label className="field">
          Your name
          <input name="name" className="input" required maxLength={80} autoComplete="name" />
        </label>
        <label className="field">
          Work email
          <input name="email" type="email" className="input" required autoComplete="email" />
        </label>
        {teamRows.length > 0 && (
          <label className="field">
            Team (optional)
            <select name="teamId" className="select" defaultValue={onlyTeamId(allTeams, mapped) ?? ""}>
              <option value="">No team yet</option>
              {teamRows.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <SubmitButton pendingLabel="Joining…">Join {org.name}</SubmitButton>
      </ActionForm>
    </div>
  );
}
