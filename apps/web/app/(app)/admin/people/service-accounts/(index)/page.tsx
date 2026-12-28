import { teams } from "@gustwork/db";
import { asc } from "drizzle-orm";
import { Plus } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { FormDialog } from "@/components/Dialog";
import { PageHeader } from "@/components/PageHeader";
import { Badge } from "@/components/StatusPill";
import { Time } from "@/components/Time";
import { denial } from "@/lib/auth";
import { db } from "@/lib/db";
import { listServiceAccounts } from "@/lib/service-accounts";
import { scopeLabel } from "@/lib/service-scopes";
import { PeopleTabs } from "../../PeopleTabs";
import { createServiceAccount } from "../actions";
import { ServiceAccountFields } from "../fields";

export const metadata = { title: "Service accounts" };

export default async function ServiceAccountsPage() {
  // Organization admins only (Manage members): the tab is hidden for everyone else, and a direct link is refused.
  if (await denial("manage_members")) notFound();
  const [accounts, teamRows] = await Promise.all([listServiceAccounts(), db.select({ id: teams.id, name: teams.name }).from(teams).orderBy(asc(teams.name))]);
  const dialog = (
    <FormDialog
      trigger={
        <>
          <Plus size={14} strokeWidth={2.5} /> New service account
        </>
      }
      unavailable={teamRows.length ? null : "Create a team first: every service account belongs to one."}
      title="New service account"
      description="For a deploy system or CI. It never signs in and takes no seat. Create its tokens on the next page."
      submitLabel="Create service account"
      pendingLabel="Creating…"
      action={createServiceAccount}
    >
      <ServiceAccountFields teams={teamRows} />
    </FormDialog>
  );
  return (
    <div className="page">
      <PageHeader title="People" description="Service accounts let deploy systems and CI call Gustwork with only the access they need." actions={dialog} tabs={<PeopleTabs current="service-accounts" />} />
      {accounts.length === 0 ? (
        <div className="empty">
          <strong>No service accounts yet</strong>
          <p>Deploy systems and CI use them instead of a person&apos;s sign-in, so they keep working when that person leaves.</p>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Owner team</th>
                <th>Access</th>
                <th className="num">Tokens</th>
                <th>Last used</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {accounts.map((a) => (
                <tr key={a.id}>
                  <td>
                    <Link href={`/admin/people/service-accounts/${a.id}`} className="cell">
                      {a.name}
                    </Link>
                  </td>
                  <td className="muted">{a.teamName ?? <span className="dim">None</span>}</td>
                  <td className="muted">{a.scopes.map(scopeLabel).join(", ") || <span className="dim">None</span>}</td>
                  <td className="num">{a.liveTokens}</td>
                  <td className="muted">{a.lastUsedAt ? <Time date={a.lastUsedAt} /> : "Never"}</td>
                  <td>{a.disabledAt || !a.ownerTeamId ? <Badge tone="neutral">Disabled</Badge> : <Badge tone="ok">Active</Badge>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
