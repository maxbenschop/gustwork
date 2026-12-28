import { IDP_KINDS, IDP_LABELS, type GroupRule } from "@gustwork/core";
import { businessUnits, teams } from "@gustwork/db";
import { asc, eq } from "drizzle-orm";
import Link from "next/link";
import { notFound } from "next/navigation";
import { NoAccess } from "@/components/NoAccess";
import { PageHeader } from "@/components/PageHeader";
import { Badge } from "@/components/StatusPill";
import { currentUser, denial } from "@/lib/auth";
import { db } from "@/lib/db";
import { auditFor, previewProvider, providerLabel, providerOf, rulesOf } from "@/lib/identity";
import { roleOptions } from "@/lib/people";
import { ago } from "@/lib/time";
import { PeopleTabs } from "../../PeopleTabs";
import { addGroupMapping, removeDomainRole, removeGroupMapping, setDomainRole, updateGroupSettings } from "../actions";

export const metadata = { title: "Identity provider" };

const GROUP_HINT = {
  okta: "Group name, as Okta sends it in the groups claim",
  entra: "Group object id (Entra ID sends ids, not names)",
  google: "Group email, e.g. eng-payments@acme.com",
  scim: "Group name as the IdP pushes it over SCIM (its external id works too)",
} as const;

/** "Ana, Sam and 12 more" */
const names = (list: string[], max = 12) => (list.length <= max ? list.join(", ") : `${list.slice(0, max).join(", ")} and ${list.length - max} more`);
const people = (n: number) => (n === 1 ? "1 person" : `${n} people`);

type Search = { group?: string; target?: string; lead?: string; remove?: string };

