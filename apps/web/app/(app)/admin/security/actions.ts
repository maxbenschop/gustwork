"use server";

import { resolveTxt } from "node:dns/promises";
import { clampSessionDays, clearOidcCache, domainCovers, normalizeBaseUrl, emailDomain, newDomainToken, normalizeCert, normalizeDomain, parseIdpMetadata, SamlError, testEmail, txtProves, verificationRecord, type IdpMetadata } from "@gustwork/auth";
import { checkFrom, checkSmtpServer, diffFields, parseSmtpUrl, smtpAuditFields, SmtpSettingsError, type SmtpServer } from "@gustwork/core";
import { sealInput } from "@/lib/secret-input";
import { authSessions, identityProviders, organizations, scimTokens, smtpSettings, users, verifiedDomains, type SamlProviderConfig } from "@gustwork/db";
import { BlockedAddressError, resolvePublic, tenantFetch, tenantUrlProblem } from "@gustwork/egress/guard";
import { sendMail } from "@gustwork/notify/smtp";
import { and, eq, inArray, isNotNull, isNull, ne, notInArray, or } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { withAudit } from "@/lib/audit";
import { authorize } from "@/lib/auth";
import { db } from "@/lib/db";
import { type ActionResult, attempt, UserError } from "@/lib/result";
import { hashScimToken, newScimToken } from "@/lib/scim-route";
import { baseUrl, smtpInUse, wouldLockOut } from "@/lib/sign-in";

/** Sign-in settings. Owner only (manage_sign_in): whoever controls these controls who can get in. Every change is audited. */

const PAGE = "/admin/security";
const field = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();
const target = (p: { id: string; name: string }) => ({ type: "identity_provider", id: p.id, name: p.name });

async function provider(orgId: string, id: string) {
  const [p] = await db.select().from(identityProviders).where(and(eq(identityProviders.id, id), eq(identityProviders.organizationId, orgId)));
  if (!p) throw new Error("provider not found");
  return p;
}

export async function addOidcProvider(fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_sign_in");
    const issuer = normalizeBaseUrl(field(fd, "issuer"));
    const name = field(fd, "name");
    const clientId = field(fd, "clientId");
    if (!issuer || !name || !clientId) throw new Error("Name, issuer URL and client ID are required.");
    // Hosted: our servers read the issuer's settings and keys, so it must be a public https address (docs/hosted.md section 3).
    const refused = await tenantUrlProblem(issuer);
    if (refused) throw new Error(`Issuer URL: ${refused}`);
    const secret = field(fd, "clientSecret");
    const clientSecretEnc = secret ? await sealInput(actor.organizationId, secret, "clientSecret") : null;
    await withAudit(
      actor,
      async (tx) => (await tx.insert(identityProviders).values({ organizationId: actor.organizationId, name, issuer, clientId, clientSecretEnc, enabled: false }).returning())[0]!,
      (p) => ({ action: "sso.provider_added", target: target(p), data: { issuer, clientId, hasSecret: Boolean(secret) } }),
    );
    revalidatePath(PAGE);
  });
}

/** Enabling needs a passed "Test sign-in", so a typo can't put a button on the sign-in page that never works. */
/**
 * Refuses to turn off or remove the last enabled provider while a domain requires SSO: nobody at
 * that domain but the owners could sign in.
 */
async function assertNotLastForRequiredSso(orgId: string, p: { id: string; enabled: boolean }) {
  if (!p.enabled) return;
  const others = await db.select({ id: identityProviders.id }).from(identityProviders).where(and(eq(identityProviders.organizationId, orgId), eq(identityProviders.enabled, true), ne(identityProviders.id, p.id)));
  if (others.length) return;
  const required = await db.select({ domain: verifiedDomains.domain }).from(verifiedDomains).where(and(eq(verifiedDomains.organizationId, orgId), isNotNull(verifiedDomains.verifiedAt), eq(verifiedDomains.requireSso, true)));
  if (required.length) throw new Error(`${required.map((d) => d.domain).join(", ")} require${required.length === 1 ? "s" : ""} single sign-on and this is the only enabled provider. Turn off "Require SSO" first.`);
}

