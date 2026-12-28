import { RETENTION_KINDS, UNIT_ADMIN_PERMISSIONS, canRemoveByHand, checkGrantPermissions, permissionLabel, retentionDays, type RetentionKind } from "@gustwork/core";
import { environments, mcpServers, providers, teams } from "@gustwork/db";
import { asc, isNull } from "drizzle-orm";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ConfirmDialog, FormDialog } from "@/components/Dialog";
import { ActionForm, SubmitButton } from "@/components/forms";
import { PageHeader } from "@/components/PageHeader";
import { ScopeRetentionSettings } from "@/components/ScopeRetention";
import { Badge } from "@/components/StatusPill";
import { Unavailable } from "@/components/Unavailable";
import { currentUser, denial, organization } from "@/lib/auth";
import { db } from "@/lib/db";
import { managedUnits } from "@/lib/identity";
import { people } from "@/lib/people";
import { unitsWithDetails } from "@/lib/units";
import { TeamAccess } from "../../teams/[teamId]/TeamAccess";
import { addTeamToUnit, addUnitAdmin, deleteUnit, removeUnitAdmin, setTeamUnit, setUnitAccess, setUnitRetention, updateUnit } from "../actions";
import { UnitRepoSharing, UnitRepositories } from "./UnitRepositories";

export const metadata = { title: "Business unit" };

