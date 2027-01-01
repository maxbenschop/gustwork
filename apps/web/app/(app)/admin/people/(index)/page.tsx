import { isSharedMail } from "@gustwork/auth";
import { checkCanInvite, checkDecideJoinRequest, checkInvite, emailDomain, onlyTeamId, resolveRole } from "@gustwork/core";
import { Download } from "lucide-react";
import Link from "next/link";
import { PageHeader } from "@/components/PageHeader";
import { Badge } from "@/components/StatusPill";
import { Unavailable } from "@/components/Unavailable";
import { currentUser, customRoles, denial, explainDenial, adminNames, organization } from "@/lib/auth";
import { managedTeams } from "@/lib/identity";
import { emailConfigured, joinPath } from "@/lib/invites";
import { activeOwnerCount, invitationList, inviteRoleOptions, memberControls, pendingJoinRequests, people, runsInProgress, teamsWithMembers } from "@/lib/people";
import { signInMethods } from "@/lib/sign-in-methods";
import { unitInviteRules } from "@/lib/units";
import { decideJoinRequest, removeMember, restoreMember, signOutEverywhere } from "../actions";
import { InviteDialog } from "../InviteDialog";
import { InviteRowActions } from "../InviteRowActions";
import { MemberMenu } from "../MemberMenu";
import { PeopleTabs } from "../PeopleTabs";
import { ConfirmDialog } from "@/components/Dialog";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Time } from "@/components/Time";

export const metadata = { title: "People" };

/** "Payments (lead, Okta)": lead and the identity provider that manages the membership, if any. */
const teamLabel = (t: { name: string; lead: boolean; managedBy: string | null }) => {
  const tags = [t.lead ? "lead" : null, t.managedBy].filter(Boolean);
  return tags.length ? `${t.name} (${tags.join(", ")})` : t.name;
};

const FILTERS = [
  { key: "all", label: "All" },
  { key: "active", label: "Active" },
  { key: "invited", label: "Invited" },
  { key: "requests", label: "Join requests" },
  { key: "removed", label: "Removed" },
] as const;
type Filter = (typeof FILTERS)[number]["key"];

const INVITE_BADGE = { pending: ["info", "Invited"], expired: ["warn", "Invitation expired"], revoked: ["neutral", "Revoked"], accepted: ["ok", "Accepted"] } as const;

