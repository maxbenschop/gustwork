import "server-only";
import type { OidcSettings, SamlSettings } from "@gustwork/auth";
import { identityProviders, openSecret } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { db } from "./db";

export async function loadProvider(id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const [p] = await db.select().from(identityProviders).where(eq(identityProviders.id, id));
  return p ?? null;
}

export async function oidcSettings(p: typeof identityProviders.$inferSelect): Promise<OidcSettings & { name: string }> {
  return { name: p.name, issuer: p.issuer, clientId: p.clientId, clientSecret: p.clientSecretEnc ? await openSecret(db, p.organizationId, p.clientSecretEnc) : null };
}

export function samlSettings(p: typeof identityProviders.$inferSelect): SamlSettings {
  if (p.kind !== "saml" || !p.saml) throw new Error(`${p.name} isn't a SAML provider.`);
  return {
    providerId: p.id,
    name: p.name,
    idpEntityId: p.issuer,
    entryPoint: p.saml.entryPoint,
    certs: p.saml.certs,
    allowIdpInitiated: p.saml.allowIdpInitiated,
    emailAttribute: p.saml.emailAttribute,
    nameAttribute: p.saml.nameAttribute,
  };
}
