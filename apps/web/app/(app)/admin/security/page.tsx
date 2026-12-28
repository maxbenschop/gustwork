import { randomUUID } from "node:crypto";
import { MAX_SESSION_DAYS, samlSp, verificationRecord } from "@gustwork/auth";
import { effectiveSmtp } from "@gustwork/core";
import { apiTokens, identityProviders, scimTokens, smtpSettings, verifiedDomains } from "@gustwork/db";
import { and, asc, count, desc, eq, isNull } from "drizzle-orm";
import { Plus } from "lucide-react";
import { cookies } from "next/headers";
import Link from "next/link";
import { CopyField } from "@/components/auth/CopyField";
import { ConfirmDialog, FormDialog } from "@/components/Dialog";
import { PageHeader } from "@/components/PageHeader";
import { Badge } from "@/components/StatusPill";
import { Unavailable } from "@/components/Unavailable";
import { currentUser, denial, organization } from "@/lib/auth";
import { db } from "@/lib/db";
import { secretsOverview } from "@/lib/secrets-overview";
import { baseUrl, mailToLog, oidcRedirectUri, SIGN_IN_ERROR_COOKIE, smtpConfigured } from "@/lib/sign-in";
import {
  addDomain,
  addOidcProvider,
  addSamlProvider,
  checkDomain,
  createScimToken,
  deleteOidcProvider,
  refreshSamlMetadata,
  removeDomain,
  revokeScimToken,
  setDeprovisionRuns,
  setGustworkUrl,
  setLegacyTokensUntil,
  setOidcProviderEnabled,
  setRequireSso,
  setSessionLength,
  setSessionMaxDays,
} from "./actions";
import { EmailSection } from "./EmailSection";
import { CheckDomainButton, NewScimToken } from "./SecurityControls";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Time } from "@/components/Time";

export const metadata = { title: "Security" };

const DAY_OPTIONS = [1, 3, 7, 14, 30].filter((d) => d <= MAX_SESSION_DAYS);

