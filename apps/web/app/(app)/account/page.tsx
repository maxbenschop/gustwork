import { describeDevice, listPasskeys, listSessions } from "@gustwork/auth";
import { users } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { ConfirmDialog, FormDialog } from "@/components/Dialog";
import { ActionForm } from "@/components/forms";
import { PageHeader } from "@/components/PageHeader";
import { Badge } from "@/components/StatusPill";
import { Time } from "@/components/Time";
import { currentSession, organization } from "@/lib/auth";
import { db } from "@/lib/db";
import { emailSignInAvailable } from "@/lib/sign-in";
import { accountChoices, githubLinkAvailable } from "@/lib/sign-in-options";
import { ago } from "@/lib/time";
import { removeMyPasskey, renameMyPasskey, signOutOtherSessions, signOutSession, unlinkGitHub } from "./actions";
import { AddPasskey } from "@/components/auth/AddPasskey";

/** What came back from GitHub after "Link GitHub" (?github=…). */
const GITHUB_RESULT: Record<string, { tone: "ok" | "bad"; text: string }> = {
  linked: { tone: "ok", text: "GitHub linked. You can sign in with GitHub from now on." },
  // While single sign-on is required: the link only says whose comments and labels on GitHub are yours.
  "linked-sso": { tone: "ok", text: "GitHub linked." },
  taken: { tone: "bad", text: "Another member already linked that GitHub account. Sign in to GitHub as yourself and try again." },
  failed: { tone: "bad", text: "GitHub didn't confirm your account. Try again." },
  cancelled: { tone: "bad", text: "Linking was cancelled on GitHub. Nothing changed." },
  unavailable: { tone: "bad", text: "Signing in with GitHub isn't available on this Gustwork." },
};

export const metadata = { title: "Your account" };

