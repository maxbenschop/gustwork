import { blueprintToolServers } from "@gustwork/core";
import { mcpServers } from "@gustwork/db";
import { asc } from "drizzle-orm";
import { Plus } from "lucide-react";
import { addMcpServer, deleteMcpServer, updateMcpServer } from "@/app/actions";
import { ConfirmDialog, FormDialog } from "@/components/Dialog";
import { PageHeader } from "@/components/PageHeader";
import { OwnerField } from "@/components/OwnerField";
import { ownership } from "@/lib/units";
import { allBlueprints } from "@/lib/blueprints";
import { db } from "@/lib/db";
import { teamAccess } from "@/lib/policy";
import { AccessCell } from "@/components/AccessCell";

export const metadata = { title: "Tools" };

export default async function ToolsPage() {
  const own = await ownership("manage_tools");
  const readOnly = own.addDenied;
  const [allRows, teams, blueprints] = await Promise.all([db.select().from(mcpServers).orderBy(asc(mcpServers.name)), teamAccess(), allBlueprints()]);
  // Another business unit's tool servers are left out.
  const rows = allRows.filter((t) => own.sees(t.unitId));
  const usedBy = (server: string) => blueprints.filter((bp) => blueprintToolServers(bp).includes(server)).map((bp) => bp.name);
  const dialog = (
    <FormDialog
      trigger={
        <>
          <Plus size={14} strokeWidth={2.5} /> Register server
        </>
      }
      title="Register an MCP server"
      description="Blueprints get a small, chosen set of tools. Agents do worse when they see too many."
      unavailable={readOnly}
      submitLabel="Register server"
      pendingLabel="Registering…"
      successMessage="Tool server registered"
      action={addMcpServer}
    >
      <OwnerField addTo={own.addTo} noun="tool server" />
      <label className="field">
        Name
        <input name="name" className="input code" placeholder="sourcegraph" pattern="[a-z0-9][a-z0-9_\-]*" required />
        <span className="hint">Blueprints list it under a step&apos;s tools. Lowercase letters, digits, - and _.</span>
      </label>
      <label className="field">
        URL
        <input name="url" type="url" inputMode="url" className="input code" placeholder="https://mcp.internal.example.com/sourcegraph" required spellCheck={false} autoComplete="off" />
        <span className="hint">Streamable HTTP endpoint. Only the worker connects to it; sandboxes never do.</span>
      </label>
      <label className="field">
        Authorization header
        <input name="authorization" type="password" className="input code" placeholder="Bearer …" autoComplete="off" />
        <span className="hint">Optional. Encrypted, and added by the worker&apos;s tool gateway: agents never see it.</span>
      </label>
      <label className="field">
        What it&rsquo;s for
        <input name="description" className="input" placeholder="Code search across all repositories" />
      </label>
    </FormDialog>
  );

  return (
    <div className="page">
      <PageHeader
        title="Tools"
        description="MCP servers agents can call. A blueprint step gets only the servers it lists."
        actions={dialog}
      />
      {rows.length === 0 ? (
        <div className="empty">
          <strong>No tool servers yet</strong>
          <p>Register the MCP servers your blueprints should be able to use.</p>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th hidden={own.units.length === 0}>Owner</th>
                <th>URL</th>
                <th>Used for</th>
                <th>Access</th>
                <th>Blueprints</th>
                <th hidden={!!readOnly}>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((t) => {
                const users = usedBy(t.name);
                return (
                  <tr key={t.id}>
                    <td className="code strong">{t.name}</td>
                    <td hidden={own.units.length === 0}>{t.unitId ? own.ownerName(t.unitId) : <span className="muted">Organization</span>}</td>
                    <td>
                      <span className="code cell-clip" title={t.url}>
                        {t.url}
                      </span>
                    </td>
                    <td className="muted">
                      {t.description ? (
                        <span className="cell-clip" title={t.description}>
                          {t.description}
                        </span>
                      ) : (
                        <span className="dim">None</span>
                      )}
                    </td>
                    <td>
                      <AccessCell teams={teams} kind="tools" id={t.id} unitId={t.unitId} />
                    </td>
                    <td>{users.length ? <span className="code">{users.join(", ")}</span> : <span className="dim">None yet</span>}</td>
                    <td className="row-actions" hidden={!!readOnly}>
                      <div className="row end" style={own.denied(t.unitId) ? { display: "none" } : undefined}>
                        <FormDialog
                          trigger="Edit"
                          triggerClassName="btn btn-ghost"
                          unavailable={readOnly}
                          title={`Edit ${t.name}`}
                          description="The name can't be changed, because blueprints refer to it."
                          submitLabel="Save server"
                          pendingLabel="Saving…"
                          successMessage={`${t.name} saved`}
                          action={updateMcpServer.bind(null, t.id)}
                        >
                          <label className="field">
                            URL
                            <input name="url" type="url" inputMode="url" className="input code" defaultValue={t.url} required spellCheck={false} autoComplete="off" />
                            <span className="hint">Streamable HTTP endpoint. Only the worker connects to it; sandboxes never do.</span>
                          </label>
                          <label className="field">
                            {t.authorizationEnc ? "Replace authorization header" : "Authorization header"}
                            <input name="authorization" type="password" className="input code" placeholder="Bearer …" autoComplete="new-password" />
                            <span className="hint">
                              {t.authorizationEnc ? "A header is stored. Leave this empty to keep it; the stored value can't be viewed. If you change the URL to another server, enter it again." : "Optional. No header is stored. It is encrypted when saved, and agents never see it."}
                            </span>
                          </label>
                          {t.authorizationEnc && (
                            <label className="row" style={{ gap: 6 }}>
                              <input type="checkbox" name="clearAuthorization" /> Remove the stored authorization header
                            </label>
                          )}
                          <label className="field">
                            What it&rsquo;s for
                            <input name="description" className="input" defaultValue={t.description} placeholder="Code search across all repositories" />
                          </label>
                        </FormDialog>
                        <ConfirmDialog
                          trigger="Remove"
                          triggerClassName="btn btn-ghost btn-danger-quiet"
                          title={`Remove ${t.name}?`}
                          consequences={
                            <>
                              <p>
                                {users.length
                                  ? `${users.join(", ")} ${users.length === 1 ? "lists" : "list"} ${t.name} under tools and can no longer use it.`
                                  : `No blueprint lists ${t.name} under tools yet.`}{" "}
                                Its stored authorization header is deleted with it.
                              </p>
                              <p>This can&rsquo;t be undone; register the server again to bring it back.</p>
                            </>
                          }
                          confirmLabel="Remove server"
                          pendingLabel="Removing…"
                          successMessage={`${t.name} removed`}
                          action={deleteMcpServer.bind(null, t.id)}
                        />
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