export default async function MembersPage({ searchParams }: { searchParams: Promise<{ filter?: string }> }) {
  const { filter: raw } = await searchParams;
  const filter: Filter = FILTERS.some((f) => f.key === raw) ? (raw as Filter) : "all";
  const me = await currentUser();
  const [org, everyone, invites, requests, teamRows, roles, custom, owners, readOnly, admins, unitRules] = await Promise.all([
    organization(),
    people(),
    invitationList(),
    pendingJoinRequests(),
    teamsWithMembers(),
    inviteRoleOptions(me),
    customRoles(),
    activeOwnerCount(),
    denial("manage_members"),
    adminNames(),
    unitInviteRules(),
  ]);
  const active = everyone.filter((u) => u.status === "active");
  const removed = everyone.filter((u) => u.status === "removed");
  const openInvites = invites.filter((i) => i.state === "pending" || i.state === "expired");
  const [running, methods, canEmail, mapped] = await Promise.all([runsInProgress(active.map((u) => u.id)), signInMethods(org.id), emailConfigured(), managedTeams(org.id)]);
  const isAdmin = !readOnly;
  // An owner at gmail.com says nothing about the company's domain: suggest none (gustwork#28).
  const ownDomain = emailDomain(me.email);

  const canInvite = checkCanInvite(me);
  // A business unit's admins invite into their units' teams (gustwork#222), leads into the teams they lead.
  const unitTeams = me.adminTeams ?? [];
  const inviteTeams = isAdmin ? teamRows : teamRows.filter((t) => me.leads.includes(t.id) || unitTeams.includes(t.id));
  // While the organization has one team, its workspaces are there: preselected, so nobody joins to an empty Home (gustwork#315).
  const onlyTeam = onlyTeamId(teamRows, mapped);
  const dialog = (primary = false) => (
    <InviteDialog
      primary={primary}
      unavailable={canInvite.allowed ? null : explainDenial(canInvite, admins)}
      roles={roles}
      teams={inviteTeams.map((t) => ({ id: t.id, name: t.name }))}
      defaultTeamIds={isAdmin ? (onlyTeam ? [onlyTeam] : []) : inviteTeams.slice(0, 1).map((t) => t.id)}
      teamsRequired={!isAdmin}
      teamsHint={unitTeams.length ? "You can invite people into the teams of the business units you administer." : "You can invite people into the teams you lead."}
      memberEmails={active.map((u) => u.email)}
      pendingEmails={invites.filter((i) => i.state === "pending").map((i) => i.email)}
      emailConfigured={canEmail}
      link={isAdmin ? { enabled: org.inviteLinkEnabled, domains: org.inviteDomains, shared: org.inviteDomains.filter(isSharedMail), path: org.inviteLinkToken ? joinPath(org.inviteLinkToken) : null } : null}
      suggestedDomain={isSharedMail(ownDomain) ? "" : ownDomain}
    />
  );
  const actions = (
    <>
      {isAdmin ? (
        <a href="/admin/people/export" className="btn btn-md" download>
          <Download size={14} /> Export
        </a>
      ) : (
        <Unavailable reason={readOnly} className="btn btn-md">
          <Download size={14} /> Export
        </Unavailable>
      )}
      {dialog()}
    </>
  );

  const count: Record<Filter, number> = { all: active.length + openInvites.length, active: active.length, invited: openInvites.length, requests: requests.length, removed: removed.length };
  const showPeople = filter === "all" || filter === "active";
  const showInvites = filter === "all" || filter === "invited";
  const showRequests = filter === "requests" || (filter === "all" && requests.length > 0);

  return (
    <div className="page">
      <PageHeader
        title="People"
        description={
          isAdmin
            ? "Everyone in your organization and their role. One role per person."
            : canInvite.allowed
              ? unitTeams.length
                ? "You can invite people into your business unit's teams, and change the role of people whose teams are all in it."
                : "You can invite people into the teams you lead."
              : "Admins can invite and remove people."
        }
        actions={actions}
        tabs={<PeopleTabs current="members" />}
      />

      <nav className="chips" aria-label="Filter people">
        {FILTERS.map((f) => (
          <Link key={f.key} href={f.key === "all" ? "/admin/people" : `/admin/people?filter=${f.key}`} className="chip" aria-current={f.key === filter ? "page" : undefined}>
            {f.label}
            <span className="count">{count[f.key]}</span>
          </Link>
        ))}
      </nav>

      {showPeople && (
        <>
          <div className="table-wrap">
            <table className="table" aria-label="Members">
              <thead>
                <tr>
                  <th>Name</th>
                  <th className="grow">Email</th>
                  <th>Role</th>
                  <th>Teams</th>
                  <th>Sign-in method</th>
                  <th className="when">Last active</th>
                  <th className="menu-col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {active.map((u) => {
                  const { change, remove } = memberControls(me, u, owners, custom);
                  return (
                    <tr key={u.id}>
                      <td>
                        <span className="row">
                          <Link href={`/admin/people/members/${u.id}`} className="cell">
                            {u.name}
                          </Link>
                          {u.id === me.id && <Badge tone="neutral">You</Badge>}
                        </span>
                      </td>
                      <td className="muted">{u.email}</td>
                      <td>{u.roleManagedByName ? `${u.roleName} (${u.roleManagedByName})` : u.roleName}</td>
                      <td className="muted">{u.teams.length ? u.teams.map(teamLabel).join(", ") : <span className="dim">None</span>}</td>
                      <td className="dim">{u.lastActiveAt ? <Time date={u.lastActiveAt} /> : "Never"}</td>
                      <td className="muted">{methods.of(u.id)}</td>
                      <td className="dim when">{u.lastActiveAt ? <Time date={u.lastActiveAt} /> : "Never"}</td>
                      <td className="row-actions menu-col">
                        <MemberMenu
                          userId={u.id}
                          name={u.name}
                          running={running.get(u.id) ?? 0}
                          noChange={change.allowed ? null : change.reason}
                          noRemove={remove.allowed ? null : remove.reason}
                          removeAction={remove.allowed ? removeMember.bind(null, u.id) : null}
                          signOutAction={change.allowed ? signOutEverywhere.bind(null, u.id) : null}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="table-foot">{active.length === 1 ? "1 person" : `${active.length} people`}</p>
        </>
      )}

      {showInvites && (filter === "invited" || openInvites.length > 0) && (
        <section className="section" aria-labelledby="invited-title">
          <div className="section-head">
            <h2 id="invited-title" className="section-title">
              Invited
            </h2>
          </div>
          {openInvites.length === 0 ? (
            <p className="muted">No open invitations. Invites expire after 7 days.</p>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th className="grow">Email</th>
                    <th>Role</th>
                    <th>Teams</th>
                    <th>Invited by</th>
                    <th>Status</th>
                    <th>
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {openInvites.map((i) => {
                    const [tone, label] = INVITE_BADGE[i.state];
                    const manage = checkInvite(me, resolveRole(i.role, custom), i.teamIds, unitRules);
                    return (
                      <tr key={i.id}>
                        <td>{i.email}</td>
                        <td>{i.roleName}</td>
                        <td className="muted">{i.teams.join(", ") || <span className="dim">None</span>}</td>
                        <td className="muted">{i.invitedBy ?? <span className="dim">Unknown</span>}</td>
                        <td>
                          <span className="row" style={{ gap: 6 }}>
                            <Badge tone={tone}>{label}</Badge>
                            {i.state === "pending" && (
                              <span className="dim">
                                expires <Time date={i.expiresAt} mode="date" />
                              </span>
                            )}
                          </span>
                        </td>
                        <td className="row-actions">{manage.allowed ? <InviteRowActions inviteId={i.id} email={i.email} canRevoke={i.state === "pending"} /> : null}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {showRequests && (
        <section className="section" aria-labelledby="requests-title">
          <div className="section-head">
            <h2 id="requests-title" className="section-title">
              Join requests
            </h2>
          </div>
          {requests.length === 0 ? (
            <p className="muted">No one is waiting. People outside your invite link's domains show up here when they ask to join.</p>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th className="grow">Email</th>
                    <th>Team</th>
                    <th>Asked</th>
                    <th>
                      <span className="sr-only">Decision</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {requests.map((r) => {
                    const decide = checkDecideJoinRequest(me, r);
                    return (
                      <tr key={r.id}>
                        <td>{r.name}</td>
                        <td className="muted">{r.email}</td>
                        <td className="muted">{r.teamName ?? <span className="dim">None</span>}</td>
                        <td className="dim">
                          <Time date={r.createdAt} />
                        </td>
                        <td className="num">
                          {decide.allowed ? (
                            <div className="row end" style={{ gap: 4 }}>
                              <ConfirmDialog
                                trigger="Decline"
                                triggerClassName="btn btn-ghost"
                                title={`Decline ${r.name}'s request?`}
                                consequences={
                                  <p>
                                    {r.name} ({r.email}) doesn&rsquo;t join{r.teamName ? ` ${r.teamName}` : " the organization"}. They can ask again with the invite link, or you can invite them yourself.
                                  </p>
                                }
                                confirmLabel="Decline request"
                                pendingLabel="Declining…"
                                successMessage={`Declined ${r.name}'s request`}
                                action={decideJoinRequest.bind(null, r.id, false)}
                              />
                              <ActionForm action={decideJoinRequest.bind(null, r.id, true)} success={`${r.name} joined as a member`}>
                                <SubmitButton className="btn" pendingLabel="Approving…">
                                  Approve as Member
                                </SubmitButton>
                              </ActionForm>
                            </div>
                          ) : (
                            <span className="dim">{decide.reason}</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {filter === "removed" && (
        <>
          {removed.length === 0 ? (
            <div className="empty">
              <strong>No one has been removed</strong>
              <p>People you remove show up here, and can be restored with the role and teams they had.</p>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="table" aria-label="Removed people">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th className="grow">Email</th>
                    <th>Role</th>
                    <th className="when">Removed</th>
                    <th>
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {removed.map((u) => {
                    const { change } = memberControls(me, u, owners, custom);
                    return (
                      <tr key={u.id}>
                        <td>
                          <Link href={`/admin/people/members/${u.id}`} className="cell">
                            {u.name}
                          </Link>
                        </td>
                        <td className="muted">{u.email}</td>
                        <td>{u.roleName}</td>
                        <td className="dim when">
                          <Time date={u.removedAt} />
                        </td>
                        <td className="row-actions">
                          <div className="row end">
                            {change.allowed ? (
                              <ActionForm action={restoreMember.bind(null, u.id)}>
                                <SubmitButton className="btn btn-ghost" pendingLabel="Restoring…">
                                  Restore
                                </SubmitButton>
                              </ActionForm>
                            ) : (
                              <Unavailable reason={change.reason} className="btn btn-ghost">
                                Restore
                              </Unavailable>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