export async function setOidcProviderEnabled(id: string, enabled: boolean) {
  return attempt(async () => {
    const actor = await authorize("manage_sign_in");
    const p = await provider(actor.organizationId, id);
    if (enabled && !p.testedAt) throw new Error("Run a test sign-in before enabling this provider.");
    if (p.enabled === enabled) return;
    if (!enabled) await assertNotLastForRequiredSso(actor.organizationId, p);
    await withAudit(actor, (tx) => tx.update(identityProviders).set({ enabled }).where(eq(identityProviders.id, id)), {
      action: enabled ? "sso.provider_enabled" : "sso.provider_disabled",
      target: target(p),
    });
    revalidatePath(PAGE);
  });
}

export async function deleteOidcProvider(id: string) {
  return attempt(async () => {
    const actor = await authorize("manage_sign_in");
    const p = await provider(actor.organizationId, id);
    await assertNotLastForRequiredSso(actor.organizationId, p);
    await withAudit(actor, (tx) => tx.delete(identityProviders).where(eq(identityProviders.id, id)), { action: "sso.provider_deleted", target: target(p), data: { issuer: p.issuer } });
    clearOidcCache();
    revalidatePath(PAGE);
  });
}

type OrgSettings = { sessionDays?: number; sessionMaxDays?: number; baseUrl?: string; deprovisionRuns?: "keep" | "cancel"; legacyTokensUntil?: Date | null };
const RUNS_LABEL = { keep: "Let them finish", cancel: "Cancel them" } as const;

async function changeSettings(actor: Awaited<ReturnType<typeof authorize>>, next: OrgSettings) {
  const [org] = await db.select().from(organizations).where(eq(organizations.id, actor.organizationId));
  const label = (o: Required<Omit<OrgSettings, "baseUrl">> & { baseUrl: string | null }) => ({
    "Session length": `${o.sessionDays} days`,
    "Sign in again every": `${o.sessionMaxDays} days`,
    "Gustwork URL": o.baseUrl,
    "Runs of deprovisioned people": RUNS_LABEL[o.deprovisionRuns],
    "CLI sign-ins without an expiry stop working": o.legacyTokensUntil ? o.legacyTokensUntil.toISOString().slice(0, 10) : "Never",
  });
  const before = label(org!);
  const after = label({ ...org!, ...next });
  const changes = diffFields(before, after);
  if (!changes.length) return;
  await withAudit(actor, (tx) => tx.update(organizations).set(next).where(eq(organizations.id, actor.organizationId)), { action: "sign_in.settings_changed", target: { type: "organization", id: org!.id, name: org!.name }, changes });
}

export async function setSessionLength(fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_sign_in");
    await changeSettings(actor, { sessionDays: clampSessionDays(Number(field(fd, "days"))) });
    revalidatePath(PAGE);
  });
}

export async function setGustworkUrl(fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_sign_in");
    const url = normalizeBaseUrl(field(fd, "baseUrl"));
    if (!url) throw new UserError("The Gustwork URL must start with https:// or http://.", "baseUrl");
    if (await wouldLockOut(url)) throw new UserError(`Open ${url} in your browser and save the address there. Once the Gustwork URL is https, nobody can sign in over http, so saving it from this page locks everyone out if https doesn't work yet.`, "baseUrl");
    await changeSettings(actor, { baseUrl: url });
    revalidatePath(PAGE);
  });
}

export async function setSessionMaxDays(fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_sign_in");
    await changeSettings(actor, { sessionMaxDays: clampSessionDays(Number(field(fd, "days"))) });
    revalidatePath(PAGE);
  });
}

