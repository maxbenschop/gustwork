import { canRemoveByHand, costCentreFor, MAX_REVIEW_CAP, parseTeamDefaults, teamAllows, usable } from "@gustwork/core";
import { environments, mcpServers, providers, teams } from "@gustwork/db";
import { and, asc, eq } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHeader } from "@/components/PageHeader";
import { Badge } from "@/components/StatusPill";
import { Unavailable } from "@/components/Unavailable";
import { isUuid } from "@/lib/access";
import { currentUser, denialIn, organization } from "@/lib/auth";
import { enabledProviders, teamAccess } from "@/lib/policy";
import { reviewersFor } from "@/lib/reviewers";
import { ownership, unitList } from "@/lib/units";
import { setTeamCostCentre } from "../../units/actions";
import { db } from "@/lib/db";
import { managedTeams } from "@/lib/identity";
import { people, teamsWithMembers } from "@/lib/people";
import { addTeamMember, deleteTeam, removeTeamMember, renameTeam, setTeamLead, setTeamReviewCap, setTeamRunLimit } from "../../actions";
import { DeleteTeam } from "../DeleteTeam";
import { TeamAccess } from "./TeamAccess";
import { TeamDefaults } from "./TeamDefaults";
import { ConfirmDialog, FormDialog } from "@/components/Dialog";
import { ActionForm, SubmitButton } from "@/components/forms";

/** Team > Access: everything it may choose from, and why the current person can't change it, if they can't. */
async function accessData(teamId: string) {
  const [org, [row], providerRows, envRows, toolRows, access] = await Promise.all([
    organization(),
    db.select({ access: teams.access, unitId: teams.unitId }).from(teams).where(eq(teams.id, teamId)),
    db.select().from(providers).orderBy(asc(providers.createdAt)),
    db.select().from(environments).orderBy(asc(environments.name)),
    db.select().from(mcpServers).orderBy(asc(mcpServers.name)),
    teamAccess(),
  ]);
  const owner = { unitId: row?.unitId ?? null };
  const denials = await Promise.all([denialIn("manage_models", owner), denialIn("manage_environments", owner), denialIn("manage_tools", owner)]);
  // Only what the team could use at all: its business unit's own things, and what the organization shares with the unit.
  const me = access.find((t) => t.id === teamId);
  const offered = <T extends { id: string; unitId: string | null }>(kind: "models" | "environments" | "tools", list: T[]) =>
    list.filter((r) => !me || teamAllows({ ...me, access: {} }, kind, r));
  return {
    orgName: org.name,
    access: row?.access ?? {},
    readOnly: denials.find(Boolean) ?? null,
    resources: {
      models: offered("models", providerRows).map((p) => ({ id: p.id, name: p.name, detail: p.models.join(", "), off: !p.enabled })),
      environments: offered("environments", envRows).map((e) => ({ id: e.id, name: e.name, detail: e.image })),
      tools: offered("tools", toolRows).map((t) => ({ id: t.id, name: t.name, detail: t.url, off: !t.enabled })),
    },
  };
}

/** Team > Defaults (gustwork#220): the choices offered are only what the team's Access allows. */
async function defaultsData(teamId: string) {
  const [[row], providerRows, envRows, access] = await Promise.all([
    db.select({ defaults: teams.defaults, unitId: teams.unitId }).from(teams).where(eq(teams.id, teamId)),
    enabledProviders(),
    db.select({ id: environments.id, name: environments.name, unitId: environments.unitId, isDefault: environments.isDefault }).from(environments).orderBy(asc(environments.name)),
    teamAccess(),
  ]);
  const owner = { unitId: row?.unitId ?? null };
  const [model, environment, execution, reviewers, choices] = await Promise.all([
    denialIn("manage_models", owner),
    denialIn("manage_environments", owner),
    // The hand-off blueprint is a workflow: "Manage blueprints", which only a role gives.
    denialIn("manage_blueprints", {}),
    denialIn("manage_reviewers", owner),
    reviewersFor(owner.unitId),
  ]);
  // With no teams at all `usable` allows everything; this team exists, so its own list decides.
  const mine = access.some((t) => t.id === teamId) ? access : [...access, { id: teamId, name: "", access: {}, unitId: owner.unitId }];
  return {
    defaults: parseTeamDefaults(row?.defaults),
    models: usable(providerRows, mine, [teamId], "models").flatMap((p) => p.models.map((m) => ({ value: `${p.id}::${m}`, label: `${m} (${p.name})` }))),
    environments: usable(envRows, mine, [teamId], "environments").map((e) => ({ value: e.id, label: e.name })),
    orgEnvironment: envRows.find((e) => e.isDefault)?.name ?? null,
    reviewers: choices.map((r) => r.name),
    denied: { model, environment, execution, reviewers },
  };
}