export default async function AccountPage({ searchParams }: { searchParams: Promise<{ github?: string }> }) {
  const [session, org, { github: githubResult }] = await Promise.all([currentSession(), organization(), searchParams]);
  const [[me], sessions, keys] = await Promise.all([db.select().from(users).where(eq(users.id, session.userId)), listSessions(db, session.userId), listPasskeys(db, session.userId)]);
  const others = sessions.filter((s) => s.id !== session.sessionId);
  const [choices, canLink, emailOn] = await Promise.all([accountChoices(org), githubLinkAvailable(org), emailSignInAvailable()]);
  const linked = GITHUB_RESULT[githubResult === "linked" && !choices.github ? "linked-sso" : (githubResult ?? "")];

  return (
    <div className="page">
      <PageHeader
        title="Your account"
        actions={
          others.length > 0 && (
            <ConfirmDialog
              trigger="Sign out of other sessions"
              title="Sign out of other sessions?"
              consequences={
                <p>
                  {others.length === 1 ? "The other browser signed in as you is" : `The ${others.length} other browsers signed in as you are`} signed out right away and must sign in again. This browser stays signed in.
                </p>
              }
              confirmLabel="Sign out of other sessions"
              pendingLabel="Signing out…"
              successMessage="Signed out of other sessions"
              action={signOutOtherSessions}
            />
          )
        }
      />
      <dl className="summary">
        <div>
          <dt>Name</dt>
          <dd>{me!.name}</dd>
        </div>
        <div>
          <dt>Email</dt>
          <dd>{me!.email}</dd>
        </div>
      </dl>
      {choices.passkey && (
        <section className="section" aria-labelledby="passkeys-title">
          <div className="section-head">
            <div>
              <h2 id="passkeys-title" className="section-title">
                Passkeys
              </h2>
              <p className="section-desc">Sign in with your fingerprint, face or device PIN. Add one on each computer you use, or use your phone.</p>
            </div>
            {keys.length > 0 && <AddPasskey />}
          </div>
          {keys.length === 0 ? (
            <div className="empty">
              <p>
                <strong>No passkeys yet.</strong> Without one you sign in {emailOn ? "with a link sent to your email" : "with a link the owner makes on the server"} each time your session ends.
              </p>
              <AddPasskey primary />
            </div>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col" className="grow">Name</th>
                    <th scope="col">Added</th>
                    <th scope="col" className="when">Last used</th>
                    <th scope="col">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {keys.map((k) => (
                    <tr key={k.id}>
                      <td className="strong grow">
                        {k.name} {k.backedUp && <Badge tone="neutral">Synced</Badge>}
                      </td>
                      <td>
                        <Time date={k.createdAt} />
                      </td>
                      <td className="when">{k.lastUsedAt ? <Time date={k.lastUsedAt} /> : "Never"}</td>
                      <td className="row-actions">
                        <div className="row end">
                          <FormDialog
                            trigger="Rename"
                            triggerClassName="btn"
                            title="Rename passkey"
                            submitLabel="Save"
                            pendingLabel="Saving…"
                            successMessage="Passkey renamed"
                            action={renameMyPasskey.bind(null, k.id)}
                          >
                            <label className="field">
                              Name
                              <input name="name" className="input" defaultValue={k.name} maxLength={60} required />
                              <span className="hint">So you can tell your passkeys apart, like &quot;Work laptop&quot; or &quot;Phone&quot;.</span>
                            </label>
                          </FormDialog>
                          <ConfirmDialog
                            trigger="Remove"
                            triggerClassName="btn"
                            title={`Remove ${k.name}?`}
                            consequences={
                              <p>
                                You can&apos;t sign in with this passkey any more. Browsers it already signed in stay signed in; use &quot;Sign out of other sessions&quot; for a lost device.
                                {keys.length === 1 && " It is your only passkey."}
                              </p>
                            }
                            confirmLabel="Remove passkey"
                            pendingLabel="Removing…"
                            successMessage="Passkey removed"
                            action={removeMyPasskey.bind(null, k.id)}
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
      )}
      {canLink && (
        <section className="section" aria-labelledby="github-title">
          <div className="section-head">
            <div>
              <h2 id="github-title" className="section-title">
                GitHub
              </h2>
              <p className="section-desc">
                {choices.github ? "Link your GitHub account to sign in with GitHub, and" : "Link your GitHub account"} so Gustwork knows which labels and <span className="code">/gustwork</span> comments on GitHub are
                yours. Some workspaces only start work for people with a linked account. Gustwork checks who you are on GitHub and keeps no GitHub token.
              </p>
            </div>
          </div>
          {linked && (
            <p className={linked.tone === "ok" ? "form-note" : "form-error"} role={linked.tone === "ok" ? "status" : "alert"}>
              {linked.text}
            </p>
          )}
          {me!.githubUserId ? (
            <div className="row between">
              <p>
                Linked to <strong>{me!.githubLogin ? `@${me!.githubLogin}` : `GitHub user ${me!.githubUserId}`}</strong>.
              </p>
              <ActionForm action={unlinkGitHub} success="GitHub unlinked">
                <button className="btn">Unlink</button>
              </ActionForm>
            </div>
          ) : (
            // A plain form post: the browser leaves for GitHub.
            <form method="post" action="/account/github/link">
              <button className="btn btn-md">Link GitHub</button>
            </form>
          )}
        </section>
      )}
      <section className="section" aria-labelledby="sessions-title">
        <div className="section-head">
          <div>
            <h2 id="sessions-title" className="section-title">
              Sessions
            </h2>
            <p className="section-desc">Browsers signed in as you. Sign out any you don&apos;t recognise, or all others if you lost a device.</p>
          </div>
        </div>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col" className="grow">Device</th>
                <th scope="col">IP address</th>
                <th scope="col">Signed in</th>
                <th scope="col" className="when">Last active</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {sessions.map((s) => (
                <tr key={s.id}>
                  <td className="strong grow">
                    {describeDevice(s.userAgent)} {s.id === session.sessionId && <Badge tone="info">This device</Badge>}
                  </td>
                  <td className="code">{s.ip ?? "Unknown"}</td>
                  <td>
                    <Time date={s.createdAt} />
                  </td>
                  <td className="when">{s.id === session.sessionId ? "Now" : <Time date={s.lastActiveAt} />}</td>
                  <td className="row-actions">
                    {s.id !== session.sessionId && (
                      <div className="row end">
                        <ActionForm action={signOutSession.bind(null, s.id)} success="Session signed out">
                          <button className="btn" aria-label={`Sign out ${describeDevice(s.userAgent)}, last active ${ago(s.lastActiveAt)}`}>
                            Sign out
                          </button>
                        </ActionForm>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {others.length === 0 && <p className="table-foot">Only this device is signed in.</p>}
      </section>
    </div>
  );
}