/**
 * The cut-off for CLI tokens made before tokens expired (docs/sign-in.md, "CLI sign-ins"): from
 * the start of this day (UTC) they are refused. Empty: they keep working.
 */
export async function setLegacyTokensUntil(fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_sign_in");
    const raw = field(fd, "date");
    const date = raw ? new Date(`${raw}T00:00:00Z`) : null;
    if (raw && (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || Number.isNaN(date!.getTime()))) throw new UserError("Pick a date, or leave it empty to keep them working.", "date");
    await changeSettings(actor, { legacyTokensUntil: date });
    revalidatePath(PAGE);
  });
}

export async function setDeprovisionRuns(fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_sign_in");
    const runs = field(fd, "runs");
    if (runs !== "keep" && runs !== "cancel") throw new Error("Choose what happens to their runs.");
    await changeSettings(actor, { deprovisionRuns: runs });
    revalidatePath(PAGE);
  });
}

// ── SAML ───────────────────────────────────────────────────────────────────

/** Reads IdP metadata from a URL (on hosted, only a public address: docs/hosted.md section 3). */
async function fetchMetadata(url: string): Promise<IdpMetadata> {
  if (!/^https:\/\//i.test(url) && process.env.NODE_ENV === "production") throw new UserError("The metadata URL must start with https://.", "metadataUrl");
  const refused = await tenantUrlProblem(url);
  if (refused) throw new UserError(`Metadata URL: ${refused}`, "metadataUrl");
  let res: Response;
  try {
    res = await tenantFetch(url, { signal: AbortSignal.timeout(10_000), redirect: "follow" });
  } catch (e) {
    throw new UserError(`Couldn't read the metadata from ${url}: ${e instanceof Error ? e.message : String(e)}.`, "metadataUrl");
  }
  if (!res.ok) throw new UserError(`Couldn't read the metadata from ${url}: the server answered ${res.status}.`, "metadataUrl");
  return parseMetadata(await res.text(), "metadataUrl");
}

function parseMetadata(xml: string, fieldName: string): IdpMetadata {
  try {
    return parseIdpMetadata(xml);
  } catch (e) {
    throw new UserError(e instanceof SamlError ? e.message : "That metadata couldn't be read.", fieldName);
  }
}

/** The IdP's settings from a metadata URL, pasted metadata XML, or the three values typed in. */
async function samlFromForm(fd: FormData): Promise<{ meta: IdpMetadata; metadataUrl: string | null }> {
  const metadataUrl = field(fd, "metadataUrl");
  if (metadataUrl) return { meta: await fetchMetadata(metadataUrl), metadataUrl };
  const xml = field(fd, "metadataXml");
  if (xml) return { meta: parseMetadata(xml, "metadataXml"), metadataUrl: null };
  const entityId = field(fd, "entityId");
  const entryPoint = field(fd, "ssoUrl");
  const cert = normalizeCert(field(fd, "cert"));
  if (!entityId || !entryPoint) throw new UserError("Give the metadata URL, paste the metadata XML, or enter the IdP entity ID, sign-in URL and certificate.", "metadataUrl");
  if (!/^https?:\/\//i.test(entryPoint)) throw new UserError("The sign-in URL must start with https://.", "ssoUrl");
  if (!cert) throw new UserError("Paste the IdP's signing certificate (PEM or base64).", "cert");
  return { meta: { entityId, entryPoint, certs: [cert] }, metadataUrl: null };
}

export async function addSamlProvider(fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_sign_in");
    const name = field(fd, "name");
    if (!name) throw new UserError("Give the provider a name, like Okta.", "name");
    // The page made the id up front, so the IdP could be given the ACS URL and entity ID before saving.
    const id = field(fd, "providerId");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new Error("Reload the page and try again.");
    const { meta, metadataUrl } = await samlFromForm(fd);
    const saml: SamlProviderConfig = {
      entryPoint: meta.entryPoint,
      certs: meta.certs,
      metadataUrl,
      emailAttribute: field(fd, "emailAttribute") || null,
      nameAttribute: field(fd, "nameAttribute") || null,
      allowIdpInitiated: fd.get("allowIdpInitiated") === "on",
    };
    await withAudit(
      actor,
      async (tx) =>
        (await tx
          .insert(identityProviders)
          .values({ id, organizationId: actor.organizationId, kind: "saml", name, issuer: meta.entityId, clientId: "", saml, groupsClaim: field(fd, "groupsAttribute") || "groups", enabled: false })
          .returning())[0]!,
      (p) => ({ action: "sso.provider_added", target: target(p), data: { kind: "saml", entityId: meta.entityId, ssoUrl: meta.entryPoint, metadataUrl, certificates: meta.certs.length, idpInitiated: saml.allowIdpInitiated } }),
    );
    revalidatePath(PAGE);
  });
}

