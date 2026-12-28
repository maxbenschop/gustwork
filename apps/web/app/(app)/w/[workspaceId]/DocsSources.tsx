import { DOC_SOURCE_LABELS, DOCS_ERROR_FIXES, docSourceWhere, type DocSourceKind } from "@gustwork/core";
import { docSources, users } from "@gustwork/db";
import { MANAGE_ACCESS_URLS, type OAuthDocKind } from "@gustwork/docs-connectors/oauth";
import { asc, eq } from "drizzle-orm";
import { CircleAlert } from "lucide-react";
import { cookies } from "next/headers";
import { connectDocsSource, connectOAuthDocsSource, disconnectDocsSource, reconnectDocsSource, resyncDocsSource } from "@/app/actions";
import { AutoRefresh } from "@/components/AutoRefresh";
import { ConfirmDialog, FormDialog } from "@/components/Dialog";
import { ActionForm } from "@/components/forms";
import { SourceIcon } from "@/components/SourceIcon";
import { Badge } from "@/components/StatusPill";
import { Time } from "@/components/Time";
import { db } from "@/lib/db";
import { DOCS_ERROR_COOKIE, docsOAuthApp } from "@/lib/docs-oauth";

const STATUS = {
  syncing: { tone: "info", label: "Indexing" },
  ready: { tone: "ok", label: "Ready" },
  failed: { tone: "bad", label: "Failed" },
} as const;

const SNIPPETS =
  "Everyone who can open this workspace can ask about what you index and see snippets of it in answers and plans, even if they can't open the source themselves. Only connect what all of them may read.";

const isOAuth = (kind: DocSourceKind): kind is OAuthDocKind => kind !== "github";