/** The team's name in the browser tab; "Team" for people who may not see it, as the page's 404. */
export async function generateMetadata({ params }: { params: Promise<{ teamId: string }> }): Promise<Metadata> {
  const [{ teamId }, me, own] = await Promise.all([params, currentUser(), ownership("manage_members")]);
  const [team] = isUuid(teamId) ? await db.select({ id: teams.id, name: teams.name, unitId: teams.unitId }).from(teams).where(and(eq(teams.id, teamId), eq(teams.organizationId, me.organizationId))) : [];
  return { title: team && (own.sees(team.unitId) || me.teams.includes(team.id)) ? team.name : "Team" };
}

export default async function TeamPage({ params, searchParams }: { params: Promise<{ teamId: string }>; searchParams: Promise<{ tab?: string }> }) {
  const { teamId } = await params;
  const { tab = "members" } = await searchParams;
  const org = await organization();
  const [all, everyone, managed, own, units, me] = await Promise.all([teamsWithMembers(), people(), managedTeams(org.id), ownership("manage_members"), unitList(), currentUser()]);
  const found = all.find((t) => t.id === teamId);
  // Another business unit's team doesn't exist for people outside it.
  if (!found || !(own.sees(found.unitId) || me.teams.includes(found.id))) notFound();
  const team = found;
  const manageDenied = own.denied(team.unitId);
  const unit = units.find((u) => u.id === team.unitId) ?? null;
  const costCentre = costCentreFor(team, unit);
  const costDenied = await denialIn("manage_budgets", { unitId: team.unitId });
  // A mapped team follows the identity provider: nobody is added or made lead by hand. Members
  // the provider doesn't manage (added before the mapping) can still be removed.
  const mapping = managed.get(team.id);
  const managedBy = mapping?.name;
  const readOnly = manageDenied ?? (managedBy ? `Managed by ${managedBy}: membership follows its groups.` : null);
  const removable = (m: { managedById: string | null }) => !manageDenied && (!mapping || canRemoveByHand({ managedBy: m.managedById }, [mapping.providerId]));
  const anyRemovable = team.members.some(removable);
  const outside = everyone.filter((u) => u.status === "active" && !team.members.some((m) => m.id === u.id));
  // Workspaces of a deleted team go only to teams the person manages too.
  const otherTeams = all.filter((t) => t.id !== team.id && own.denied(t.unitId) === null).map((t) => ({ id: t.id, name: t.name }));

  const view = tab === "workspaces" || tab === "access" || tab === "defaults" ? tab : "members";

  return (
    <div className="page page-read">
      <PageHeader
        kicker={<Link href="/admin/people/teams">Teams</Link>}
        title={team.name}
        description={
          <>
            {unit ? (
              <>
                Part of{" "}
                <Link href={`/admin/people/units/${unit.id}`} className="link">
                  {unit.name}
                </Link>
                .{" "}
              </>
            ) : null}
            Cost centre: {costCentre ? <span className="code">{costCentre}</span> : "none"}
            {costCentre && !team.costCentre ? ` (from ${unit?.name})` : ""}.
          </>
        }
        actions={
          <>
            <FormDialog
              trigger="Cost centre"
              triggerClassName="btn btn-md"
              unavailable={costDenied}
              title={`Cost centre of ${team.name}`}
              description={`Usage and the chargeback export charge the spend of ${team.name}'s workspaces to it.${unit?.costCentre ? ` Leave it empty to use ${unit.name}'s: ${unit.costCentre}.` : ""}`}
              submitLabel="Save cost centre"
              pendingLabel="Saving…"
              successMessage="Cost centre saved"
              action={setTeamCostCentre.bind(null, team.id)}
            >
              <label className="field">
                Cost centre
                <input name="costCentre" className="input" defaultValue={team.costCentre ?? ""} placeholder={unit?.costCentre ?? "CC-4100"} autoComplete="off" maxLength={80} />
              </label>
            </FormDialog>
            <FormDialog
              trigger="Rename"
              triggerClassName="btn btn-md"
              unavailable={manageDenied}
              title={`Rename ${team.name}`}
              description="Workspaces, members and access stay as they are. The audit log keeps the old name on past events."
              submitLabel="Rename team"
              pendingLabel="Renaming…"
              successMessage="Team renamed"
              action={renameTeam.bind(null, team.id)}
            >
              <label className="field">
                Name
                <input name="name" className="input" defaultValue={team.name} required autoComplete="off" />
              </label>
            </FormDialog>
            <FormDialog
              trigger={team.concurrentRuns === null ? "Runs at once: no limit" : `Runs at once: ${team.concurrentRuns}`}
              triggerClassName="btn btn-md"
              unavailable={costDenied}
              title={`Runs at once for ${team.name}`}
              description="At most this many of the team's agent runs execute at the same time. The rest wait in the queue while other teams' runs start, so one team's burst can't hold everyone else up. Runs already going are not stopped."
              submitLabel="Save limit"
              pendingLabel="Saving…"
              successMessage="Run limit saved"
              action={setTeamRunLimit.bind(null, team.id)}
            >
              <label className="field">
                Runs at once
                <input name="concurrentRuns" className="input" type="number" min={1} max={10000} step={1} inputMode="numeric" defaultValue={team.concurrentRuns ?? ""} placeholder="No limit" autoComplete="off" />
              </label>
            </FormDialog>
            <FormDialog
              trigger={team.reviewCap === null ? "Review cap: off" : `Review cap: ${team.reviewCap}`}
              triggerClassName="btn btn-md"
              unavailable={costDenied}
              title={`Review cap for ${team.name}`}
              description="At most this many agent pull requests wait for review across the team's workspaces; a stack counts once. Over it, new hand-offs wait and start by themselves when one is merged, closed or approved. Work already running is not stopped. Each workspace can also set its own cap."
              submitLabel="Save cap"
              pendingLabel="Saving…"
              successMessage="Review cap saved"
              action={setTeamReviewCap.bind(null, team.id)}
            >
              <label className="field">
                Open agent pull requests awaiting review
                <input name="reviewCap" className="input" type="number" min={1} max={MAX_REVIEW_CAP} step={1} inputMode="numeric" defaultValue={team.reviewCap ?? ""} placeholder="No cap" autoComplete="off" />
              </label>
            </FormDialog>
            {manageDenied ? (
              <Unavailable reason={manageDenied} className="btn btn-md">
                Delete team
              </Unavailable>
            ) : (
              <DeleteTeam teamName={team.name} workspaces={team.workspaces} otherTeams={otherTeams} action={deleteTeam.bind(null, team.id)} />
            )}
          </>
        }
      />
      <nav className="tabs" aria-label={`${team.name} sections`}>
        <Link href="?tab=members" className="tab" aria-current={view === "members" ? "page" : undefined}>
          Members <span className="faint">{team.members.length}</span>
        </Link>
        <Link href="?tab=workspaces" className="tab" aria-current={view === "workspaces" ? "page" : undefined}>
          Workspaces <span className="faint">{team.workspaces.length}</span>
        </Link>
        <Link href="?tab=access" className="tab" aria-current={view === "access" ? "page" : undefined}>
          Access
        </Link>
        <Link href="?tab=defaults" className="tab" aria-current={view === "defaults" ? "page" : undefined}>
          Defaults
        </Link>
      </nav>
      {view === "access" ? (
        <TeamAccess teamId={team.id} teamName={team.name} {...await accessData(team.id)} />
      ) : view === "defaults" ? (
        <TeamDefaults teamId={team.id} teamName={team.name} {...await defaultsData(team.id)} />
      ) : view === "workspaces" ? (
        team.workspaces.length === 0 ? (
          <div className="empty">
            <strong>No workspaces yet</strong>
            <p>Choose this team when you create a workspace, or move one here from the workspace&rsquo;s page.</p>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Workspace</th>
                  <th>Repository</th>
                </tr>
              </thead>
              <tbody>
                {team.workspaces.map((w) => (
                  <tr key={w.id}>
                    <td>
                      <Link href={`/w/${w.id}`} className="cell">
                        {w.name}
                      </Link>
                    </td>
                    <td className="code">{w.repo}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      ) : (
        <>
          {managedBy && (
            <p className="banner" data-tone="info" role="note" style={{ marginBottom: 16 }}>
              Managed by {managedBy}. People join and leave this team with their {managedBy} groups when they sign in. People added by hand before the mapping stay until they
              sign in with {managedBy}; you can remove them here.{" "}
              <Link href="/admin/people/sign-in" className="link">
                See the mapping
              </Link>
            </p>
          )}
          {team.members.length === 0 ? (
            <div className="empty">
              <strong>No one in this team yet</strong>
              <p>{managedBy ? `People join when they sign in with ${managedBy} in a mapped group.` : readOnly ? "People who manage members can add them." : outside.length > 0 ? "Add the first person below." : "Invite people to the organization first, then add them here."}</p>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Email</th>
                    <th>Lead</th>
                    <th hidden={!!readOnly && !anyRemovable}>
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {team.members.map((m) => (
                    <tr key={m.id}>
                      <td>
                        <Link href={`/admin/people/members/${m.id}`} className="cell">
                          {m.name}
                        </Link>
                      </td>
                      <td className="muted">{m.email}</td>
                      <td>
                        <span className="row">
                          {m.lead ? <Badge tone="info">Lead</Badge> : <span className="dim">No</span>}
                          {m.managedBy && <Badge tone="neutral">Managed by {m.managedBy}</Badge>}
                        </span>
                      </td>
                      <td className="row-actions" hidden={!!readOnly && !anyRemovable}>
                        <div className="row end">
                          {!readOnly && (
                            <ActionForm action={setTeamLead.bind(null, team.id, m.id, !m.lead)}>
                              <SubmitButton className="btn btn-ghost">{m.lead ? "Remove as lead" : "Make lead"}</SubmitButton>
                            </ActionForm>
                          )}
                          {removable(m) && (
                          <ConfirmDialog
                            trigger="Remove from team"
                            triggerClassName="btn btn-ghost btn-danger-quiet"
                            title={`Remove ${m.name} from ${team.name}?`}
                            consequences={
                              <p>
                                {m.name} stays in the organization but no longer sees {team.name}&rsquo;s workspaces, unless another of their teams owns them
                                {m.lead ? ", and stops being a lead of this team" : ""}. You can add them again at any time.
                              </p>
                            }
                            confirmLabel="Remove from team"
                            pendingLabel="Removing…"
                            successMessage={`${m.name} removed from ${team.name}`}
                            action={removeTeamMember.bind(null, team.id, m.id)}
                          />
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {!readOnly && outside.length > 0 && (
            <ActionForm action={addTeamMember.bind(null, team.id)} success={`Added to ${team.name}`} className="row" style={{ marginTop: 16, gap: 12, flexWrap: "wrap" }}>
              <label className="sr-only" htmlFor="add-member">
                Person to add
              </label>
              <select id="add-member" name="userId" className="select" required>
                {outside.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                  </option>
                ))}
              </select>
              <label className="row" style={{ gap: 6 }}>
                <input type="checkbox" name="lead" /> Lead
              </label>
              <SubmitButton className="btn btn-md" pendingLabel="Adding…">
                Add to team
              </SubmitButton>
            </ActionForm>
          )}
        </>
      )}
    </div>
  );
}