export default async function SecurityPage({ searchParams }: { searchParams: Promise<{ tested?: string }> }) {
  const [org, readOnly, { tested }, me] = await Promise.all([organization(), denial("manage_sign_in"), searchParams, currentUser()]);
  const [providers, base, testError, domains, tokens, secrets, [legacy], [smtpRow], emailOn, toLog] = await Promise.all([
    db.select().from(identityProviders).where(eq(identityProviders.organizationId, org.id)).orderBy(asc(identityProviders.createdAt)),
    baseUrl(org),
    (await cookies()).get(SIGN_IN_ERROR_COOKIE)?.value,
    db.select().from(verifiedDomains).where(eq(verifiedDomains.organizationId, org.id)).orderBy(asc(verifiedDomains.domain)),
    db
      .select({ id: scimTokens.id, name: scimTokens.name, provider: identityProviders.name, createdAt: scimTokens.createdAt, lastUsedAt: scimTokens.lastUsedAt })
      .from(scimTokens)
      .innerJoin(identityProviders, eq(identityProviders.id, scimTokens.providerId))
      .where(and(eq(scimTokens.organizationId, org.id), isNull(scimTokens.revokedAt)))
      .orderBy(desc(scimTokens.createdAt)),
    // The keys are the operator's to fix (`gustwork doctor` says how); the rest of the page still works without them.
    secretsOverview(org.id).catch(() => null),
    // CLI tokens made before tokens expired, still live.
    db.select({ n: count() }).from(apiTokens).where(and(isNull(apiTokens.revokedAt), isNull(apiTokens.expiresAt))),
    db.select().from(smtpSettings).where(eq(smtpSettings.organizationId, org.id)),
    smtpConfigured(),
    mailToLog(),
  ]);
  // What the Email section shows. The saved password is never read here: the environment's URL is parsed, the row shown as saved.
  const smtpShown = effectiveSmtp(process.env, smtpRow ? { host: smtpRow.host, port: smtpRow.port, security: smtpRow.security, username: smtpRow.username, password: null, from: smtpRow.fromAddress } : null);
  const enabledSso = providers.some((p) => p.enabled);
  // A SAML connection's ACS URL and entity ID name the provider, and the IdP needs them before it can give its metadata.
  const draftSamlId = randomUUID();
  const draftSp = samlSp(base, draftSamlId);
  const testedName = providers.find((p) => p.id === tested)?.name;
  const redirectUri = oidcRedirectUri(base);

  const setup = (
    <FormDialog
      trigger={
        <>
          <Plus size={14} strokeWidth={2.5} /> Set up OIDC
        </>
      }
      unavailable={readOnly}
      title="Set up single sign-on (OIDC)"
      description="Register Gustwork as a web application at your identity provider first, using this redirect URI."
      submitLabel="Save provider"
      pendingLabel="Saving…"
      successMessage="Saved. Run a test sign-in to enable it."
      action={addOidcProvider}
    >
      <div className="field">
        Redirect URI
        <CopyField value={redirectUri} label="Redirect URI" />
      </div>
      <label className="field">
        Name
        <input name="name" className="input" placeholder="Okta" required />
        <span className="hint">On the sign-in button: &quot;Continue with Okta&quot;.</span>
      </label>
      <label className="field">
        Issuer URL
        <input name="issuer" type="url" className="input code" placeholder="https://acme.okta.com" required />
        <span className="hint">Google: https://accounts.google.com. Keycloak: https://sso.acme.com/realms/acme. Entra ID: https://login.microsoftonline.com/&lt;tenant-id&gt;/v2.0, with the optional claims email and xms_edov turned on.</span>
      </label>
      <label className="field">
        Client ID
        <input name="clientId" className="input code" autoComplete="off" required />
      </label>
      <label className="field">
        Client secret
        <input name="clientSecret" type="password" className="input" autoComplete="off" />
        <span className="hint">Encrypted like model provider keys; it can&apos;t be viewed again.</span>
      </label>
      <p className="faint">It stays off until a test sign-in passes. Then you can enable it.</p>
    </FormDialog>
  );

  const samlSetup = (
    <FormDialog
      trigger={
        <>
          <Plus size={14} strokeWidth={2.5} /> Set up SAML
        </>
      }
      triggerClassName="btn btn-md"
      unavailable={readOnly}
      title="Set up single sign-on (SAML)"
      description="Create a SAML app at your identity provider with these two values first. Then give Gustwork the IdP's metadata."
      submitLabel="Save provider"
      pendingLabel="Saving…"
      successMessage="Saved. Run a test sign-in to enable it."
      action={addSamlProvider}
    >
      <input type="hidden" name="providerId" value={draftSamlId} />
      <div className="field">
        ACS URL (single sign-on URL, reply URL)
        <CopyField value={draftSp.acsUrl} label="ACS URL" />
      </div>
      <div className="field">
        Entity ID (audience URI, identifier)
        <CopyField value={draftSp.entityId} label="SP entity ID" />
        <span className="hint">Also Gustwork&apos;s SP metadata, for IdPs that import it.</span>
      </div>
      <label className="field">
        Name
        <input name="name" className="input" placeholder="Okta" required />
        <span className="hint">On the sign-in button: &quot;Continue with Okta&quot;.</span>
      </label>
      <label className="field">
        IdP metadata URL
        <input name="metadataUrl" type="url" className="input code" placeholder="https://acme.okta.com/app/exk.../sso/saml/metadata" />
        <span className="hint">Best: Gustwork can refresh it when the IdP rotates its certificate. Or paste the XML, or enter the values below.</span>
      </label>
      <label className="field">
        Or the metadata XML
        <textarea name="metadataXml" className="input code" rows={3} />
      </label>
      <details>
        <summary>Or enter the IdP&apos;s values by hand</summary>
        <label className="field">
          IdP entity ID (issuer)
          <input name="entityId" className="input code" />
        </label>
        <label className="field">
          IdP sign-in URL (SSO URL, HTTP-Redirect)
          <input name="ssoUrl" type="url" className="input code" />
        </label>
        <label className="field">
          Signing certificate
          <textarea name="cert" className="input code" rows={3} placeholder="-----BEGIN CERTIFICATE-----" />
        </label>
      </details>
      <details>
        <summary>Attributes</summary>
        <label className="field">
          Email attribute
          <input name="emailAttribute" className="input code" placeholder="email" />
          <span className="hint">Leave empty to use the NameID or the usual names (email, mail, Entra ID&apos;s emailaddress claim).</span>
        </label>
        <label className="field">
          Name attribute
          <input name="nameAttribute" className="input code" placeholder="displayName" />
        </label>
        <label className="field">
          Groups attribute
          <input name="groupsAttribute" className="input code" placeholder="groups" />
          <span className="hint">For group mappings. Entra ID: http://schemas.microsoft.com/ws/2008/06/identity/claims/groups</span>
        </label>
      </details>
      <label className="choice-row">
        <input type="checkbox" name="allowIdpInitiated" />
        <span>Allow sign-in started from the IdP&apos;s dashboard (IdP-initiated)</span>
      </label>
      <p className="faint">Assertions must be signed. It stays off until a test sign-in passes.</p>
    </FormDialog>
  );

  return (
    <div className="page page-read">
      <PageHeader
        title="Security"
        description="How people sign in to Gustwork, and for how long."
        actions={
          <div className="row" style={{ gap: 8 }}>
            {samlSetup}
            {setup}
          </div>
        }
      />
      {readOnly && <p className="form-note" style={{ marginBottom: 16 }}>{readOnly}</p>}
      {testError && (
        <p className="form-error" role="alert" style={{ marginBottom: 16 }}>
          Test sign-in failed. {testError}
        </p>
      )}
      {testedName && !testError && (
        <p className="form-note" role="status" style={{ marginBottom: 16 }}>
          Test sign-in with {testedName} passed. You can enable it now.
        </p>
      )}

      <section aria-labelledby="methods-title">
        <div className="section-head">
          <h2 id="methods-title" className="section-title">
            Sign-in methods
          </h2>
        </div>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Method</th>
                <th scope="col">Details</th>
                <th scope="col">Status</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td className="strong">Email link</td>
                <td className="muted">
                  {emailOn ? "A link and a 6-digit code, valid 15 minutes." : toLog ? "Development: links are printed to the server log." : (
                    <>
                      Set up <a href="#email-title" className="link">email</a> to send sign-in links.
                    </>
                  )}
                </td>
                <td>{emailOn || toLog ? <Badge tone="ok">Enabled</Badge> : <Badge tone="neutral">Needs email</Badge>}</td>
                <td />
              </tr>
              {providers.map((p) => (
                <tr key={p.id}>
                  <td className="strong">
                    {p.name} ({p.kind === "saml" ? "SAML" : "OIDC"})
                  </td>
                  <td className="code truncate" style={{ maxWidth: 280 }} title={p.kind === "saml" ? `ACS URL: ${samlSp(base, p.id).acsUrl}` : undefined}>
                    {p.issuer}
                    {p.kind === "saml" && <div className="faint">ACS: {samlSp(base, p.id).acsUrl}</div>}
                  </td>
                  <td>{p.enabled ? <Badge tone="ok">Enabled</Badge> : p.testedAt ? (
                      <Badge tone="info">
                        Tested <Time date={p.testedAt} />
                      </Badge>
                    ) : <Badge tone="neutral">Not tested</Badge>}</td>
                  <td className="row-actions">
                    {readOnly ? null : (
                      <div className="row end">
                        <a className="btn btn-ghost" href={`/auth/${p.kind}/${p.id}?test=1`}>
                          Test sign-in
                        </a>
                        {p.kind === "saml" && p.saml?.metadataUrl && (
                          <ActionForm action={refreshSamlMetadata.bind(null, p.id)} success="Metadata refreshed">
                            <SubmitButton className="btn btn-ghost" pendingLabel="Refreshing…">
                              Refresh metadata
                            </SubmitButton>
                          </ActionForm>
                        )}
                        {p.enabled || p.testedAt ? (
                          <ActionForm action={setOidcProviderEnabled.bind(null, p.id, !p.enabled)}>
                            <SubmitButton className="btn btn-ghost">{p.enabled ? "Disable" : "Enable"}</SubmitButton>
                          </ActionForm>
                        ) : (
                          <Unavailable reason="Run a test sign-in first." className="btn btn-ghost">
                            Enable
                          </Unavailable>
                        )}
                        <ConfirmDialog
                          trigger="Remove"
                          triggerClassName="btn btn-ghost btn-danger-quiet"
                          title={`Remove ${p.name}?`}
                          consequences={
                            <>
                              <p>
                                {p.enabled ? `People can no longer sign in with ${p.name}. ` : ""}Gustwork forgets which accounts are linked to {p.name}, and deletes its client ID and secret. The accounts themselves stay, and people can
                                still sign in with an email link.
                              </p>
                              <p>This can&rsquo;t be undone. To bring it back, set it up again and pass a test sign-in.</p>
                            </>
                          }
                          typeToConfirm={p.enabled ? p.name : undefined}
                          confirmLabel="Remove provider"
                          pendingLabel="Removing…"
                          successMessage={`${p.name} removed`}
                          action={deleteOidcProvider.bind(null, p.id)}
                        />
                      </div>
                    )}
                  </td>
                </tr>
              ))}
              {providers.length === 0 && (
                <tr>
                  <td className="strong">Single sign-on</td>
                  <td className="muted">SAML or OIDC: Okta, Entra ID, Google Workspace, OneLogin, JumpCloud, Keycloak.</td>
                  <td>
                    <Badge tone="neutral">Off</Badge>
                  </td>
                  <td />
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <p className="table-foot">
          Accounts are matched on the identity provider&apos;s subject ID (OIDC) or NameID (SAML). On someone&apos;s first SSO sign-in, Gustwork links the account with the same verified email. Owners can always get a sign-in link on the server with <code>pnpm gustwork auth link</code>, even where SSO is required.
        </p>
      </section>

      <EmailSection env={smtpShown} row={smtpRow ?? null} readOnly={readOnly} toLog={toLog} me={me.email} />

      <section className="section" aria-labelledby="domains-title">
        <div className="section-head">
          <h2 id="domains-title" className="section-title">
            Verified domains
          </h2>
          <FormDialog
            trigger={
              <>
                <Plus size={14} strokeWidth={2.5} /> Add domain
              </>
            }
            triggerClassName="btn btn-md"
            unavailable={readOnly}
            title="Add a domain"
            description="Prove your organization owns an email domain with a DNS TXT record. Then you can require single sign-on for everyone at it."
            submitLabel="Add domain"
            pendingLabel="Adding…"
            successMessage="Added. Create the TXT record shown, then check DNS."
            action={addDomain}
          >
            <label className="field">
              Domain
              <input name="domain" className="input code" placeholder="acme.com" required />
              <span className="hint">Subdomains (eng.acme.com) are covered too.</span>
            </label>
          </FormDialog>
        </div>
        {domains.length === 0 ? (
          <p className="muted">No domains yet. A verified domain can require single sign-on: email links are refused for it, except the owners&apos; audited break-glass sign-in.</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Domain</th>
                  <th scope="col">Status</th>
                  <th scope="col">Require SSO</th>
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {domains.map((d) => {
                  const record = verificationRecord(d.domain, d.token);
                  return (
                    <tr key={d.id}>
                      <td className="strong code">{d.domain}</td>
                      <td>
                        {d.verifiedAt ? (
                          <Badge tone="ok">
                            Verified <Time date={d.verifiedAt} />
                          </Badge>
                        ) : (
                          <div className="stack" style={{ gap: 6 }}>
                            <Badge tone="neutral">{d.lastCheckedAt ? "Record not found yet" : "Waiting for DNS"}</Badge>
                            <span className="hint">Add a TXT record:</span>
                            <CopyField value={record.name} label={`TXT record name for ${d.domain}`} />
                            <CopyField value={record.value} label={`TXT record value for ${d.domain}`} />
                          </div>
                        )}
                      </td>
                      <td>
                        {d.verifiedAt ? (
                          readOnly ? (
                            <Badge tone={d.requireSso ? "ok" : "neutral"}>{d.requireSso ? "Required" : "Off"}</Badge>
                          ) : d.requireSso ? (
                            <ActionForm action={setRequireSso.bind(null, d.id, false)} success={`SSO no longer required for ${d.domain}`}>
                              <SubmitButton className="btn btn-ghost">Required · Turn off</SubmitButton>
                            </ActionForm>
                          ) : enabledSso ? (
                            <ConfirmDialog
                              trigger="Require SSO"
                              triggerClassName="btn btn-ghost"
                              title={`Require single sign-on for ${d.domain}?`}
                              consequences={
                                <>
                                  <p>People at {d.domain} can then only sign in with single sign-on. Email links, codes and invitations stop signing them in.</p>
                                  <p>Their sessions that didn&apos;t start with single sign-on end now. Owners keep a break-glass email link, which is recorded in the audit log.</p>
                                </>
                              }
                              confirmLabel="Require SSO"
                              pendingLabel="Saving…"
                              successMessage={`SSO required for ${d.domain}`}
                              action={setRequireSso.bind(null, d.id, true)}
                            />
                          ) : (
                            <Unavailable reason="Enable a single sign-on provider first." className="btn btn-ghost">
                              Require SSO
                            </Unavailable>
                          )
                        ) : (
                          <span className="muted">After verifying</span>
                        )}
                      </td>
                      <td className="row-actions">
                        {readOnly ? null : (
                          <div className="row end">
                            {!d.verifiedAt && <CheckDomainButton check={checkDomain.bind(null, d.id)} />}
                            <ConfirmDialog
                              trigger="Remove"
                              triggerClassName="btn btn-ghost btn-danger-quiet"
                              title={`Remove ${d.domain}?`}
                              consequences={<p>{d.requireSso ? `People at ${d.domain} can sign in with email links again. ` : ""}To verify it again later, you add a new TXT record.</p>}
                              confirmLabel="Remove domain"
                              pendingLabel="Removing…"
                              successMessage={`${d.domain} removed`}
                              action={removeDomain.bind(null, d.id)}
                            />
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="section" aria-labelledby="scim-title">
        <div className="section-head">
          <h2 id="scim-title" className="section-title">
            SCIM provisioning
          </h2>
        </div>
        <p className="muted" style={{ marginBottom: 12 }}>
          Your identity provider creates, updates and deactivates people here, and pushes groups for group mappings. Deactivating someone in the IdP signs them out everywhere, revokes their CLI and API tokens and sandbox access at once, and takes them out of every team.
        </p>
        <div className="field" style={{ marginBottom: 12 }}>
          SCIM base URL
          <CopyField value={`${base}/scim/v2`} label="SCIM base URL" />
        </div>
        {tokens.length > 0 && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Token</th>
                  <th scope="col">Provider</th>
                  <th scope="col">Last used</th>
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {tokens.map((t) => (
                  <tr key={t.id}>
                    <td className="strong">{t.name}</td>
                    <td>{t.provider}</td>
                    <td className="muted">{t.lastUsedAt ? <Time date={t.lastUsedAt} /> : "Never"}</td>
                    <td className="row-actions">
                      {readOnly ? null : (
                        <div className="row end">
                          <ConfirmDialog
                            trigger="Revoke"
                            triggerClassName="btn btn-ghost btn-danger-quiet"
                            title={`Revoke ${t.name}?`}
                            consequences={<p>{t.provider} can no longer provision people with it. People it already added stay.</p>}
                            confirmLabel="Revoke token"
                            pendingLabel="Revoking…"
                            successMessage="Token revoked"
                            action={revokeScimToken.bind(null, t.id)}
                          />
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div style={{ marginTop: 12 }}>
          <NewScimToken providers={providers.map((p) => ({ id: p.id, name: p.name }))} scimUrl={`${base}/scim/v2`} unavailable={readOnly} create={createScimToken} />
        </div>
        <p className="table-foot">To have teams and roles follow the groups the IdP pushes, set the provider&apos;s groups to come from SCIM provisioning under People, Sign-in.</p>
      </section>

      <section className="section" aria-labelledby="sessions-title">
        <div className="section-head">
          <h2 id="sessions-title" className="section-title">
            Sessions
          </h2>
        </div>
        <div className="two-col" style={{ gridTemplateColumns: "repeat(2, minmax(0, 1fr))" }}>
          <ActionForm action={setSessionLength} success="Session length saved" keepValues className="stack" style={{ gap: 8 }}>
            <label className="field">
              Sign out after inactivity
              <select name="days" className="select" defaultValue={String(org.sessionDays)} disabled={!!readOnly}>
                {DAY_OPTIONS.map((d) => (
                  <option key={d} value={d}>
                    {d === 1 ? "1 day" : `${d} days`}
                  </option>
                ))}
              </select>
              <span className="hint">Counted from the last time the person used Gustwork.</span>
            </label>
            {!readOnly && (
              <div>
                <SubmitButton className="btn btn-md" pendingLabel="Saving…">
                  Save session length
                </SubmitButton>
              </div>
            )}
          </ActionForm>
          <ActionForm action={setSessionMaxDays} success="Saved" keepValues className="stack" style={{ gap: 8 }}>
            <label className="field">
              Sign in again every
              <select name="days" className="select" defaultValue={String(org.sessionMaxDays)} disabled={!!readOnly}>
                {DAY_OPTIONS.map((d) => (
                  <option key={d} value={d}>
                    {d === 1 ? "1 day" : `${d} days`}
                  </option>
                ))}
              </select>
              <span className="hint">However active a session is, it ends this long after sign-in and the person proves who they are again.</span>
            </label>
            {!readOnly && (
              <div>
                <SubmitButton className="btn btn-md" pendingLabel="Saving…">
                  Save
                </SubmitButton>
              </div>
            )}
          </ActionForm>
          <ActionForm action={setDeprovisionRuns} success="Saved" keepValues className="stack" style={{ gap: 8 }}>
            <label className="field">
              When the IdP deactivates someone, their runs
              <select name="runs" className="select" defaultValue={org.deprovisionRuns} disabled={!!readOnly}>
                <option value="keep">Finish</option>
                <option value="cancel">Are cancelled</option>
              </select>
              <span className="hint">Either way, their access ends at once and their queued messages are taken back. Removing someone by hand asks each time.</span>
            </label>
            {!readOnly && (
              <div>
                <SubmitButton className="btn btn-md" pendingLabel="Saving…">
                  Save
                </SubmitButton>
              </div>
            )}
          </ActionForm>
          <ActionForm action={setLegacyTokensUntil} success="Saved" keepValues className="stack" style={{ gap: 8 }}>
            <label className="field">
              CLI sign-ins without an expiry stop working on
              <input name="date" type="date" className="input" defaultValue={org.legacyTokensUntil?.toISOString().slice(0, 10) ?? ""} disabled={!!readOnly} />
              <span className="hint">
                {legacy?.n ? `${legacy.n} CLI ${legacy.n === 1 ? "sign-in was" : "sign-ins were"} made before sign-ins expired.` : "No CLI sign-ins without an expiry are left."} Leave empty to keep them working. A date in the past stops them at once.
              </span>
            </label>
            {!readOnly && (
              <div>
                <SubmitButton className="btn btn-md" pendingLabel="Saving…">
                  Save
                </SubmitButton>
              </div>
            )}
          </ActionForm>
          <ActionForm action={setGustworkUrl} success="Gustwork URL saved" keepValues inlineError className="stack" style={{ gap: 8 }}>
            <label className="field">
              Gustwork URL
              <input name="baseUrl" type="url" className="input code" defaultValue={org.baseUrl ?? base} disabled={!!readOnly} required />
              <span className="hint">Used in sign-in links, the OIDC redirect URI and SAML URLs.</span>
            </label>
            {!readOnly && (
              <div>
                <SubmitButton className="btn btn-md" pendingLabel="Saving…">
                  Save URL
                </SubmitButton>
              </div>
            )}
          </ActionForm>
        </div>
      </section>

      <section className="section" aria-labelledby="secrets-title">
        <div className="section-head">
          <h2 id="secrets-title" className="section-title">
            Secrets
          </h2>
        </div>
        <p className="muted" style={{ marginBottom: 12 }}>
          API keys, tool server headers, client secrets and webhooks you save are encrypted{" "}
          {!secrets ? "before they are stored." : secrets.dataKeys ? "with this organization's own data key, which is itself wrapped by the master key." : "with the master key."}
          {secrets?.selfHosted && (
            <>
              {" "}
              Whoever runs this install rotates the keys with <code className="code">gustwork secrets rotate</code>.
            </>
          )}
        </p>
        {secrets ? (
          <>
            <dl className="summary" aria-label="Encryption keys">
              <div>
                <dt>Master key</dt>
                <dd>
                  {secrets.masterKey} <Badge tone={secrets.managed ? "ok" : "neutral"}>{secrets.managed ? "Key management service" : "Server environment"}</Badge>
                </dd>
              </div>
              {secrets.dataKeys && (
                <div>
                  <dt>Data key in use</dt>
                  <dd>{secrets.dataKeyVersion ? `Version ${secrets.dataKeyVersion}` : "None yet"}</dd>
                </div>
              )}
              <div>
                <dt>Last rotation</dt>
                <dd>{secrets.rotatedAt ? <Time date={secrets.rotatedAt} /> : "Never"}</dd>
              </div>
              <div>
                <dt>Stored in Gustwork</dt>
                <dd>{secrets.stored}</dd>
              </div>
              <div>
                <dt>In an external store</dt>
                <dd>{secrets.external.length}</dd>
              </div>
            </dl>
            {secrets.unreadable > 0 && (
              <p className="table-foot" role="status">
                {secrets.unreadable === 1 ? "1 secret" : `${secrets.unreadable} secrets`} can&apos;t be decrypted with the keys this install has.
                {secrets.selfHosted && (
                  <>
                    {" "}
                    Whoever runs it can find out why with <code className="code">gustwork doctor</code>.
                  </>
                )}
              </p>
            )}
            {secrets.external.length > 0 ? (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">Secret</th>
                      <th scope="col">Used by</th>
                      <th scope="col">Read from</th>
                    </tr>
                  </thead>
                  <tbody>
                    {secrets.external.map((e) => (
                      <tr key={`${e.id}:${e.secret}`}>
                        <td className="strong">{e.secret}</td>
                        <td>
                          <Link href={e.href} className="link">
                            {e.usedBy}
                          </Link>
                        </td>
                        <td>
                          <code className="code">{e.reference}</code>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="table-foot">
                {secrets.referencesOn
                  ? "No secret is read from an external store. To keep one in Vault, AWS Secrets Manager or Google Secret Manager, enter its reference (vault://, aws-sm:// or gcp-sm://) where you would enter the secret."
                  : "Every secret is stored in Gustwork. Whoever runs this install can allow references to Vault, AWS Secrets Manager or Google Secret Manager instead."}
              </p>
            )}
          </>
        ) : (
          <p className="table-foot" role="status">
            The encryption keys can&apos;t be read right now. Whoever runs this install can find out why with <code className="code">gustwork doctor</code>.
          </p>
        )}
      </section>
    </div>
  );
}
