import { check, checkGrantPermissions } from "@gustwork/core";
import { teams, workspaces } from "@gustwork/db";
import { asc } from "drizzle-orm";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ConfirmDialog, FormDialog } from "@/components/Dialog";
import { PageHeader } from "@/components/PageHeader";
import { Badge } from "@/components/StatusPill";
import { Time } from "@/components/Time";
import { isUuid } from "@/lib/access";
import { currentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { serviceAccountDetail } from "@/lib/service-accounts";
import { scopeLabel, scopePermissions } from "@/lib/service-scopes";
import { createServiceAccountToken, deleteServiceAccount, revokeServiceAccountToken, rotateServiceAccountToken, setServiceAccountEnabled, updateServiceAccount } from "../actions";
import { DisableServiceAccount, NewServiceToken, RotateServiceToken } from "../ServiceAccountControls";
import { ServiceAccountFields } from "../fields";

export const metadata = { title: "Service account" };

export default async function ServiceAccountPage({ params }: { params: Promise<{ accountId: string }> }) {
  const { accountId } = await params;
  // Organization admins only (Manage members); anyone else gets the same 404 as a missing account.
  const actor = await currentUser();
  if (!check(actor, "manage_members").allowed) notFound();
  const account = isUuid(accountId) ? await serviceAccountDetail(accountId) : null;
  if (!account) notFound();
  const [teamRows, wsRows] = await Promise.all([
    db.select({ id: teams.id, name: teams.name }).from(teams).orderBy(asc(teams.name)),
    db.select({ id: workspaces.id, name: workspaces.name }).from(workspaces).orderBy(asc(workspaces.name)),
  ]);
  // A token carries the account's scopes: minting one needs the permissions they stand in for.
  const grant = checkGrantPermissions(actor, scopePermissions(account.scopes));
  const cantMint = grant.allowed ? null : grant.reason;
  const wsName = new Map(wsRows.map((w) => [w.id, w.name]));
  const now = Date.now();
  const live = account.tokens.filter((t) => !t.revokedAt && t.expiresAt.getTime() > now);
  const disabled = !!account.disabledAt || !account.ownerTeamId;
  const reach = (ids: string[] | null) => {
    if (ids === null) return "All workspaces";
    const names = ids.flatMap((id) => (wsName.has(id) ? [wsName.get(id)!] : []));
    return names.join(", ") || "No workspaces left";
  };

  return (
    <div className="page">
      <PageHeader
        kicker={<Link href="/admin/people/service-accounts">Service accounts</Link>}
        title={account.name}
        description={
          <>
            {disabled ? <Badge tone="neutral">Disabled</Badge> : <Badge tone="ok">Active</Badge>}{" "}
            {account.ownerTeamId ? (
              <>
                Owned by{" "}
                <Link href={`/admin/people/teams/${account.ownerTeamId}`} className="link">
                  {account.teamName}
                </Link>
                .
              </>
            ) : (
              "Its owner team was deleted: choose a new one with Edit, then enable it."
            )}{" "}
            Created <Time date={account.createdAt} mode="date" />.
          </>
        }
        actions={
          <>
            <FormDialog
              trigger="Edit"
              triggerClassName="btn btn-md"
              title={`Edit ${account.name}`}
              description="New access applies to its tokens from their next request."
              submitLabel="Save service account"
              pendingLabel="Saving…"
              successMessage="Service account saved"
              action={updateServiceAccount.bind(null, account.id)}
            >
              <ServiceAccountFields teams={teamRows} name={account.name} ownerTeamId={account.ownerTeamId} scopes={account.scopes} />
            </FormDialog>
            <DisableServiceAccount disabled={!!account.disabledAt} setEnabled={setServiceAccountEnabled.bind(null, account.id)} />
          </>
        }
      />

      <section className="card">
        <h2 className="card-title">Access</h2>
        {account.scopes.length ? (
          <ul className="stack" style={{ gap: 4, margin: 0, paddingLeft: 18 }}>
            {account.scopes.map((s) => (
              <li key={s}>
                {scopeLabel(s)} <code>{s}</code>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">It can&apos;t do anything yet. Choose what it can do with Edit.</p>
        )}
      </section>

      <section className="card">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h2 className="card-title">Tokens</h2>
          <NewServiceToken accountName={account.name} workspaces={wsRows} unavailable={cantMint} create={createServiceAccountToken.bind(null, account.id)} />
        </div>
        {live.length === 0 ? (
          <p className="muted">No tokens. Create one for each pipeline that uses this account.</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Workspaces</th>
                  <th>Expires</th>
                  <th>Last used</th>
                  <th>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {live.map((t) => (
                  <tr key={t.id}>
                    <td className="code">{t.name}</td>
                    <td className="muted">{reach(t.workspaceIds)}</td>
                    <td className="muted">
                      <Time date={t.expiresAt} mode="date" />
                      {t.replacedBy ? " (rotated)" : ""}
                    </td>
                    <td className="muted">{t.lastUsedAt ? <Time date={t.lastUsedAt} /> : "Never"}</td>
                    <td className="row-actions">
                      <div className="row" style={{ justifyContent: "flex-end" }}>
                        {!t.replacedBy && <RotateServiceToken tokenName={t.name} unavailable={cantMint} rotate={rotateServiceAccountToken.bind(null, account.id, t.id)} />}
                        <ConfirmDialog
                          trigger={
                            <>
                              Revoke<span className="sr-only"> {t.name}</span>
                            </>
                          }
                          triggerClassName="btn btn-ghost btn-danger-quiet"
                          title={`Revoke ${t.name}?`}
                          consequences={<p>Anything using this token gets 401 from its next request. This can&apos;t be undone; create a new token instead.</p>}
                          confirmLabel="Revoke token"
                          pendingLabel="Revoking…"
                          successMessage={`${t.name} revoked`}
                          action={revokeServiceAccountToken.bind(null, account.id, t.id)}
                        />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <div className="danger-zone">
        <div>
          <strong>Delete service account</strong>
          <span className="muted">Its tokens stop working at once. The audit log keeps what it did.</span>
        </div>
        <ConfirmDialog
          trigger="Delete service account"
          triggerClassName="btn btn-md btn-danger-quiet"
          title={`Delete ${account.name}?`}
          consequences={<p>Every token of {account.name} stops working at once. To stop it for a while instead, use Disable.</p>}
          confirmLabel="Delete service account"
          pendingLabel="Deleting…"
          typeToConfirm={account.name}
          action={deleteServiceAccount.bind(null, account.id)}
        />
      </div>
    </div>
  );
}