/** Re-reads the IdP's metadata, for a rotated certificate. Keeps the old certificates that are still listed. */
export async function refreshSamlMetadata(id: string) {
  return attempt(async () => {
    const actor = await authorize("manage_sign_in");
    const p = await provider(actor.organizationId, id);
    if (p.kind !== "saml" || !p.saml?.metadataUrl) throw new Error("This provider wasn't set up from a metadata URL.");
    const meta = await fetchMetadata(p.saml.metadataUrl);
    if (meta.entityId !== p.issuer) throw new Error(`The metadata now names a different entity ID (${meta.entityId}). Remove this provider and set it up again if that is intended.`);
    const changes = diffFields({ "Sign-in URL": p.saml.entryPoint, Certificates: String(p.saml.certs.length) }, { "Sign-in URL": meta.entryPoint, Certificates: String(meta.certs.length) });
    const sameCerts = meta.certs.length === p.saml.certs.length && meta.certs.every((c) => p.saml!.certs.includes(c));
    if (!changes.length && sameCerts) return;
    await withAudit(actor, (tx) => tx.update(identityProviders).set({ saml: { ...p.saml!, entryPoint: meta.entryPoint, certs: meta.certs } }).where(eq(identityProviders.id, id)), {
      action: "sso.metadata_refreshed",
      target: target(p),
      changes: changes.length ? changes : [{ field: "Certificates", before: "previous", after: "rotated" }],
      data: { kind: "saml" },
    });
    revalidatePath(PAGE);
  });
}

// ── Verified domains ───────────────────────────────────────────────────────

async function domainRow(orgId: string, id: string) {
  const [d] = await db.select().from(verifiedDomains).where(and(eq(verifiedDomains.id, id), eq(verifiedDomains.organizationId, orgId)));
  if (!d) throw new Error("domain not found");
  return d;
}
const domainTarget = (d: { id: string; domain: string }) => ({ type: "domain", id: d.id, name: d.domain });

export async function addDomain(fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_sign_in");
    const parsed = normalizeDomain(field(fd, "domain"));
    if (!parsed.ok) throw new UserError(parsed.reason, "domain");
    const [existing] = await db.select({ id: verifiedDomains.id }).from(verifiedDomains).where(and(eq(verifiedDomains.organizationId, actor.organizationId), eq(verifiedDomains.domain, parsed.domain)));
    if (existing) throw new UserError(`${parsed.domain} is already listed.`, "domain");
    await withAudit(
      actor,
      async (tx) => (await tx.insert(verifiedDomains).values({ organizationId: actor.organizationId, domain: parsed.domain, token: newDomainToken(), createdBy: actor.id }).returning())[0]!,
      (d) => ({ action: "domain.added", target: domainTarget(d) }),
    );
    revalidatePath(PAGE);
  });
}