export default async function ProviderPage({ params, searchParams }: { params: Promise<{ providerId: string }>; searchParams: Promise<Search> }) {
  const [{ providerId }, search, me] = await Promise.all([params, searchParams, currentUser()]);
  // Admins can see the mappings; only the owner changes them. The recent changes are audit data.
  const [blocked, noAudit] = await Promise.all([denial("manage_members"), denial("view_audit_log")]);
  if (blocked) return <NoAccess reason={blocked} />;
  const provider = await providerOf(me.organizationId, providerId);
  if (!provider) notFound();
  const [rules, teamRows, unitRows, roles, readOnly, events] = await Promise.all([
    rulesOf(provider.id),
    db.select({ id: teams.id, name: teams.name }).from(teams).where(eq(teams.organizationId, me.organizationId)).orderBy(asc(teams.name)),
    db.select({ id: businessUnits.id, name: businessUnits.name }).from(businessUnits).where(eq(businessUnits.organizationId, me.organizationId)).orderBy(asc(businessUnits.name)),
    roleOptions(me),
    denial("manage_sign_in"),
    noAudit ? [] : auditFor(provider),
  ]);
  const teamName = (id: string) => teamRows.find((t) => t.id === id)?.name ?? "a deleted team";
  const unitName = (id: string) => unitRows.find((u) => u.id === id)?.name ?? "a deleted business unit";
  const roleName = (key: string) => roles.find((r) => r.key === key)?.name ?? "Unknown role";
  const mappable = roles.filter((r) => r.key !== "owner" && !r.denied);
  const kind = provider.groupsFrom as keyof typeof GROUP_HINT;

  // Preview: what the proposed change would do, before it is saved (?group=&target= or ?remove=).
  let proposal: { rules: GroupRule[]; describe: string; confirm: React.ReactNode } | null = null;
  if (!readOnly && search.group?.trim() && search.target) {
    const [k, v] = search.target.split(/:(.*)/s) as [string, string];
    const lead = search.lead === "on";
    const rule: GroupRule = {
      id: "proposed",
      group: search.group.trim(),
      teamId: k === "team" ? v : null,
      role: k === "role" ? v : null,
      unitId: k === "unit" ? v : null,
      lead: k === "team" && lead,
      position: Number.MAX_SAFE_INTEGER,
    };
    const to = rule.teamId ? `${teamName(rule.teamId)}${rule.lead ? " as lead" : ""}` : rule.unitId ? `admin of ${unitName(rule.unitId)}` : `the ${roleName(rule.role!)} role`;
    proposal = {
      rules: [...rules, rule],
      describe: `Map ${rule.group} to ${to}`,
      confirm: (
        <form action={addGroupMapping.bind(null, provider.id)}>
          <input type="hidden" name="group" value={rule.group} />
          <input type="hidden" name="target" value={search.target} />
          {rule.lead && <input type="hidden" name="lead" value="on" />}
          <button className="btn btn-primary btn-md">Save mapping</button>
        </form>
      ),
    };
  } else if (!readOnly && search.remove) {
    const rule = rules.find((r) => r.id === search.remove);
    if (rule) {
      proposal = {
        rules: rules.filter((r) => r.id !== rule.id),
        describe: `Remove the mapping for ${rule.group}`,
        confirm: (
          <form action={removeGroupMapping.bind(null, provider.id, rule.id)}>
            <button className="btn btn-primary btn-md">Remove mapping</button>
          </form>
        ),
      };
    }
  }
  const preview = proposal ? await previewProvider(provider, proposal.rules) : null;
  const nothing =
    preview &&
    preview.teams.every((t) => !t.join.length && !t.leave.length) &&
    preview.units.every((u) => !u.add.length && !u.remove.length) &&
    !preview.roles.length &&
    !preview.unknown.length &&
    !preview.unknownAdmins.length;

  return (
    <div className="page" style={{ maxWidth: 960 }}>
      <PageHeader
        kicker={<Link href="/admin/people/sign-in">Sign-in</Link>}
        title={
          <>
            {provider.name} <Badge tone="neutral">{providerLabel(provider)}</Badge>
          </>
        }
        description="Teams, roles and business unit admins follow these groups at every sign-in. Nobody can be added to a mapped team or made admin of a mapped unit by hand."
        actions={
          <Link href="/admin/security" className="btn btn-md">
            Sign-in settings
          </Link>
        }
      />
      <PeopleTabs current="sign-in" />

      {proposal && preview && (
        <section className="card" aria-labelledby="preview-title" style={{ marginBottom: 24 }}>
          <h2 id="preview-title" className="card-title">
            Preview: {proposal.describe}
          </h2>
          {nothing ? (
            <p>No one&rsquo;s teams, role or business unit admin flags would change right now.</p>
          ) : (
            <ul className="stack" style={{ gap: 6, paddingLeft: 18 }}>
              {preview.teams.flatMap((t) => [
                t.join.length > 0 && (
                  <li key={`${t.teamId}-join`}>
                    <strong>{people(t.join.length)}</strong> would join {teamName(t.teamId)}: {names(t.join)}
                  </li>
                ),
                t.leave.length > 0 && (
                  <li key={`${t.teamId}-leave`}>
                    <strong>{people(t.leave.length)}</strong> would leave {teamName(t.teamId)}: {names(t.leave)}
                  </li>
                ),
              ])}
              {preview.units.flatMap((u) => [
                u.add.length > 0 && (
                  <li key={`${u.unitId}-add`}>
                    <strong>{people(u.add.length)}</strong> would become {u.add.length === 1 ? "an admin" : "admins"} of {unitName(u.unitId)}: {names(u.add)}
                  </li>
                ),
                u.remove.length > 0 && (
                  <li key={`${u.unitId}-remove`}>
                    <strong>{people(u.remove.length)}</strong> would stop being {u.remove.length === 1 ? "an admin" : "admins"} of {unitName(u.unitId)}: {names(u.remove)}
                  </li>
                ),
              ])}
              {preview.roles.map((r) => (
                <li key={r.name}>
                  {r.name}: {roleName(r.from)} → {roleName(r.to)}
                </li>
              ))}
              {preview.unknown.map((t) => (
                <li key={`${t.teamId}-unknown`}>
                  <strong>{people(t.names.length)}</strong> in {teamName(t.teamId)} {t.names.length === 1 ? "hasn't" : "haven't"} signed in with {provider.name} yet, so their groups aren't known: {names(t.names)}.
                  They leave the team at their first sign-in with {provider.name} unless they're in a mapped group.{" "}
                  <Link href={`/admin/people/teams/${t.teamId}`} className="link">
                    Remove them now
                  </Link>
                </li>
              ))}
              {preview.unknownAdmins.map((u) => (
                <li key={`${u.unitId}-unknown-admins`}>
                  <strong>{people(u.names.length)}</strong> {u.names.length === 1 ? "is an admin" : "are admins"} of {unitName(u.unitId)} but {u.names.length === 1 ? "hasn't" : "haven't"} signed in with{" "}
                  {provider.name} yet: {names(u.names)}. They stop being admins at their first sign-in with {provider.name} unless they&rsquo;re in a mapped group.{" "}
                  <Link href={`/admin/people/units/${u.unitId}?tab=admins`} className="link">
                    Remove them now
                  </Link>
                </li>
              ))}
            </ul>
          )}
          <p className="faint">
            Based on the groups each person had at their last sign-in with {provider.name} ({people(preview.known)}). It applies to them when you save, and to
            everyone else when they next sign in.
          </p>
          <div className="row end">
            <Link href={`/admin/people/sign-in/${provider.id}`} className="btn btn-md">
              Cancel
            </Link>
            {proposal.confirm}
          </div>
        </section>
      )}

      <section aria-labelledby="rules-title" className="section">
        <h2 id="rules-title" className="section-title">
          Group mappings
        </h2>
        <p className="section-desc muted">
          People in a group join its team or become admins of its business unit. For roles, the first matching group in this list wins; Owner is never set by a group.
        </p>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Group</th>
                <th>Gives</th>
                <th hidden={!!readOnly} />
              </tr>
            </thead>
            <tbody>
              {rules.map((r) => (
                <tr key={r.id}>
                  <td>
                    <code>{r.group}</code>
                  </td>
                  <td>
                    {r.teamId ? (
                      <span className="row">
                        Team {teamName(r.teamId)} {r.lead && <Badge tone="info">Lead</Badge>}
                      </span>
                    ) : r.unitId ? (
                      `Admin of ${unitName(r.unitId)}`
                    ) : (
                      `Role ${roleName(r.role!)}`
                    )}
                  </td>
                  <td className="num" hidden={!!readOnly}>
                    <Link href={`?remove=${r.id}`} className="btn btn-ghost">
                      Remove
                    </Link>
                  </td>
                </tr>
              ))}
              {rules.length === 0 && (
                <tr>
                  <td colSpan={3} className="dim">
                    No mappings yet. Teams, roles and business unit admins are managed by hand until you add one.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {!readOnly && (
          <form method="get" className="row" style={{ marginTop: 16, gap: 12, flexWrap: "wrap", alignItems: "end" }}>
            <label className="field grow">
              Group
              <input name="group" className="input" placeholder={GROUP_HINT[kind]} defaultValue={search.group ?? ""} required />
            </label>
            <label className="field">
              Gives
              <select name="target" className="select" defaultValue={search.target} required>
                <optgroup label="Team">
                  {teamRows.map((t) => (
                    <option key={t.id} value={`team:${t.id}`}>
                      {t.name}
                    </option>
                  ))}
                </optgroup>
                {unitRows.length > 0 && (
                  <optgroup label="Business unit admin">
                    {unitRows.map((u) => (
                      <option key={u.id} value={`unit:${u.id}`}>
                        Admin of {u.name}
                      </option>
                    ))}
                  </optgroup>
                )}
                <optgroup label="Role">
                  {mappable.map((r) => (
                    <option key={r.key} value={`role:${r.key}`}>
                      {r.name}
                    </option>
                  ))}
                </optgroup>
              </select>
            </label>
            <label className="row" style={{ gap: 6, fontSize: 14, paddingBottom: 8 }}>
              <input type="checkbox" name="lead" defaultChecked={search.lead === "on"} /> As team lead
            </label>
            <button className="btn btn-md">Preview</button>
          </form>
        )}
      </section>

      <div className="two-col" style={{ marginTop: 32 }}>
        <section aria-labelledby="domains-title">
          <h2 id="domains-title" className="section-title">
            Default role per domain
          </h2>
          <p className="section-desc muted">The role someone falls back to when the group that gave them a role no longer matches. Other domains fall back to Member. Gustwork doesn't create accounts at sign-in: people are still invited.</p>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Domain</th>
                  <th>Role</th>
                  <th hidden={!!readOnly} />
                </tr>
              </thead>
              <tbody>
                {provider.domainRoles.map((d) => (
                  <tr key={d.domain}>
                    <td>{d.domain}</td>
                    <td>{roleName(d.role)}</td>
                    <td className="num" hidden={!!readOnly}>
                      <form action={removeDomainRole.bind(null, provider.id, d.domain)}>
                        <button className="btn btn-ghost">Remove</button>
                      </form>
                    </td>
                  </tr>
                ))}
                {provider.domainRoles.length === 0 && (
                  <tr>
                    <td colSpan={3} className="dim">
                      Everyone starts as Member.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          {!readOnly && (
            <form action={setDomainRole.bind(null, provider.id)} className="row" style={{ marginTop: 12, gap: 12, flexWrap: "wrap", alignItems: "end" }}>
              <label className="field grow">
                Domain
                <input name="domain" className="input" placeholder="acme.com" required />
              </label>
              <label className="field">
                Role
                <select name="role" className="select" defaultValue="member">
                  {mappable.map((r) => (
                    <option key={r.key} value={r.key}>
                      {r.name}
                    </option>
                  ))}
                </select>
              </label>
              <button className="btn btn-md">Set default</button>
            </form>
          )}
        </section>

        <aside className="stack">
          <section className="card">
            <h2 className="card-title">Settings</h2>
            <form action={updateGroupSettings.bind(null, provider.id)} className="stack" style={{ gap: 12 }}>
              <fieldset disabled={!!readOnly} className="stack" style={{ gap: 12, border: 0, padding: 0, margin: 0 }}>
                <fieldset className="field" style={{ border: 0, padding: 0 }}>
                  <legend>Groups come from</legend>
                  <div className="stack" style={{ gap: 6 }}>
                    {IDP_KINDS.map((k) => (
                      <label key={k} className="row" style={{ gap: 6, fontSize: 14 }}>
                        <input type="radio" name="groupsFrom" value={k} defaultChecked={provider.groupsFrom === k} required /> {IDP_LABELS[k]}
                      </label>
                    ))}
                  </div>
                </fieldset>
                <label className="field">
                  Groups claim or SAML attribute (Okta, Entra ID)
                  <input name="groupsClaim" className="input" defaultValue={provider.groupsClaim} />
                </label>
                <label className="field">
                  Workspace admin email (Google Workspace)
                  <input name="directoryAdminEmail" type="email" className="input" defaultValue={provider.directoryAdminEmail ?? ""} />
                </label>
              </fieldset>
              {readOnly ? <p className="faint">{readOnly}</p> : <button className="btn btn-md">Save settings</button>}
            </form>
          </section>
        </aside>
      </div>

      {!noAudit && (
      <section aria-labelledby="audit-title" className="section" style={{ marginTop: 32 }}>
        <h2 id="audit-title" className="section-title">
          Recent changes
        </h2>
        <p className="section-desc muted">
          Everything is also in the <Link href="/admin/audit">audit log</Link>.
        </p>
        {events.length === 0 ? (
          <p className="dim">Nothing yet.</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>When</th>
                  <th>By</th>
                  <th>Change</th>
                </tr>
              </thead>
              <tbody>
                {events.map((e) => (
                  <tr key={e.id}>
                    <td className="muted">{ago(e.createdAt)}</td>
                    <td>{e.actorName}</td>
                    <td style={{ whiteSpace: "normal" }}>{e.summary}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      )}
    </div>
  );
}
