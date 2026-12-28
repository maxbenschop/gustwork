import { apiTokens, slackChannels, workspaces } from "@gustwork/db";
import { createAppUrl, SHIP_REACTION, SLACK_SCOPES, START_REACTION } from "@gustwork/slack";
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import { Plus } from "lucide-react";
import { IssueTrackers } from "./IssueTrackers";
import { mapSlackChannel, revokeApiToken, unmapSlackChannel } from "./actions";
import { ConfirmDialog, FormDialog } from "@/components/Dialog";
import { PageHeader } from "@/components/PageHeader";
import { inVisibleWorkspaces } from "@/lib/access";
import { currentUser, denial, organization } from "@/lib/auth";
import { baseUrl } from "@/lib/api";
import { db } from "@/lib/db";
import { slackConfig } from "@/lib/slack";
import { Time } from "@/components/Time";
import { accessLabel, tokenExpired } from "@/lib/token-scopes";

export const metadata = { title: "Integrations" };

export default async function IntegrationsPage() {
  const readOnly = await denial("manage_workspaces");
  const me = await currentUser();
  const connected = !!slackConfig();
  const base = await baseUrl();
  // Channels and workspaces of other teams stay out of it: only whoever maps them sees every one (gustwork#412).
  const visible = await inVisibleWorkspaces(workspaces.id);
  const [channels, allWorkspaces, tokenRows, org] = await Promise.all([
    db.select({ ch: slackChannels, ws: { name: workspaces.name } }).from(slackChannels).innerJoin(workspaces, eq(slackChannels.workspaceId, workspaces.id)).where(visible).orderBy(asc(slackChannels.name)),
    db.select({ id: workspaces.id, name: workspaces.name }).from(workspaces).where(visible).orderBy(asc(workspaces.name)),
    db.select().from(apiTokens).where(and(eq(apiTokens.userId, me.id), isNull(apiTokens.revokedAt))).orderBy(desc(apiTokens.createdAt)),
    organization(),
  ]);
  const legacyUntil = org.legacyTokensUntil;
  const tokens = tokenRows.filter((t) => !tokenExpired(t, legacyUntil));

  const mapDialog = (
    <FormDialog
      trigger={
        <>
          <Plus size={14} strokeWidth={2.5} /> Map channel
        </>
      }
      title="Map a Slack channel"
      description="Sessions started in this channel run in the workspace you pick. Invite Gustwork to the channel first: /invite @Gustwork."
      unavailable={readOnly ?? (allWorkspaces.length ? null : "Create a workspace first.")}
      submitLabel="Map channel"
      pendingLabel="Mapping…"
      successMessage="Channel mapped"
      action={mapSlackChannel}
    >
      <label className="field">
        Channel name
        <input name="name" className="input code" placeholder="payments-oncall" />
      </label>
      <label className="field">
        Channel ID
        <input name="channelId" className="input code" placeholder="C0123ABCD" required />
        <span className="hint">In Slack, click the channel name; the ID is at the bottom of the About tab.</span>
      </label>
      <label className="field">
        Workspace
        <select name="workspaceId" className="select" required>
          {allWorkspaces.map((w) => (
            <option key={w.id} value={w.id}>
              {w.name}
            </option>
          ))}
        </select>
      </label>
      <fieldset className="field">
        <legend>A mention or :{START_REACTION}: starts</legend>
        <label className="check">
          <input type="radio" name="defaultMode" value="plan" defaultChecked /> Plan first
        </label>
        <label className="check">
          <input type="radio" name="defaultMode" value="implement" /> Implement
        </label>
      </fieldset>
    </FormDialog>
  );

  return (
    <div className="page page-read">
      <PageHeader title="Integrations" description="Start and follow work from Slack, Linear, Jira and the terminal." />

      <section>
        <div className="section-head">
          <div className="grow">
            <h2 className="section-title">Slack</h2>
            <p className="section-desc">
              {connected ? "Connected. Mention @Gustwork in a thread, or react with :" + START_REACTION + ": to plan first or :" + SHIP_REACTION + ": to implement." : "Slack isn't connected. Connect it to start sessions from threads."}
            </p>
          </div>
          {connected && mapDialog}
        </div>

        {!connected && (
          <>
            <div className="row" style={{ marginBottom: 12 }}>
              <a className="btn btn-primary" href={createAppUrl(base)} target="_blank" rel="noreferrer">
                Create Slack app from manifest
              </a>
              <span className="muted">Opens api.slack.com with Gustwork&apos;s URLs and scopes filled in.</span>
            </div>
            <ol className="instructions">
              <li>Install the app to your Slack workspace.</li>
              <li>
                Copy the <strong>Bot User OAuth Token</strong> and the <strong>Signing Secret</strong> into <span className="code">GUSTWORK_SLACK_BOT_TOKEN</span> and{" "}
                <span className="code">GUSTWORK_SLACK_SIGNING_SECRET</span> on the web app and the worker, and restart both. Slack notifications use the same token.
              </li>
              <li>
                Add custom emoji named <span className="code">:{START_REACTION}:</span> and <span className="code">:{SHIP_REACTION}:</span> if you want to start sessions with a reaction.
              </li>
              <li>Come back here and map channels to workspaces. People are matched to Gustwork by their Slack email.</li>
            </ol>
            <p className="faint" style={{ marginTop: 12 }}>
              Scopes: <span className="code">{SLACK_SCOPES.join(", ")}</span>
            </p>
          </>
        )}

        {connected &&
          (channels.length === 0 ? (
            <div className="empty">
              <strong>{visible ? "No channels are mapped to your workspaces." : "No channels mapped yet."}</strong>
              <p>Mentions in unmapped channels need workspace=&lt;name&gt;.</p>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Channel</th>
                    <th>Workspace</th>
                    <th>Default</th>
                    <th>Reaction</th>
                    <th hidden={!!readOnly}>
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {channels.map(({ ch, ws }) => (
                    <tr key={ch.channelId}>
                      <td className="code strong">
                        #{ch.name} <span className="faint">{ch.channelId}</span>
                      </td>
                      <td>{ws.name}</td>
                      <td>{ch.defaultMode === "implement" ? "Implement" : "Plan first"}</td>
                      <td className="code">
                        :{START_REACTION}: {ch.defaultMode === "implement" ? "implements" : "plans first"}, :{SHIP_REACTION}: implements
                      </td>
                      <td className="row-actions" hidden={!!readOnly}>
                        <ConfirmDialog
                          trigger={
                            <>
                              Unmap<span className="sr-only"> #{ch.name}</span>
                            </>
                          }
                          triggerClassName="btn btn-ghost btn-danger-quiet"
                          title={`Unmap #${ch.name}?`}
                          consequences={
                            <p>
                              Mentions and reactions in #{ch.name} no longer start sessions in {ws.name} on their own; people there have to add workspace=&lt;name&gt;. You can map the channel again at any
                              time.
                            </p>
                          }
                          confirmLabel="Unmap channel"
                          pendingLabel="Unmapping…"
                          successMessage={`#${ch.name} unmapped`}
                          action={unmapSlackChannel.bind(null, ch.channelId)}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
      </section>

      <IssueTrackers readOnly={readOnly} base={base} />

      <section className="section">
        <div className="section-head">
          <div className="grow">
            <h2 className="section-title">Command line</h2>
            <p className="section-desc">
              Install with <span className="code">pnpm --filter @gustwork/cli link --global</span>, then run <span className="code">gustwork login --url {base}</span>.
            </p>
          </div>
        </div>
        {tokens.length === 0 ? (
          <p className="muted">You haven't signed in the CLI yet.</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Your CLI sign-ins</th>
                  <th>Access</th>
                  <th>Created</th>
                  <th>Last used</th>
                  <th>Expires</th>
                  <th>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {tokens.map((t) => (
                  <tr key={t.id}>
                    <td className="code">{t.name}</td>
                    <td>{accessLabel(t.scopes)}</td>
                    <td className="muted">
                      <Time date={t.createdAt} />
                    </td>
                    <td className="muted">{t.lastUsedAt ? <Time date={t.lastUsedAt} /> : "Never"}</td>
                    <td className="muted">{t.expiresAt ?? legacyUntil ? <Time date={t.expiresAt ?? legacyUntil} mode="date" /> : "No expiry"}</td>
                    <td className="row-actions">
                      <ConfirmDialog
                        trigger={
                          <>
                            Sign out<span className="sr-only"> {t.name}</span>
                          </>
                        }
                        triggerClassName="btn btn-ghost btn-danger-quiet"
                        title={`Sign out ${t.name}?`}
                        consequences={
                          <p>
                            The CLI signed in as {t.name} stops working at once. Run <code>gustwork login</code> there to sign in again.
                          </p>
                        }
                        confirmLabel="Sign out"
                        pendingLabel="Signing out…"
                        successMessage={`${t.name} signed out`}
                        action={revokeApiToken.bind(null, t.id)}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