/** Looks up the TXT record now. Verified once it is there; the record can be removed afterwards. */
export async function checkDomain(id: string): Promise<ActionResult<{ verified: boolean; message: string }>> {
  return attempt(async () => {
    const actor = await authorize("manage_sign_in");
    const d = await domainRow(actor.organizationId, id);
    if (d.verifiedAt) return { verified: true, message: `${d.domain} is verified.` };
    const record = verificationRecord(d.domain, d.token);
    let records: string[][] = [];
    try {
      records = await resolveTxt(record.name);
    } catch {
      records = [];
    }
    const now = new Date();
    if (!txtProves(records, d.token)) {
      await db.update(verifiedDomains).set({ lastCheckedAt: now }).where(eq(verifiedDomains.id, d.id));
      revalidatePath(PAGE);
      return { verified: false, message: `No TXT record ${record.value} at ${record.name} yet. DNS changes can take a few minutes to an hour; check again later.` };
    }
    try {
      await withAudit(actor, (tx) => tx.update(verifiedDomains).set({ verifiedAt: now, lastCheckedAt: now }).where(eq(verifiedDomains.id, d.id)), { action: "domain.verified", target: domainTarget(d), data: { record: record.name } });
    } catch (e) {
      // The partial unique index: another organization verified this domain first (hosted).
      if (/unique|23505/i.test(`${(e as Error).message} ${String((e as { cause?: { code?: string } }).cause?.code ?? "")}`)) {
        throw new Error(`${d.domain} is verified by another Gustwork organization. If that is wrong, contact support.`);
      }
      throw e;
    }
    revalidatePath(PAGE);
    return { verified: true, message: `${d.domain} is verified.` };
  });
}

export async function removeDomain(id: string) {
  return attempt(async () => {
    const actor = await authorize("manage_sign_in");
    const d = await domainRow(actor.organizationId, id);
    await withAudit(actor, (tx) => tx.delete(verifiedDomains).where(eq(verifiedDomains.id, d.id)), { action: "domain.removed", target: domainTarget(d), data: { requiredSso: d.requireSso } });
    revalidatePath(PAGE);
  });
}

/**
 * "Require SSO" for a verified domain. Needs an enabled single sign-on provider, so nobody is locked
 * out. Turning it on ends the sessions people at the domain started without SSO (owners keep theirs:
 * they hold the break-glass).
 */
export async function setRequireSso(id: string, requireSso: boolean) {
  return attempt(async () => {
    const actor = await authorize("manage_sign_in");
    const d = await domainRow(actor.organizationId, id);
    if (!d.verifiedAt) throw new Error(`Verify ${d.domain} first.`);
    if (d.requireSso === requireSso) return;
    if (requireSso) {
      const [enabled] = await db.select({ id: identityProviders.id }).from(identityProviders).where(and(eq(identityProviders.organizationId, actor.organizationId), eq(identityProviders.enabled, true)));
      if (!enabled) throw new Error("Enable a single sign-on provider (and pass its test sign-in) before requiring SSO, or nobody at the domain could sign in.");
    }
    await withAudit(
      actor,
      async (tx) => {
        await tx.update(verifiedDomains).set({ requireSso }).where(eq(verifiedDomains.id, d.id));
        if (!requireSso) return 0;
        const people = (await tx.select({ id: users.id, email: users.email }).from(users).where(and(eq(users.organizationId, actor.organizationId), eq(users.status, "active"), ne(users.role, "owner")))).filter((u) =>
          domainCovers(d.domain, emailDomain(u.email)),
        );
        if (!people.length) return 0;
        const ended = await tx
          .delete(authSessions)
          .where(and(inArray(authSessions.userId, people.map((p) => p.id)), or(isNull(authSessions.method), notInArray(authSessions.method, ["oidc", "saml"]))))
          .returning({ id: authSessions.id });
        return ended.length;
      },
      (sessionsEnded) => ({ action: "domain.sso_required", target: domainTarget(d), data: { requireSso, sessionsEnded } }),
    );
    revalidatePath(PAGE);
  });
}

// ── SCIM tokens ────────────────────────────────────────────────────────────