/** The workspace's Docs tab: knowledge sources the research and plan agents read and cite. */
export async function DocsSources({ workspaceId, denied: readOnly, connectFailed }: { workspaceId: string; denied: string | null; connectFailed?: boolean }) {
  const rows = await db
    .select({ source: docSources, connectedBy: users.name })
    .from(docSources)
    .leftJoin(users, eq(docSources.connectedBy, users.id))
    .where(eq(docSources.workspaceId, workspaceId))
    .orderBy(asc(docSources.createdAt));
  // Set by the OAuth callback (api/docs/oauth/callback) when connecting failed.
  const connectError = connectFailed ? (await cookies()).get(DOCS_ERROR_COOKIE)?.value : undefined;
  const unavailable = (kind: OAuthDocKind) => {
    const setup = docsOAuthApp(kind);
    return readOnly ?? ("missing" in setup ? setup.missing : null);
  };

  const connect = (
    <span className="row" style={{ flexWrap: "wrap" }}>
      <FormDialog
        trigger={
          <>
            <SourceIcon kind="notion" /> Notion
          </>
        }
        triggerClassName="btn btn-md"
        title="Connect Notion"
        description={
          <>
            Notion asks which pages and databases to share with Gustwork; subpages and database rows come with them. Gustwork reads them with your access, read-only, and keeps the index up to date. {SNIPPETS}
          </>
        }
        unavailable={unavailable("notion")}
        submitLabel="Continue to Notion"
        action={connectOAuthDocsSource.bind(null, workspaceId, "notion")}
      >
        <NameField placeholder="Product wiki" />
      </FormDialog>
      <FormDialog
        trigger={
          <>
            <SourceIcon kind="confluence" /> Confluence
          </>
        }
        triggerClassName="btn btn-md"
        title="Connect Confluence"
        description={
          <>
            Gustwork indexes the current pages of the spaces you name that your Atlassian account can read, keeping each page&apos;s place in the tree. {SNIPPETS}
          </>
        }
        unavailable={unavailable("confluence")}
        submitLabel="Continue to Atlassian"
        action={connectOAuthDocsSource.bind(null, workspaceId, "confluence")}
      >
        <label className="field">
          Space keys
          <input name="spaces" className="input code" placeholder="ENG, OPS" required />
          <span className="hint">In Confluence, Space settings shows the key. Separate several with commas.</span>
        </label>
        <label className="field">
          Site
          <input name="site" className="input code" placeholder="https://acme.atlassian.net" />
          <span className="hint">Only needed when your account can reach more than one Confluence site.</span>
        </label>
        <NameField placeholder="Engineering wiki" />
      </FormDialog>
      <FormDialog
        trigger={
          <>
            <SourceIcon kind="gdrive" /> Google Drive
          </>
        }
        triggerClassName="btn btn-md"
        title="Connect Google Drive"
        description={
          <>
            Gustwork indexes Google Docs (as Markdown), Slides and PDFs (as text) and Markdown and text files in these folders and their subfolders that your Google account can open. {SNIPPETS}
          </>
        }
        unavailable={unavailable("gdrive")}
        submitLabel="Continue to Google"
        action={connectOAuthDocsSource.bind(null, workspaceId, "gdrive")}
      >
        <label className="field">
          Folders or shared drives
          <textarea name="folders" className="input code" rows={3} placeholder="https://drive.google.com/drive/folders/1AbC..." required />
          <span className="hint">Paste a link to each folder or shared drive, one per line.</span>
        </label>
        <NameField placeholder="Design docs" />
      </FormDialog>
      <FormDialog
        trigger={
          <>
            <SourceIcon kind="github" /> GitHub folder
          </>
        }
        triggerClassName="btn btn-md"
        title="Connect a docs folder"
        description={`A folder of Markdown or text files in a GitHub repository the Gustwork GitHub App is installed on: design docs, runbooks, decisions. ${SNIPPETS}`}
        unavailable={readOnly}
        submitLabel="Connect and index"
        pendingLabel="Connecting…"
        successMessage="Docs folder connected. Indexing has started."
        action={connectDocsSource.bind(null, workspaceId)}
      >
        <label className="field">
          Repository
          <input name="repo" className="input code" placeholder="acme/handbook" required />
        </label>
        <label className="field">
          Folder
          <input name="path" className="input code" placeholder="docs/adr" />
          <span className="hint">Leave empty to index every Markdown and text file in the repository.</span>
        </label>
        <label className="field">
          Branch
          <input name="ref" className="input code" placeholder="main" />
        </label>
        <NameField placeholder="Engineering handbook" />
      </FormDialog>
    </span>
  );

  return (
    <>
      <AutoRefresh active={rows.some((r) => r.source.status === "syncing")} />
      {connectError && (
        <div className="banner" data-tone="bad" role="alert">
          <CircleAlert size={18} />
          <div>
            <strong>Couldn&apos;t connect the docs source</strong>
            {connectError}
          </div>
        </div>
      )}
      <p className="muted" style={{ maxWidth: "80ch" }}>
        Research and plan runs search these sources, read the best matching pages and cite them. Plans list the docs they relied on. Sources are re-indexed regularly; only pages that changed are read again.
      </p>
      {rows.length === 0 ? (
        <div className="empty">
          <strong>No docs connected</strong>
          <p>The agent only sees this repository. Connect Notion, Confluence, Google Drive or a docs folder so it can read design docs, runbooks and decisions too.</p>
          {connect}
        </div>
      ) : (
        <>
          <div className="row" style={{ margin: "16px 0 12px", flexWrap: "wrap" }}>
            <span className="muted">Connect another source</span>
            {connect}
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Source</th>
                  <th>Status</th>
                  <th className="num">Pages</th>
                  <th className="num">Indexed</th>
                  <th hidden={!!readOnly}>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map(({ source: s, connectedBy }) => (
                  <tr key={s.id}>
                    <td style={{ whiteSpace: "normal", paddingTop: 8, paddingBottom: 8 }}>
                      <div className="row" style={{ fontWeight: 500, gap: 6, color: "var(--text)" }}>
                        <SourceIcon kind={s.kind} /> {s.name}
                      </div>
                      <div className="dim">
                        {DOC_SOURCE_LABELS[s.kind]}: <span className={s.kind === "github" ? "code" : undefined}>{docSourceWhere(s)}</span>
                      </div>
                      <div className="dim">
                        {s.scope ? `${s.scope} ` : ""}Connected by {connectedBy ?? "someone who has left"}.
                      </div>
                      {s.status === "failed" && s.error && (
                        <div className="error-text" style={{ marginTop: 4 }}>
                          {s.error} {DOCS_ERROR_FIXES[s.errorKind ?? "other"]}
                        </div>
                      )}
                    </td>
                    <td style={{ width: 110 }}>
                      <Badge tone={STATUS[s.status].tone}>{STATUS[s.status].label}</Badge>
                    </td>
                    <td className="num">{s.pageCount}</td>
                    <td className="num dim">{s.lastSyncedAt ? <Time date={s.lastSyncedAt} /> : "Never"}</td>
                    <td className="row-actions" hidden={!!readOnly}>
                      <span className="row end">
                        {isOAuth(s.kind) && (
                          <ActionForm action={reconnectDocsSource.bind(null, s.id)}>
                            <button
                              className={s.status === "failed" && (s.errorKind === "auth" || s.errorKind === "permission") ? "btn" : "btn btn-ghost"}
                              title={`Sign in to ${DOC_SOURCE_LABELS[s.kind]} again, keeping what was indexed`}
                            >
                              Reconnect
                            </button>
                          </ActionForm>
                        )}
                        <ActionForm action={resyncDocsSource.bind(null, s.id)} success={`Re-indexing ${s.name}`}>
                          <button className="btn btn-ghost" disabled={s.status === "syncing"}>
                            Re-index
                          </button>
                        </ActionForm>
                        <ConfirmDialog
                          trigger="Disconnect"
                          triggerClassName="btn btn-ghost"
                          title={`Disconnect ${s.name}?`}
                          consequences={
                            <>
                              <p>
                                This removes the source and everything indexed from it ({s.pageCount === 1 ? "1 page" : `${s.pageCount} pages`}). Research and plan runs in this workspace can no longer search or cite it.
                              </p>
                              <p>{afterDisconnect(s.kind)}</p>
                            </>
                          }
                          confirmLabel="Disconnect source"
                          pendingLabel="Disconnecting…"
                          successMessage={`${s.name} disconnected`}
                          action={disconnectDocsSource.bind(null, s.id)}
                        />
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </>
  );
}

function NameField({ placeholder }: { placeholder: string }) {
  return (
    <label className="field">
      Name
      <input name="name" className="input" placeholder={placeholder} />
      <span className="hint">Agents name the source when they cite it.</span>
    </label>
  );
}

/** What happens to Gustwork's access at the service, and what is left to do there. */
function afterDisconnect(kind: DocSourceKind): string {
  if (kind === "github") return "The repository itself is not touched. Connecting the folder again indexes it from the start.";
  if (kind === "confluence") return `Atlassian has no way for Gustwork to revoke its own access, so also remove Gustwork at ${MANAGE_ACCESS_URLS.confluence}.`;
  return `Gustwork's access to ${DOC_SOURCE_LABELS[kind]} is revoked. Connecting it again means signing in again and indexing from the start.`;
}
