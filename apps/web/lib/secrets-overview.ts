import { budgets, externalSecretPrefixes, identityProviders, isHosted, isSecretRef, mcpServers, organizationKeyInfo, providers, readStoredSecret, smtpSettings, teams } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";

export interface ExternalSecret {
  id: string;
  /** What the secret is: "API key", "Authorization header". */
  secret: string;
  /** What uses it, as its settings page names it. */
  usedBy: string;
  href: string;
  /** vault://…, aws-sm://… or gcp-sm://…: where the secret lives. Not a secret itself. */
  reference: string;
}

export interface SecretsOverview {
  /** The master key, in words. On hosted it does not say where the operator keeps it. */
  masterKey: string;
  /** Whether the people reading this also run the install (and so its `gustwork` commands). False on hosted. */
  selfHosted: boolean;
  /** Whether secrets are encrypted with a data key of the organization's own; otherwise with the master key directly. */
  dataKeys: boolean;
  /** Whether that key is held by a key management service rather than the server's environment. */
  managed: boolean;
  /** Null until the organization's first secret is saved with a data key, and always with data keys off. */
  dataKeyVersion: number | null;
  rotatedAt: Date | null;
  /** Secrets kept in Gustwork's database, encrypted. */
  stored: number;
  external: ExternalSecret[];
  /** Secrets whose key this install no longer has. */
  unreadable: number;
  /** Whether a reference can be entered instead of a secret on this install. */
  referencesOn: boolean;
}

/** What Admin, Security shows about the organization's secrets. Never returns a secret. */
export async function secretsOverview(organizationId: string): Promise<SecretsOverview> {
  const [key, models, tools, sso, alerts, mail] = await Promise.all([
    organizationKeyInfo(db, organizationId),
    db.select({ id: providers.id, name: providers.name, enc: providers.apiKeyEnc }).from(providers).where(eq(providers.organizationId, organizationId)),
    db.select({ id: mcpServers.id, name: mcpServers.name, enc: mcpServers.authorizationEnc }).from(mcpServers).where(eq(mcpServers.organizationId, organizationId)),
    db.select({ id: identityProviders.id, name: identityProviders.name, enc: identityProviders.clientSecretEnc }).from(identityProviders).where(eq(identityProviders.organizationId, organizationId)),
    db
      .select({ id: budgets.id, scope: budgets.scope, team: teams.name, provider: providers.name, enc: budgets.slackWebhookEnc })
      .from(budgets)
      .leftJoin(teams, eq(teams.id, budgets.teamId))
      .leftJoin(providers, eq(providers.id, budgets.providerId))
      .where(eq(budgets.organizationId, organizationId)),
    db.select({ id: smtpSettings.id, enc: smtpSettings.passwordEnc }).from(smtpSettings).where(eq(smtpSettings.organizationId, organizationId)),
  ]);
  const rows = [
    ...models.map((r) => ({ ...r, secret: "API key", usedBy: `Model provider ${r.name}`, href: "/admin/models" })),
    ...tools.map((r) => ({ ...r, secret: "Authorization header", usedBy: `Tool server ${r.name}`, href: "/admin/tools" })),
    ...sso.map((r) => ({ ...r, secret: "Client secret", usedBy: `Single sign-on with ${r.name}`, href: "/admin/security" })),
    ...mail.map((r) => ({ ...r, secret: "Password", usedBy: "Email (SMTP)", href: "/admin/security" })),
    ...alerts.map((r) => ({ ...r, secret: "Slack webhook", usedBy: `Budget alert for ${r.scope === "team" ? (r.team ?? "a team") : r.scope === "provider" ? (r.provider ?? "a provider") : "the organization"}`, href: "/admin/usage" })),
  ].filter((r) => r.enc);
  // Hosted: where and how the operator keeps the master key is not the tenant's to see.
  const out: SecretsOverview = { masterKey: isHosted() ? "Held by Gustwork's key management service" : key.masterKey, selfHosted: !isHosted(), dataKeys: key.dataKeys, managed: key.external, dataKeyVersion: key.version, rotatedAt: key.rotatedAt, stored: 0, external: [], unreadable: 0, referencesOn: externalSecretPrefixes().length > 0 };
  for (const r of rows) {
    try {
      const value = await readStoredSecret(db, organizationId, r.enc!);
      if (isSecretRef(value)) out.external.push({ id: r.id, secret: r.secret, usedBy: r.usedBy, href: r.href, reference: value });
      else out.stored++;
    } catch {
      out.unreadable++;
    }
  }
  return out;
}