/** A bearer token for the IdP's SCIM app. Returned once; only its hash is kept. */
export async function createScimToken(fd: FormData): Promise<ActionResult<{ token: string }>> {
  return attempt(async () => {
    const actor = await authorize("manage_sign_in");
    const p = await provider(actor.organizationId, field(fd, "providerId")).catch(() => {
      throw new UserError("Choose the identity provider this token provisions for.", "providerId");
    });
    const name = field(fd, "name").slice(0, 100) || `${p.name} SCIM`;
    const token = newScimToken();
    await withAudit(actor, (tx) => tx.insert(scimTokens).values({ organizationId: actor.organizationId, providerId: p.id, name, tokenHash: hashScimToken(token), createdBy: actor.id }), {
      action: "scim.token_created",
      target: target(p),
      data: { label: name, providerId: p.id },
    });
    revalidatePath(PAGE);
    return { token };
  });
}

export async function revokeScimToken(id: string) {
  return attempt(async () => {
    const actor = await authorize("manage_sign_in");
    const [t] = await db
      .select({ id: scimTokens.id, name: scimTokens.name, providerId: scimTokens.providerId, providerName: identityProviders.name })
      .from(scimTokens)
      .innerJoin(identityProviders, eq(identityProviders.id, scimTokens.providerId))
      .where(and(eq(scimTokens.id, id), eq(scimTokens.organizationId, actor.organizationId), isNull(scimTokens.revokedAt)));
    if (!t) throw new Error("token not found");
    await withAudit(actor, (tx) => tx.update(scimTokens).set({ revokedAt: new Date() }).where(eq(scimTokens.id, t.id)), {
      action: "scim.token_revoked",
      target: { type: "identity_provider", id: t.providerId, name: t.providerName },
      data: { label: t.name, providerId: t.providerId },
    });
    revalidatePath(PAGE);
  });
}


// ── Email (gustwork#235) ───────────────────────────────────────────────────

const EMAIL_FROM_ENV = "Email is set by the server's environment (GUSTWORK_SMTP_URL). Change it there, or remove it to manage email here.";
const emailTarget = (org: { id: string; name: string }) => ({ type: "organization", id: org.id, name: org.name });

/** Field errors from the parsing in @gustwork/core, as errors the form shows beside the field. */
function userError(e: unknown): never {
  if (e instanceof SmtpSettingsError) throw new UserError(e.message, e.field);
  throw e;
}

/** The form's fields, or its one SMTP URL, checked. */
function readEmailForm(fd: FormData): { server: SmtpServer; password: string | null; from: string } {
  try {
    const from = checkFrom(field(fd, "from"));
    const url = field(fd, "url");
    if (url) {
      const server = parseSmtpUrl(url);
      return { server, password: server.password, from };
    }
    const server = checkSmtpServer({ host: field(fd, "host"), port: field(fd, "port"), security: field(fd, "security"), username: field(fd, "username") });
    // Not trimmed: a password may start or end with a space.
    return { server: { ...server, password: null }, password: String(fd.get("password") ?? "") || null, from };
  } catch (e) {
    userError(e);
  }
}

/**
 * Saves the organization's mail server. Owner only (manage_sign_in): email carries sign-in links.
 * Either the fields or one SMTP URL; an empty password keeps the saved one. The password is
 * encrypted like provider keys (or kept as a secret reference) and never audited or shown again.
 */
