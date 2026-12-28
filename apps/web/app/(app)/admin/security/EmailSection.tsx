import { SMTP_SECURITY, smtpSummary, type EffectiveSmtp } from "@gustwork/core";
import type { smtpSettings } from "@gustwork/db";
import { ConfirmDialog, FormDialog } from "@/components/Dialog";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Badge } from "@/components/StatusPill";
import { Time } from "@/components/Time";
import { removeEmailSettings, saveEmailSettings, sendTestEmail } from "./actions";

type Row = typeof smtpSettings.$inferSelect;

/**
 * Admin → Security, Email (gustwork#235): the mail server for sign-in links, invites and
 * notifications. The environment's GUSTWORK_SMTP_URL wins and is shown read-only; otherwise the
 * owner saves one here and sends a test email to themselves.
 */
export function EmailSection({ env, row, readOnly, toLog, me }: { env: EffectiveSmtp | null; row: Row | null; readOnly: string | null; toLog: boolean; me: string }) {
  const fromEnv = env?.source === "env";
  const lockedReason = readOnly ?? (fromEnv ? "Set by the server's environment (GUSTWORK_SMTP_URL)." : null);

  const form = (
    <FormDialog
      trigger={row ? "Edit" : "Set up email"}
      triggerClassName={row ? "btn btn-ghost" : "btn btn-md"}
      unavailable={lockedReason}
      title={row ? "Edit email settings" : "Set up email"}
      description="The mail server Gustwork sends sign-in links, invites and notifications through. Your email provider's SMTP settings page lists these values."
      submitLabel="Save"
      pendingLabel="Saving…"
      successMessage="Email settings saved. Send a test email to check them."
      action={saveEmailSettings}
    >
      <label className="field">
        Server
        <input name="host" className="input code" placeholder="smtp.example.com" defaultValue={row?.host} autoComplete="off" spellCheck={false} />
      </label>
      <div className="row" style={{ gap: 12, alignItems: "flex-start", flexWrap: "wrap" }}>
        <label className="field" style={{ flex: "1 1 220px" }}>
          Security
          <select name="security" className="select" defaultValue={row?.security ?? "starttls"}>
            {SMTP_SECURITY.map((s) => (
              <option key={s} value={s}>
                {s === "starttls" ? "STARTTLS (usually port 587)" : s === "tls" ? "TLS (usually port 465)" : "None (a relay on a trusted network)"}
              </option>
            ))}
          </select>
        </label>
        <label className="field" style={{ flex: "0 1 120px" }}>
          Port
          <input name="port" className="input code" inputMode="numeric" placeholder="587" defaultValue={row?.port} />
        </label>
      </div>
      <span className="hint">Leave the port empty to use the usual one for the security you chose.</span>
      <label className="field">
        User name
        <input name="username" className="input code" defaultValue={row?.username ?? ""} autoComplete="off" spellCheck={false} />
        <span className="hint">Leave empty if the server takes mail without signing in.</span>
      </label>
      <label className="field">
        Password
        <input name="password" type="password" className="input" autoComplete="new-password" placeholder={row?.passwordEnc ? "Unchanged" : undefined} />
        <span className="hint">
          Encrypted like model provider keys; it can&apos;t be viewed again. {row?.passwordEnc ? "Leave empty to keep the saved one, unless you change the user name. " : ""}A secret reference (vault://…) works too, where this install allows them.
        </span>
      </label>
      <label className="field">
        From
        <input name="from" className="input" placeholder="Gustwork <gustwork@acme.com>" defaultValue={row?.fromAddress} required />
        <span className="hint">The sender people see. Your mail server must be allowed to send as this address.</span>
      </label>
      <details>
        <summary>Or paste an SMTP URL</summary>
        <label className="field">
          SMTP URL
          <input name="url" type="password" className="input code" placeholder="smtps://user:password@smtp.example.com:465" autoComplete="off" />
          <span className="hint">Replaces the server, security, port, user name and password above.</span>
        </label>
      </details>
    </FormDialog>
  );


  const current = env?.settings;
  return (
    <section className="section" aria-labelledby="email-title">
      <div className="section-head">
        <h2 id="email-title" className="section-title">
          Email
        </h2>
        {!row && !fromEnv && form}
      </div>
      {!current ? (
        <p className="muted">
          No mail server yet. {toLog ? "In development, sign-in links are printed to the server log. " : ""}Until you set one up, people sign in with single sign-on, a passkey or a link from you, invites are links you copy, and notifications stay in the inbox.
        </p>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Server</th>
                <th scope="col">From</th>
                <th scope="col">Status</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td className="code">{current.host ? smtpSummary(current) : "GUSTWORK_SMTP_URL isn't a valid SMTP URL"}</td>
                <td className="truncate" style={{ maxWidth: 240 }} title={current.from}>
                  {current.from}
                </td>
                <td>
                  {fromEnv ? (
                    <Badge tone="info">Set by the server&apos;s environment</Badge>
                  ) : row?.failingSince ? (
                    <Badge tone="bad">
                      Failing since <Time date={row.failingSince} />
                    </Badge>
                  ) : row?.testedAt ? (
                    <Badge tone="ok">
                      Tested <Time date={row.testedAt} />
                    </Badge>
                  ) : (
                    <Badge tone="neutral">Not tested</Badge>
                  )}
                </td>
                <td className="row-actions">
                  {readOnly || fromEnv ? null : (
                    <div className="row end">
                      {row && !fromEnv && form}
                      {row && !fromEnv && (
                        <ConfirmDialog
                          trigger="Remove"
                          triggerClassName="btn btn-ghost btn-danger-quiet"
                          title="Remove the email settings?"
                          consequences={
                            <p>
                              Gustwork stops sending email: people sign in with single sign-on, a passkey or a link from you, invites become links you copy, and notifications stay in the inbox. The saved password is deleted.
                            </p>
                          }
                          confirmLabel="Remove settings"
                          pendingLabel="Removing…"
                          successMessage="Email settings removed"
                          action={removeEmailSettings}
                        />
                      )}
                    </div>
                  )}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      )}
      {row?.failingSince && row.lastError && !fromEnv && (
        <p className="form-error" role="alert">
          Notifications couldn&apos;t be emailed. The mail server said: {row.lastError}
        </p>
      )}
      {/* Below the table, not among the row's actions: the mail server's answer to a failed test is
          often long, and here it gets the section's full width (and is reachable at 320px). */}
      {current && !readOnly && (
        <ActionForm action={sendTestEmail} success={`Test email sent to ${me}. Check your inbox.`} inlineError className="stack" style={{ gap: 8, marginTop: 12, justifyItems: "start" }}>
          <SubmitButton className="btn btn-md" pendingLabel="Sending…">
            Send test email
          </SubmitButton>
        </ActionForm>
      )}
      <p className="table-foot">
        {fromEnv ? (
          <>
            GUSTWORK_SMTP_URL in the server&apos;s environment sets email for this install and wins over this form. To manage email here instead, remove it and GUSTWORK_EMAIL_FROM, and restart Gustwork.
          </>
        ) : (
          <>Used for sign-in links, invites and notifications. Changes apply at once.</>
        )}
        {current && !readOnly ? <> The test email goes to you, {me}.</> : null}
      </p>
    </section>
  );
}
