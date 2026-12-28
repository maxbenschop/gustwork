import { OWNER_ONLY, PERMISSION_GROUPS, check, checkIn, checkTransferOwnership, checkUnitRole, checkUnitRoleChange, permissionLabel, resolveRole, type Actor } from "@gustwork/core";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHeader } from "@/components/PageHeader";
import { Badge } from "@/components/StatusPill";
import { Unavailable } from "@/components/Unavailable";
import { isUuid } from "@/lib/access";
import { currentUser, customRoles, organization } from "@/lib/auth";
import { managedTeams } from "@/lib/identity";
import { activeOwnerCount, memberControls, people, roleOptions, runsInProgress, teamsWithMembers } from "@/lib/people";
import { changeMemberRole, removeFromUnit, removeMember, restoreMember, revokeMemberApiToken, setMemberTeams, signOutEverywhere, transferOwnership } from "../../actions";
import { RemoveButton } from "../../RemoveDialog";
import { RoleRadios } from "../../RoleRadios";
import { TransferOwnership } from "../../TransferOwnership";
import { ConfirmDialog, FormDialog } from "@/components/Dialog";
import { erasePerson } from "../../../data/actions";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Time } from "@/components/Time";
import { apiTokens, users } from "@gustwork/db";
import { and, desc, eq, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { accessLabel, tokenExpired } from "@/lib/token-scopes";
import { unitInviteRules, unitList } from "@/lib/units";

/** The person's name in the browser tab; "Member" for anyone who isn't in the organization. */
export async function generateMetadata({ params }: { params: Promise<{ userId: string }> }): Promise<Metadata> {
  const [{ userId }, me] = await Promise.all([params, currentUser()]);
  const [person] = isUuid(userId) ? await db.select({ name: users.name }).from(users).where(and(eq(users.id, userId), eq(users.organizationId, me.organizationId))) : [];
  return { title: person?.name || "Member" };
}

export default async function MemberPage({ params }: { params: Promise<{ userId: string }> }) {
  const { userId } = await params;
  const me = await currentUser();
  const all = await people();
  const person = all.find((u) => u.id === userId);
  if (!person) notFound();
  // Which devices someone signed in from is for them and for who can sign those out (gustwork#419).
  const isMe = person.id === me.id;
  const seesTokens = isMe || check(me, "manage_members").allowed;
  const [custom, options, owners, org, allTeams, running, mapped, tokenRows, unitRules, units] = await Promise.all([
    customRoles(),
    roleOptions(me),
    activeOwnerCount(),
    organization(),
    teamsWithMembers(),
    runsInProgress([person.id]),
    managedTeams(me.organizationId),
    seesTokens ? db.select().from(apiTokens).where(and(eq(apiTokens.userId, person.id), isNull(apiTokens.revokedAt))).orderBy(desc(apiTokens.createdAt)) : [],
    unitInviteRules(),
    unitList(),
  ]);
  const tokens = tokenRows.filter((t) => !tokenExpired(t, org.legacyTokensUntil));
  const removed = person.status === "removed";
  const actor: Actor = {
    id: person.id,
    name: person.name,
    role: resolveRole(person.role, custom),
    teams: person.teams.map((t) => t.id),
    leads: person.teams.filter((t) => t.lead).map((t) => t.id),
  };
  const { change, remove } = memberControls(me, person, owners, custom);
  // A business unit's admin (gustwork#222): roles the organization lets units give, for someone whose teams are all in their units.
  const byUnit = !check(me, "manage_members").allowed && (me.adminOf ?? []).length > 0;
  const currentRole = resolveRole(person.role, custom);
  const unitChange = byUnit ? checkUnitRoleChange(me, { id: person.id, name: person.name, role: currentRole, teams: person.teams }, currentRole, unitRules) : null;
  const roleChange = unitChange ?? change;
  const roleChoices = byUnit
    ? options.map((o) => {
        const d = checkUnitRole(me, resolveRole(o.key, custom), unitRules);
        return { ...o, denied: d.allowed ? null : d.reason };
      })
    : options;
  // "Remove from Payments": each unit the person is in that the viewer manages members of.
  const unitOfTeam = new Map(allTeams.map((t) => [t.id, t.unitId]));
  const leavable = units
    .map((u) => ({ ...u, teams: person.teams.filter((t) => unitOfTeam.get(t.id) === u.id) }))
    .filter((u) => u.teams.length > 0 && checkIn(me, "manage_members", { unitId: u.id }).allowed);
  const leads = person.teams.filter((t) => t.lead);
  const admins = all.filter((u) => u.status === "active" && u.role === "admin");
  const canTransfer = isMe && check(me, "transfer_ownership").allowed;
  const canExport = check(me, "manage_members");
  const canErase = isMe ? { allowed: false as const, reason: "You can't erase your own data." } : check(me, "manage_organization");
  const removedBy = person.removedBy ? all.find((u) => u.id === person.removedBy)?.name : null;

  return (
    <div className="page page-read">
      <PageHeader
        kicker={<Link href="/admin/people">People</Link>}
        title={
          <>
            {person.name} {isMe && <Badge tone="neutral">You</Badge>}
          </>
        }
        description={person.email}
        actions={
          removed ? (
            change.allowed ? (
              <ActionForm action={restoreMember.bind(null, person.id)}>
                <SubmitButton pendingLabel="Restoring…">Restore</SubmitButton>
              </ActionForm>
            ) : (
              <Unavailable reason={change.reason} className="btn btn-md">
                Restore
              </Unavailable>
            )
          ) : remove.allowed ? (
            <RemoveButton name={person.name} running={running.get(person.id) ?? 0} action={removeMember.bind(null, person.id)} />
          ) : (
            <Unavailable reason={remove.reason} className="btn btn-md">
              Remove from organization
            </Unavailable>
          )
        }
      />
      {removed && (
        <p className="warn-note" role="status" style={{ marginBottom: 16 }}>
          Removed <Time date={person.removedAt} />
          {removedBy ? ` by ${removedBy}` : ""}. {person.name} can't use Gustwork. Restoring brings back the role and teams below.
        </p>
      )}

      <dl className="summary">
        <div>
          <dt>Role</dt>
          <dd>{person.roleManagedByName ? `${person.roleName}, managed by ${person.roleManagedByName}` : person.roleName}</dd>
        </div>
        <div>
          <dt>Teams</dt>
          <dd>{person.teams.length ? person.teams.map((t) => (t.managedBy ? `${t.name} (${t.managedBy})` : t.name)).join(", ") : "None"}</dd>
        </div>
        <div>
          <dt>Leads</dt>
          <dd>{leads.length ? leads.map((t) => t.name).join(", ") : "None"}</dd>
        </div>
      </dl>

      <div className="two-col">
        <section aria-labelledby="access-title">
          <h2 id="access-title" className="section-title">
            Access
          </h2>
          <p className="section-desc">Everything {isMe ? "you" : person.name} can do in Gustwork, and why.</p>
          <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Permission</th>
                <th scope="col">Access</th>
                <th scope="col">Why</th>
              </tr>
            </thead>
            {PERMISSION_GROUPS.map((g) => (
              <tbody key={g.id}>
                <tr>
                  <th scope="rowgroup" colSpan={3} style={{ paddingTop: 16 }}>
                    {g.label}
                  </th>
                </tr>
                {g.permissions.map((p) => {
                  const d = check(actor, p.id);
                  const lead = p.id === "cancel_runs" && d.allowed && !actor.role.permissions.has("cancel_any_run") && leads.length > 0;
                  return (
                    <tr key={p.id}>
                      <th scope="row" style={{ fontWeight: 500, color: "var(--text)", fontSize: 13, padding: "0 8px" }}>
                        {p.label}
                      </th>
                      <td>{d.allowed ? <Badge tone="ok">Allowed</Badge> : <Badge tone="neutral">Not allowed</Badge>}</td>
                      <td className="muted" style={{ whiteSpace: "normal" }}>
                        {lead ? `${d.reason}; lead of ${leads.map((t) => t.name).join(", ")}` : d.reason}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            ))}
            <tbody>
              <tr>
                <th scope="rowgroup" colSpan={3} style={{ paddingTop: 16 }}>
                  Owner only
                </th>
              </tr>
              {OWNER_ONLY.map((p) => {
                const d = check(actor, p);
                return (
                  <tr key={p}>
                    <th scope="row" style={{ fontWeight: 500, color: "var(--text)", fontSize: 13, padding: "0 8px" }}>
                      {permissionLabel(p)}
                    </th>
                    <td>{d.allowed ? <Badge tone="ok">Allowed</Badge> : <Badge tone="neutral">Not allowed</Badge>}</td>
                    <td className="muted" style={{ whiteSpace: "normal" }}>
                      {d.reason}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          </div>
          <p className="table-foot">
            {actor.role.permissions.has("manage_workspaces")
              ? "Sees every workspace, because this role can manage workspaces."
              : person.teams.length
                ? `Sees the workspaces of ${person.teams.map((t) => t.name).join(", ")}.`
                : "Sees no workspaces until added to a team."}
          </p>
        </section>

        <aside className="stack">
          <section className="card" id="role">
            <h2 className="card-title">Change role</h2>
            {person.roleManagedByName ? (
              <p className="muted">
                Managed by {person.roleManagedByName}: this role comes from a group, so it changes when their groups do.{" "}
                <Link href="/admin/people/sign-in" className="link">
                  See the mapping
                </Link>
              </p>
            ) : roleChange.allowed && !removed ? (
              <ActionForm action={changeMemberRole.bind(null, person.id)} success={`${person.name}'s role saved`} keepValues className="stack" style={{ gap: 12 }}>
                <RoleRadios options={roleChoices} defaultValue={person.role} />
                {isMe && <p className="warn-note">You're changing your own role. If the new role can't manage members and roles, you'll lose access to Settings.</p>}
                <div className="row end">
                  <SubmitButton pendingLabel="Saving…">Save role</SubmitButton>
                </div>
              </ActionForm>
            ) : (
              <p className="muted">{roleChange.reason}</p>
            )}
            <p className="faint">A role change applies from the person's next action. Runs they already started keep going.</p>
          </section>

          <section className="card" id="teams">
            <h2 className="card-title">Teams</h2>
            {allTeams.length === 0 ? (
              <p className="muted">
                No teams yet. <Link href="/admin/people/teams" className="link">Create one</Link> to give people workspaces.
              </p>
            ) : change.allowed && !removed ? (
              <ActionForm action={setMemberTeams.bind(null, person.id)} success={`${person.name}'s teams saved`} keepValues className="stack" style={{ gap: 12 }}>
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">Team</th>
                      <th scope="col">Member</th>
                      <th scope="col">Lead</th>
                    </tr>
                  </thead>
                  <tbody>
                    {allTeams.map((t) => {
                      const m = person.teams.find((x) => x.id === t.id);
                      // A mapped team follows its identity provider: no joining or lead changes by hand, and
                      // the provider's own memberships stay. Locked boxes are disabled, so hidden inputs keep them.
                      const by = mapped.get(t.id);
                      const providerOwns = !!by && t.members.some((x) => x.id === person.id && x.managedById === by.providerId);
                      const lockMember = !!by && (!m || providerOwns);
                      return (
                        <tr key={t.id}>
                          <th scope="row" style={{ fontWeight: 500, color: "var(--text)", fontSize: 13, padding: "0 8px" }}>
                            {t.name}
                            {by && <span className="faint"> · managed by {by.name}</span>}
                          </th>
                          <td>
                            <input type="checkbox" name="teams" value={t.id} defaultChecked={!!m} disabled={lockMember} aria-label={`Member of ${t.name}`} />
                            {lockMember && m && <input type="hidden" name="teams" value={t.id} />}
                          </td>
                          <td>
                            <input type="checkbox" name="leads" value={t.id} defaultChecked={!!m?.lead} disabled={!!by} aria-label={`Lead of ${t.name}`} />
                            {by && m?.lead && <input type="hidden" name="leads" value={t.id} />}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                <div className="row end">
                  <SubmitButton className="btn btn-md" pendingLabel="Saving…">
                    Save teams
                  </SubmitButton>
                </div>
              </ActionForm>
            ) : (
              <p className="muted">
                {person.teams.length ? person.teams.map((t) => `${t.name}${t.lead || t.managedBy ? ` (${[t.lead ? "lead" : null, t.managedBy].filter(Boolean).join(", ")})` : ""}`).join(", ") : "Not in any team."}
              </p>
            )}
            {!removed &&
              leavable.map((u) => (
                <div key={u.id}>
                  <ConfirmDialog
                    trigger={`Remove from ${u.name}`}
                    triggerClassName="btn btn-md btn-danger-quiet"
                    title={`Remove ${person.name} from ${u.name}?`}
                    consequences={
                      <p>
                        {person.name} leaves {u.teams.map((t) => t.name).join(", ")} and stops seeing their workspaces. They stay in the organization with their role. An organization admin can
                        remove them from the organization.
                      </p>
                    }
                    confirmLabel={`Remove from ${u.name}`}
                    pendingLabel="Removing…"
                    successMessage={`${person.name} removed from ${u.name}`}
                    action={removeFromUnit.bind(null, u.id, person.id)}
                  />
                </div>
              ))}
            <p className="faint">Teams decide which workspaces someone sees. Leads can cancel their team's runs and invite people into the team.</p>
          </section>

          {!removed && (
            <section className="card" id="sessions">
              <h2 className="card-title">Sessions</h2>
              <p className="muted">
                Signs {isMe ? "you" : person.name} out on every device and signs out {isMe ? "your" : "their"} CLI, for a lost laptop or a suspected break-in. {isMe ? "You" : "They"} can sign in again right away.
              </p>
              <div>
                <ConfirmDialog
                  trigger="Sign out everywhere"
                  triggerClassName="btn btn-md"
                  unavailable={change.allowed ? null : change.reason}
                  title={isMe ? "Sign out everywhere?" : `Sign ${person.name} out everywhere?`}
                  consequences={
                    <p>
                      {isMe ? "You are signed out on every device at once, this one included, and your CLI sign-ins stop working. You" : `${person.name} is signed out on every device at once and their CLI sign-ins stop working. They`} can sign in again
                      right away.
                    </p>
                  }
                  confirmLabel="Sign out everywhere"
                  pendingLabel="Signing out…"
                  successMessage={isMe ? undefined : `${person.name} is signed out everywhere`}
                  action={signOutEverywhere.bind(null, person.id)}
                />
              </div>
            </section>
          )}

          {!removed && seesTokens && (
            // The card sits in the narrow side column, so each sign-in is a row with its details under the name.
            <section className="card" id="cli">
              <h2 className="card-title">CLI sign-ins</h2>
              {tokens.length === 0 ? (
                <p className="muted">No CLI sign-ins.</p>
              ) : (
                <ul className="stack" style={{ gap: 12, listStyle: "none", margin: 0, padding: 0 }}>
                  {tokens.map((t) => (
                    <li key={t.id} className="row between" style={{ alignItems: "flex-start", gap: 12 }}>
                      <div style={{ minWidth: 0 }}>
                        <div className="code" style={{ overflowWrap: "anywhere" }}>{t.name}</div>
                        <div className="faint">
                          {accessLabel(t.scopes)} · {t.lastUsedAt ? <>Last used <Time date={t.lastUsedAt} /></> : "Never used"} ·{" "}
                          {t.expiresAt ?? org.legacyTokensUntil ? <>Expires <Time date={t.expiresAt ?? org.legacyTokensUntil} mode="date" /></> : "No expiry"}
                        </div>
                      </div>
                      <ConfirmDialog
                        trigger={
                          <>
                            Sign out<span className="sr-only"> {t.name}</span>
                          </>
                        }
                        triggerClassName="btn btn-ghost btn-danger-quiet"
                        unavailable={change.allowed ? null : change.reason}
                        title={`Sign out ${t.name}?`}
                        consequences={
                          <p>
                            The CLI signed in as {t.name} stops working at once. {isMe ? "You" : person.name} can run <code>gustwork login</code> there to sign in again.
                          </p>
                        }
                        confirmLabel="Sign out"
                        pendingLabel="Signing out…"
                        successMessage={`${t.name} signed out`}
                        action={revokeMemberApiToken.bind(null, person.id, t.id)}
                      />
                    </li>
                  ))}
                </ul>
              )}
              <p className="faint">Each sign-in comes from gustwork login and acts as {isMe ? "you" : person.name}, within the access chosen when it was approved and {isMe ? "your" : "their"} role.</p>
            </section>
          )}

          <section className="card" id="personal-data">
            <h2 className="card-title">Personal data</h2>
            <p className="muted">For a request to see or delete someone&apos;s data (docs/data.md). Both are recorded in the audit log.</p>
            <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
              {canExport.allowed ? (
                <a className="btn btn-md" href={`/admin/people/members/${person.id}/export`} download>
                  Export personal data
                </a>
              ) : (
                <Unavailable reason={canExport.reason} className="btn btn-md">
                  Export personal data
                </Unavailable>
              )}
              {person.erasedAt ? null : removed ? (
                <FormDialog
                  trigger="Erase personal data"
                  triggerClassName="btn btn-md"
                  unavailable={canErase.allowed ? null : canErase.reason}
                  title={`Erase ${person.name}'s personal data?`}
                  description={`Their name, email, sign-in identities and IP addresses are replaced or deleted everywhere, the audit log included, and they show as "Former member" from now on. What they did stays. This can't be undone; export their data first if they asked for a copy.`}
                  submitLabel="Erase personal data"
                  pendingLabel="Erasing…"
                  successMessage="Personal data erased"
                  danger
                  action={erasePerson.bind(null, person.id)}
                >
                  <label className="choice-row">
                    <input type="checkbox" name="content" defaultChecked />
                    <span>Also replace the messages and comments they wrote</span>
                  </label>
                </FormDialog>
              ) : (
                <Unavailable reason="Remove them from the organization first." className="btn btn-md">
                  Erase personal data
                </Unavailable>
              )}
            </div>
            {person.erasedAt && (
              <p className="faint">
                Erased <Time date={person.erasedAt} />.
              </p>
            )}
          </section>

          {canTransfer && (
            <section className="card">
              <h2 className="card-title">Transfer ownership</h2>
              <p className="muted">Make an Admin the owner. You become an Admin.</p>
              <TransferOwnership
                orgName={org.name}
                candidates={admins.map((a) => ({ id: a.id, name: a.name, denied: (() => { const d = checkTransferOwnership(me, a); return d.allowed ? null : d.reason; })() }))}
                action={transferOwnership}
              />
            </section>
          )}
        </aside>
      </div>
    </div>
  );
}
