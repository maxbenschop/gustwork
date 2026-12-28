import { CODE_SEARCH_SERVER, codeSearchConfig, isBitbucket, usableRepos, workspaceCodeHost } from "@gustwork/core";
import { codeRepos, loadRepoRules, loadTeamAccess, mcpServers, organizations } from "@gustwork/db";
import { asc, desc, eq } from "drizzle-orm";
import { RefreshCw } from "lucide-react";
import { AutoRefresh } from "@/components/AutoRefresh";
import { PageHeader } from "@/components/PageHeader";
import { Badge } from "@/components/StatusPill";
import { currentUser, denial } from "@/lib/auth";
import { codeHost, codeHosts } from "@/lib/code-host";
import { db } from "@/lib/db";
import { ownership } from "@/lib/units";
import { refreshCodeRepos, reindexCodeRepo, setCodeRepoExclusion, setCodeSearchBackend } from "./actions";
import { ConfirmDialog } from "@/components/Dialog";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Time } from "@/components/Time";

export const metadata = { title: "Code search" };

const STATUS = {
  queued: { tone: "neutral", label: "Queued" },
  indexing: { tone: "info", label: "Indexing" },
  ready: { tone: "ok", label: "Indexed" },
  failed: { tone: "bad", label: "Failed" },
} as const;

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