/** Unit > Sharing: the organization's own models, environments and tools, and which of them the unit may use. */
async function sharingData() {
  const [org, providerRows, envRows, toolRows, denials] = await Promise.all([
    organization(),
    db.select().from(providers).where(isNull(providers.unitId)).orderBy(asc(providers.createdAt)),
    db.select().from(environments).where(isNull(environments.unitId)).orderBy(asc(environments.name)),
    db.select().from(mcpServers).where(isNull(mcpServers.unitId)).orderBy(asc(mcpServers.name)),
    Promise.all([denial("manage_models"), denial("manage_environments"), denial("manage_tools")]),
  ]);
  return {
    orgName: org.name,
    readOnly: denials.find(Boolean) ?? null,
    resources: {
      models: providerRows.map((p) => ({ id: p.id, name: p.name, detail: p.models.join(", "), off: !p.enabled })),
      environments: envRows.map((e) => ({ id: e.id, name: e.name, detail: e.image })),
      tools: toolRows.map((t) => ({ id: t.id, name: t.name, detail: t.url, off: !t.enabled })),
    },
  };
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export default async function UnitPage({ params, searchParams }: { params: Promise<{ unitId: string }>; searchParams: Promise<{ tab?: string }> }) {
  const { unitId } = await params;
  const { tab = "teams" } = await searchParams;
  const [all, readOnly, budgetDenied, workspacesDenied] = await Promise.all([unitsWithDetails(), denial("manage_members"), denial("manage_budgets"), denial("manage_workspaces")]);
  // A unit the person doesn't belong to doesn't exist for them.
  const unit = all.find((u) => u.id === unitId);
  if (!unit) notFound();
  const view = tab === "admins" || tab === "sharing" || tab === "repositories" || tab === "retention" ? tab : "teams";
  // Naming an admin or adding a team gives the unit's admins all of UNIT_ADMIN_PERMISSIONS: only for people who hold those themselves (gustwork#363).
  const grant = checkGrantPermissions(await currentUser(), UNIT_ADMIN_PERMISSIONS);
  const cantGrant = !readOnly && !grant.allowed ? grant.reason : null;
  // Which unit owns which code is the organization's: Manage members and Manage workspaces, by role (gustwork#186).
  const reposReadOnly = readOnly ?? workspacesDenied;
  const [everyone, otherTeams, mapping] = await Promise.all([
    view === "admins" && !readOnly ? people() : Promise.resolve([]),
    view === "teams" && !readOnly ? db.select({ id: teams.id, name: teams.name, unitId: teams.unitId }).from(teams).orderBy(asc(teams.name)) : Promise.resolve([]),
    // Admins that follow identity provider groups (gustwork#219): no hand edits but removing a flag the provider didn't set.
    view === "admins" ? managedUnits(unit.organizationId).then((m) => m.get(unit.id) ?? null) : Promise.resolve(null),
  ]);
  const adminRemovable = (a: { managedById: string | null }) => !readOnly && (!mapping || canRemoveByHand({ managedBy: a.managedById }, [mapping.providerId]));
  const anyAdminRemovable = unit.admins.some(adminRemovable);
  const candidates = everyone.filter((p) => p.status === "active" && !unit.admins.some((a) => a.id === p.id));
  const addable = otherTeams.filter((t) => t.unitId !== unit.id);
  const owned = unit.owns.models.length + unit.owns.environments.length + unit.owns.tools.length + unit.owns.repositories;

  return (
    <div className="page page-read">
      <PageHeader
        kicker={<Link href="/admin/people/units">Business units</Link>}
        title={unit.name}
        description={
          <>
            Cost centre: {unit.costCentre ? <span className="code">{unit.costCentre}</span> : "none"}. Owns {count(unit.owns.models.length, "model provider")}, {count(unit.owns.environments.length, "environment")}{" "}
            and {count(unit.owns.tools.length, "tool server")} of its own.
          </>
        }
        actions={
          <>
            <FormDialog
              trigger="Edit"
              triggerClassName="btn btn-md"
              unavailable={readOnly}
              title={`Edit ${unit.name}`}
              description={budgetDenied ? "Changing the cost centre also needs Manage budgets." : undefined}
              submitLabel="Save business unit"
              pendingLabel="Saving…"
              successMessage="Business unit saved"
              action={updateUnit.bind(null, unit.id)}
            >
              <label className="field">
                Name
                <input name="name" className="input" defaultValue={unit.name} required autoComplete="off" maxLength={120} />
              </label>
              <label className="field">
                Cost centre
                <input name="costCentre" className="input" defaultValue={unit.costCentre ?? ""} autoComplete="off" maxLength={80} />
                <span className="hint">Usage and the chargeback export charge the unit&rsquo;s spend to it, unless a team has its own.</span>
              </label>
            </FormDialog>
            {readOnly ? (
              <Unavailable reason={readOnly} className="btn btn-md">
                Delete
              </Unavailable>
            ) : (
              <ConfirmDialog
                trigger="Delete"
                triggerClassName="btn btn-md btn-danger-quiet"
                title={`Delete ${unit.name}?`}
                consequences={
                  <>
                    <p>
                      Its {unit.teams.length === 1 ? "team stays and becomes" : `${unit.teams.length} teams stay and become`} the organization&rsquo;s, with their workspaces, budgets and members. Its admins lose
                      what the unit let them manage.
                    </p>
                    {owned > 0 && <p>It still owns models, environments, tools or repositories of its own. Delete or remove those first: they are never opened to everyone by deleting the unit.</p>}
                  </>
                }
                confirmLabel="Delete business unit"
                pendingLabel="Deleting…"
                successMessage={`${unit.name} deleted`}
                action={deleteUnit.bind(null, unit.id)}
              />
            )}
          </>
        }
      />
      <nav className="tabs" aria-label={`${unit.name} sections`}>
        <Link href="?tab=teams" className="tab" aria-current={view === "teams" ? "page" : undefined}>
          Teams <span className="faint">{unit.teams.length}</span>
        </Link>
        <Link href="?tab=admins" className="tab" aria-current={view === "admins" ? "page" : undefined}>
          Admins <span className="faint">{unit.admins.length}</span>
        </Link>
        <Link href="?tab=repositories" className="tab" aria-current={view === "repositories" ? "page" : undefined}>
          Repositories <span className="faint">{unit.owns.repositories}</span>
        </Link>
        <Link href="?tab=sharing" className="tab" aria-current={view === "sharing" ? "page" : undefined}>
          Sharing
        </Link>
        <Link href="?tab=retention" className="tab" aria-current={view === "retention" ? "page" : undefined}>
          Retention
        </Link>
      </nav>
      {view === "retention" ? (
        <UnitRetention unit={unit} />
      ) : view === "sharing" ? (
        <>
          <TeamAccess
            teamId={unit.id}
            teamName={unit.name}
            access={unit.access}
            {...await sharingData()}
            action={setUnitAccess.bind(null, unit.id)}
            intro={`Which of the organization's models, environments and tools ${unit.name}'s teams may use. Its admins can narrow this per team, never widen it. What ${unit.name} owns itself is always its own to use.`}
            everything="Everything the organization has"
          />
          <UnitRepoSharing unit={unit} readOnly={reposReadOnly} />
        </>
      ) : view === "repositories" ? (
        <UnitRepositories unit={unit} readOnly={reposReadOnly} />
      ) : view === "admins" ? (
        <>
          <p className="muted" style={{ marginBottom: 16 }}>
            Admins keep their own role. Inside {unit.name} they can also: {UNIT_ADMIN_PERMISSIONS.map((p) => permissionLabel(p).toLowerCase()).join(", ")}. They invite people into {unit.name}&rsquo;s teams and
            set their roles from the list under Policies. Other roles, removing people from the organization, sign-in and policies stay with the organization.
          </p>
          {mapping && (
            <p className="banner" data-tone="info" role="note" style={{ marginBottom: 16 }}>
              Managed by {mapping.name}. People become admins of {unit.name}, and stop being admins, with their {mapping.name} groups when they sign in. Admins added by hand
              before the mapping stay until they sign in with {mapping.name}; you can remove them here.{" "}
              <Link href={`/admin/people/sign-in/${mapping.providerId}`} className="link">
                See the mapping
              </Link>
            </p>
          )}
          {unit.admins.length === 0 ? (
            <div className="empty">
              <strong>No admins yet</strong>
              <p>
                {mapping
                  ? `People become admins when they sign in with ${mapping.name} in a mapped group.`
                  : <>Until someone is added, only the organization&rsquo;s admins manage {unit.name}.</>}
              </p>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Email</th>
                    <th hidden={!anyAdminRemovable}>
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {unit.admins.map((a) => (
                    <tr key={a.id}>
                      <td>
                        <Link href={`/admin/people/members/${a.id}`} className="cell">
                          {a.name}
                        </Link>
                        {a.status === "removed" && (
                          <>
                            {" "}
                            <span className="badge" data-tone="neutral" title={`Removed from the organization. Restoring ${a.name} makes them an admin of ${unit.name} again unless you remove them here.`}>
                              Removed
                            </span>
                          </>
                        )}
                        {a.managedBy && (
                          <>
                            {" "}
                            <Badge tone="neutral">Managed by {a.managedBy}</Badge>
                          </>
                        )}
                      </td>
                      <td className="muted">{a.email}</td>
                      <td className="row-actions" hidden={!anyAdminRemovable}>
                        <div className="row end">
                          {adminRemovable(a) && (
                          <ConfirmDialog
                            trigger="Remove as admin"
                            triggerClassName="btn btn-ghost btn-danger-quiet"
                            title={`Remove ${a.name} as an admin of ${unit.name}?`}
                            consequences={
                              <p>
                                {a.status === "removed"
                                  ? `${a.name} was removed from the organization. If they are restored, they won't manage ${unit.name} again unless you add them back.`
                                  : `${a.name} stays in the organization with their role and teams, and can no longer manage ${unit.name}. You can add them again at any time.`}
                              </p>
                            }
                            confirmLabel="Remove as admin"
                            pendingLabel="Removing…"
                            successMessage={`${a.name} is no longer an admin of ${unit.name}`}
                            action={removeUnitAdmin.bind(null, unit.id, a.id)}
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
          {cantGrant && !mapping && (
            <div style={{ marginTop: 16 }}>
              <Unavailable reason={cantGrant} className="btn btn-md">
                Add admin
              </Unavailable>
            </div>
          )}
          {!readOnly && !cantGrant && !mapping && candidates.length > 0 && (
            <ActionForm action={addUnitAdmin.bind(null, unit.id)} success={`Added as an admin of ${unit.name}`} className="row" style={{ marginTop: 16, gap: 12, flexWrap: "wrap" }}>
              <label className="sr-only" htmlFor="add-admin">
                Person to make an admin
              </label>
              <select id="add-admin" name="userId" className="select" required>
                {candidates.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <SubmitButton className="btn btn-md" pendingLabel="Adding…">
                Add admin
              </SubmitButton>
            </ActionForm>
          )}
        </>
      ) : (
        <>
          {unit.teams.length === 0 ? (
            <div className="empty">
              <strong>No teams in this business unit yet</strong>
              <p>{readOnly ? "An organization admin can move teams here." : "Move a team here below, or choose this unit when you create a team."}</p>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Team</th>
                    <th>Cost centre</th>
                    <th hidden={!!readOnly}>
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {unit.teams.map((t) => (
                    <tr key={t.id}>
                      <td>
                        <Link href={`/admin/people/teams/${t.id}`} className="cell">
                          {t.name}
                        </Link>
                      </td>
                      <td>
                        {t.costCentre ? <span className="code">{t.costCentre}</span> : unit.costCentre ? <span className="muted">{unit.costCentre} (from the unit)</span> : <span className="dim">None</span>}
                      </td>
                      <td className="row-actions" hidden={!!readOnly}>
                        <div className="row end">
                          <ConfirmDialog
                            trigger="Move out"
                            triggerClassName="btn btn-ghost"
                            title={`Move ${t.name} out of ${unit.name}?`}
                            consequences={
                              <p>
                                {t.name} becomes the organization&rsquo;s again. {unit.name}&rsquo;s admins stop managing it and its workspaces, it can no longer use what {unit.name} owns, and its spend is no
                                longer charged to {unit.name}&rsquo;s cost centre.
                              </p>
                            }
                            confirmLabel="Move out"
                            pendingLabel="Moving…"
                            successMessage={`${t.name} moved out of ${unit.name}`}
                            fields={{ unitId: "" }}
                            action={setTeamUnit.bind(null, t.id)}
                          />
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {cantGrant && addable.length > 0 && (
            <div style={{ marginTop: 16 }}>
              <Unavailable reason={cantGrant} className="btn btn-md">
                Move team here
              </Unavailable>
            </div>
          )}
          {!readOnly && !cantGrant && addable.length > 0 && (
            <ActionForm action={addTeamToUnit.bind(null, unit.id)} success={`Team moved to ${unit.name}`} className="row" style={{ marginTop: 16, gap: 12, flexWrap: "wrap" }}>
              <label className="sr-only" htmlFor="add-team">
                Team to move here
              </label>
              <select id="add-team" name="teamId" className="select" required>
                {addable.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
              <SubmitButton className="btn btn-md" pendingLabel="Moving…">
                Move team here
              </SubmitButton>
            </ActionForm>
          )}
        </>
      )}
    </div>
  );
}

/** Unit > Retention (gustwork#223): the unit's own periods for its teams' workspaces. Owner only, like the organization's. */
async function UnitRetention({ unit }: { unit: { id: string; name: string; retention: import("@gustwork/core").ScopeRetention | null } }) {
  const [org, blocked] = await Promise.all([organization(), denial("manage_organization")]);
  const inherited = Object.fromEntries(RETENTION_KINDS.map((k) => [k, retentionDays(org.retention, k)])) as Record<RetentionKind, number | null>;
  return (
    <ScopeRetentionSettings
      id="unit-retention"
      title="Retention"
      description={`How long Gustwork keeps data in ${unit.name}'s workspaces. A workspace can set shorter periods of its own.`}
      own={unit.retention}
      inherited={inherited}
      from="the organization"
      allowLonger={org.retentionScopesLonger}
      action={setUnitRetention.bind(null, unit.id)}
      blocked={blocked}
    />
  );
}