export async function saveEmailSettings(fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_sign_in");
    if (process.env.GUSTWORK_SMTP_URL?.trim()) throw new UserError(EMAIL_FROM_ENV);
    const [before] = await db.select().from(smtpSettings).where(eq(smtpSettings.organizationId, actor.organizationId));
    const { server, password, from } = readEmailForm(fd);
    // Hosted: our servers would connect to it, so it must be a public address (docs/hosted.md section 3). Checked again on every send.
    if (process.env.GUSTWORK_HOSTED === "1") {
      try {
        await resolvePublic(server.host);
      } catch (e) {
        if (e instanceof BlockedAddressError) throw new UserError(`${server.host} can't be used: it is, or resolves to, a private or reserved address.`, "host");
      }
    }
    // No user name, no password. An empty password field keeps the saved password, but only for the
    // same user name: another user's password is never carried over to a new one.
    const keep = server.username && !password && before?.passwordEnc && before.username === server.username ? before.passwordEnc : null;
    const passwordEnc = server.username && password ? await sealInput(actor.organizationId, password, "password") : keep;
    const values = { host: server.host, port: server.port, security: server.security, username: server.username, passwordEnc, fromAddress: from, updatedAt: new Date() };
    const shape = (r: { host: string; port: number; security: SmtpServer["security"]; username: string | null; passwordEnc: string | null; fromAddress: string } | undefined) =>
      r ? { host: r.host, port: r.port, security: r.security, username: r.username, password: r.passwordEnc ? "set" : null, from: r.fromAddress } : null;
    const changes = diffFields(smtpAuditFields(shape(before)), smtpAuditFields(shape(values), Boolean(before && passwordEnc !== before.passwordEnc && passwordEnc)));
    if (before && !changes.length) return;
    const [org] = await db.select({ id: organizations.id, name: organizations.name }).from(organizations).where(eq(organizations.id, actor.organizationId));
    await withAudit(
      actor,
      (tx) =>
        tx
          .insert(smtpSettings)
          .values({ organizationId: actor.organizationId, ...values })
          // New settings haven't been tested, and the old ones' failures are not theirs.
          .onConflictDoUpdate({ target: smtpSettings.organizationId, set: { ...values, testedAt: null, failingSince: null, lastError: null } }),
      { action: before ? "email.settings_changed" : "email.settings_added", target: emailTarget(org!), changes },
    );
    revalidatePath(PAGE);
  });
}

/** Forgets the organization's mail server. Sign-in links, invites and notifications stop going out by email. */
export async function removeEmailSettings() {
  return attempt(async () => {
    const actor = await authorize("manage_sign_in");
    if (process.env.GUSTWORK_SMTP_URL?.trim()) throw new UserError(EMAIL_FROM_ENV);
    const [org] = await db.select({ id: organizations.id, name: organizations.name }).from(organizations).where(eq(organizations.id, actor.organizationId));
    await withAudit(actor, (tx) => tx.delete(smtpSettings).where(eq(smtpSettings.organizationId, actor.organizationId)), { action: "email.settings_removed", target: emailTarget(org!) });
    revalidatePath(PAGE);
  });
}

/**
 * "Send test email": one message to the signed-in owner with the settings in use (the
 * environment's or the saved ones). A failure shows the mail server's answer, with the password
 * taken out (`sendMail`).
 */
export async function sendTestEmail() {
  return attempt(async () => {
    const actor = await authorize("manage_sign_in");
    const smtp = await smtpInUse();
    if (!smtp) throw new UserError("Set up email first.");
    const [org] = await db.select().from(organizations).where(eq(organizations.id, actor.organizationId));
    try {
      await sendMail(smtp, { to: actor.email, ...testEmail({ orgName: org!.name, url: await baseUrl(org) }) });
    } catch (e) {
      const said = e instanceof Error ? e.message : String(e);
      throw new UserError(`The test email to ${actor.email} didn't go out. The mail server said: ${said}`);
    }
    await withAudit(
      actor,
      async (tx) => {
        if (smtp.source === "stored") await tx.update(smtpSettings).set({ testedAt: new Date(), failingSince: null, lastError: null }).where(eq(smtpSettings.organizationId, actor.organizationId));
      },
      { action: "email.test_sent", target: emailTarget(org!), data: { to: actor.email } },
    );
    revalidatePath(PAGE);
    return { to: actor.email };
  });
}