export default async function CodeSearchPage() {
  const readOnly = await denial("manage_tools");
  const me = await currentUser();
  const [[org], registered, own, known, teams, rules] = await Promise.all([
    db.select({ codeSearch: organizations.codeSearch }).from(organizations).where(eq(organizations.id, me.organizationId)),
    db.select({ name: mcpServers.name, enabled: mcpServers.enabled, unitId: mcpServers.unitId }).from(mcpServers).orderBy(asc(mcpServers.name)),
    ownership("manage_tools"),
    db.select().from(codeRepos).orderBy(asc(codeRepos.excluded), desc(codeRepos.fileCount), asc(codeRepos.repo)),
    loadTeamAccess(db),
    loadRepoRules(db),
  ]);
  // People who manage it see the whole index; anyone else the repositories their own runs find, not another business unit's (gustwork#412).
  const mine = readOnly ? usableRepos(known.map((r) => r.repo), teams, [...me.teams, ...(me.adminTeams ?? [])], rules) : null;
  const repos = mine ? known.filter((r) => mine.includes(r.repo)) : known;
  // Another business unit's servers stay out of sight, as on the Tools page (gustwork#419).
  const servers = registered.filter((s) => own.sees(s.unitId));
  const config = codeSearchConfig(org?.codeSearch);
  const [host, hosts] = await Promise.all([codeHost(), codeHosts()]);
  // Several code hosts (gustwork#212): each repository names the host it was found on, and links there.
  const several = hosts.length > 1;
  const hostOf = (stored: string | null) => {
    const kind = workspaceCodeHost(stored, host.kind);
    return hosts.find((h) => h.kind === kind || (isBitbucket(h.kind) && isBitbucket(kind))) ?? host;
  };
  // What reads the repositories: GitHub's App, GitLab's or Bitbucket's access token, or Azure DevOps' identity.
  const reader = several ? "credentials for each code host" : host.terms.credential;
  const indexed = repos.filter((r) => !r.excluded && r.commitSha);
  const total = indexed.reduce((n, r) => n + r.bytes, 0);
  const busy = repos.some((r) => !r.excluded && (r.status === "queued" || r.status === "indexing"));
  const mcp = config.backend === "mcp" ? config : undefined;
  const elsewhere = !!mcp && registered.some((s) => s.name === mcp.server) && !servers.some((s) => s.name === mcp.server);

  return (
    <div className="page page-read">
      <AutoRefresh active={busy} everyMs={5000} />
      <PageHeader
        title="Code search"
        description={`Agents search every repository the Gustwork ${reader} can read, not just the one they cloned${several ? `, on ${hosts.map((h) => h.terms.name).join(" and ")}` : ""}.`}
        actions={
          !readOnly && (
            <ActionForm action={refreshCodeRepos} success="Checking which repositories changed">
              <SubmitButton className="btn btn-md" pendingLabel="Checking…" title={`Re-read which repositories the ${reader} can reach and re-index those with new commits`}>
                <RefreshCw size={14} strokeWidth={2.25} /> Check for changes
              </SubmitButton>
            </ActionForm>
          )
        }
      />

      <section aria-labelledby="backend-title">
        <div className="section-head">
          <h2 id="backend-title" className="section-title">
            Backend
          </h2>
        </div>
        <ActionForm action={setCodeSearchBackend} success="Code search backend saved" inlineError keepValues className="stack" style={{ gap: 12, maxWidth: 640 }}>
          <label className="choice-row">
            <input type="radio" name="backend" value="builtin" defaultChecked={!mcp} disabled={!!readOnly} />
            <span>
              <strong>Gustwork&apos;s index</strong>
              <span className="muted">The default branch of each repository below, kept current on every push. Nothing else to run.</span>
            </span>
          </label>
          <label className="choice-row">
            <input type="radio" name="backend" value="mcp" defaultChecked={!!mcp} disabled={!!readOnly || registered.length === 0} />
            <span>
              <strong>A registered MCP server, such as Sourcegraph</strong>
              <span className="muted">
                {registered.length === 0 ? "Register it on the Tools page first. " : ""}Agents still call the tools {CODE_SEARCH_SERVER}, read_file and find_symbol; the gateway maps them to the server&apos;s own
                tools. If the server is removed, disabled or not open to a team, that team&apos;s runs use Gustwork&apos;s index.
              </span>
            </span>
          </label>
          {(servers.length > 0 || elsewhere) && (
            <div className="two-col" style={{ gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 12 }}>
              <label className="field">
                Server
                <select name="server" className="select" defaultValue={elsewhere ? "" : (mcp?.server ?? servers[0]!.name)} disabled={!!readOnly}>
                  {elsewhere && <option value="">Another business unit&apos;s server</option>}
                  {servers.map((s) => (
                    <option key={s.name} value={s.name}>
                      {s.name}
                      {s.enabled ? "" : " (disabled)"}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                Its search tool
                <input name="code_search" className="input code" placeholder="keyword_search" defaultValue={mcp?.tools.code_search ?? ""} disabled={!!readOnly} />
                <span className="hint">Offered to agents as {CODE_SEARCH_SERVER}.</span>
              </label>
              <label className="field">
                Its read-file tool
                <input name="read_file" className="input code" placeholder="read_file" defaultValue={mcp?.tools.read_file ?? ""} disabled={!!readOnly} />
                <span className="hint">Optional. Offered as read_file.</span>
              </label>
              <label className="field">
                Its definitions tool
                <input name="find_symbol" className="input code" placeholder="go_to_definition" defaultValue={mcp?.tools.find_symbol ?? ""} disabled={!!readOnly} />
                <span className="hint">Optional. Offered as find_symbol.</span>
              </label>
            </div>
          )}
          {!readOnly && (
            <div>
              <SubmitButton className="btn btn-md" pendingLabel="Saving…">
                Save backend
              </SubmitButton>
            </div>
          )}
        </ActionForm>
      </section>

      <section className="section" aria-labelledby="repos-title">
        <div className="section-head">
          <h2 id="repos-title" className="section-title">
            Repositories
          </h2>
          <span className="muted">
            {indexed.length} indexed, {size(total)} in total
          </span>
        </div>
        {known.length === 0 ? (
          <div className="empty">
            <strong>No repositories yet</strong>
            <p>
              {host.kind === "gitlab" ? (
                "The worker indexes every project the GitLab token is a member of, within a few minutes of starting."
              ) : host.kind === "bitbucket" || host.kind === "bitbucket-dc" ? (
                "The worker indexes every repository the Bitbucket token can reach, within a few minutes of starting."
              ) : host.kind === "azure-devops" ? (
                "The worker indexes every repository of the organization that Gustwork's Azure DevOps identity can read, within a few minutes of starting."
              ) : (
                <>
                  The worker indexes every repository the Gustwork GitHub App is installed on, within a few minutes of starting. With a personal <code>GITHUB_TOKEN</code> instead of the App, it
                  indexes only your workspaces&apos; repositories.
                </>
              )}
            </p>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Repository</th>
                  {several && <th>Code host</th>}
                  <th>Status</th>
                  <th>Indexed commit</th>
                  <th className="num">Files</th>
                  <th className="num">Size</th>
                  <th className="num">Indexed</th>
                  <th hidden={!!readOnly}>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {repos.map((r) => {
                  const on = hostOf(r.codeHost);
                  return (
                    <tr key={r.id}>
                      <td>
                        <a className="cell code" href={on.links.repo(r.repo)} target="_blank" rel="noreferrer">
                          {r.repo}
                        </a>
                        {r.notes && <div className="dim">{r.notes}</div>}
                        {r.status === "failed" && r.error && <div className="dim">{r.error}</div>}
                      </td>
                      {several && <td className="dim">{on.terms.name}</td>}
                      <td style={{ width: 110 }}>{r.excluded ? <Badge tone="neutral">Excluded</Badge> : <Badge tone={STATUS[r.status].tone}>{STATUS[r.status].label}</Badge>}</td>
                      <td className="code dim">
                        {r.commitSha ? (
                          <a href={on.links.commit(r.repo, r.commitSha)} target="_blank" rel="noreferrer">
                            {r.defaultBranch}@{r.commitSha.slice(0, 7)}
                          </a>
                        ) : (
                          r.defaultBranch
                        )}
                      </td>
                      <td className="num">{r.excluded ? "" : r.fileCount.toLocaleString("en-US")}</td>
                      <td className="num">{r.excluded ? "" : size(r.bytes)}</td>
                      <td className="num dim">{r.indexedAt ? <Time date={r.indexedAt} /> : "Never"}</td>
                      <td className="row-actions" hidden={!!readOnly}>
                        <div className="row end">
                          {!r.excluded && (
                            <ActionForm action={reindexCodeRepo.bind(null, r.id)} success={`Re-indexing ${r.repo}`}>
                              <SubmitButton className="btn btn-ghost" disabled={r.status === "indexing" || r.status === "queued"}>
                                Re-index
                              </SubmitButton>
                            </ActionForm>
                          )}
                          {r.excluded ? (
                            <ActionForm action={setCodeRepoExclusion.bind(null, r.id, false)} success={`${r.repo} will be indexed again`}>
                              <SubmitButton className="btn btn-ghost" title="Index it again and let agents find it">
                                Include
                              </SubmitButton>
                            </ActionForm>
                          ) : (
                            <ConfirmDialog
                              trigger="Exclude"
                              triggerClassName="btn btn-ghost"
                              title={`Exclude ${r.repo} from code search?`}
                              consequences={
                                <p>
                                  Its index is deleted, and agents can no longer find or read <code>{r.repo}</code> through code search. Include it again to rebuild the index.
                                </p>
                              }
                              confirmLabel="Exclude repository"
                              pendingLabel="Excluding…"
                              successMessage={`${r.repo} excluded`}
                              action={setCodeRepoExclusion.bind(null, r.id, true)}
                            />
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
        {repos.length < known.length && <p className="table-foot">Repositories your teams can&rsquo;t use aren&rsquo;t listed.</p>}
        <p className="table-foot">
          Only repositories the {reader} can read are ever indexed or searched; one it loses access to leaves the index at the next check. Files over 512 KB, binaries, lockfiles and folders such
          as node_modules and vendor are skipped.
        </p>
      </section>
    </div>
  );
}
