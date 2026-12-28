import { normalizeBaseUrl } from "@gustwork/auth";
import { auditEvent, diffFields, SYSTEM_ACTOR } from "@gustwork/core";
import { auditEvents, organizations, type Db } from "@gustwork/db";
import { eq } from "drizzle-orm";

/**
 * The address people open Gustwork at, for the server's own commands (docs/sign-in.md, "The Gustwork
 * URL"). The one saved in the app wins over GUSTWORK_URL everywhere: in links, in the redirect URLs
 * of single sign-on, and in whether session cookies are Secure. So when it is wrong, nobody can sign
 * in to correct it, and changing GUSTWORK_URL alone does nothing. `gustwork url` is the way out.
 */

type Env = Record<string, string | undefined>;
type Org = { id: string; name: string; baseUrl: string | null };

const fromEnv = (env: Env) => normalizeBaseUrl(env.GUSTWORK_URL ?? "");
const useIt = (address: string) => `To make it Gustwork's address: gustwork url ${address}`;

/** `gustwork url`: the address in use, and GUSTWORK_URL when it is a different one. */
export function showAddress(org: Pick<Org, "baseUrl">, env: Env): string[] {
  const server = fromEnv(env);
  if (!org.baseUrl) return [server ? `Gustwork's address is ${server} (GUSTWORK_URL; none is saved in the app).` : "Gustwork has no address yet. Save one with: gustwork url https://gustwork.example.com"];
  if (!server || server === org.baseUrl) return [`Gustwork's address is ${org.baseUrl}.`];
  return [`Gustwork's address is ${org.baseUrl}, saved in the app.`, `GUSTWORK_URL is ${server}. It counts only while no address is saved.`, useIt(server)];
}

/** `gustwork url <address>`: saves it, with an audit event naming the server account that did. */
export async function saveAddress(db: Db, org: Org, value: string, serverUser: string): Promise<{ ok: boolean; lines: string[] }> {
  const address = normalizeBaseUrl(value);
  if (!address) return { ok: false, lines: [`"${value}" isn't an address. Start it with https:// or http://, for example https://gustwork.example.com.`] };
  if (address === org.baseUrl) return { ok: true, lines: [`Gustwork's address is already ${address}.`] };
  await db.transaction(async (tx) => {
    await tx.update(organizations).set({ baseUrl: address }).where(eq(organizations.id, org.id));
    await tx.insert(auditEvents).values(
      auditEvent(
        { action: "sign_in.settings_changed", target: { type: "organization", id: org.id, name: org.name }, changes: diffFields({ "Gustwork URL": org.baseUrl }, { "Gustwork URL": address }), data: { serverUser } },
        { organizationId: org.id, actor: { ...SYSTEM_ACTOR, name: "Server (gustwork url)" }, source: "cli" },
      ),
    );
  });
  const lines = [`Gustwork's address is now ${address}${org.baseUrl ? ` (it was ${org.baseUrl})` : ""}.`];
  const before = org.baseUrl ? new URL(org.baseUrl) : null;
  const after = new URL(address);
  if (before && before.host !== after.host) {
    lines.push("Also change it where the old one is registered: the redirect URL at your identity provider, and the webhook and callback URLs of your GitHub App.", "Passkeys belong to the old address. People sign in another way and add a new passkey.");
  } else if (before?.protocol === "http:" && after.protocol === "https:") {
    lines.push(`People can sign in only over https now. If https doesn't work yet, go back with: gustwork url ${org.baseUrl}`);
  }
  return { ok: true, lines };
}

/** The link `gustwork auth link` prints: at the address in use, and at GUSTWORK_URL too when that differs, since only one of them may still open. */
export function signInLinkText(org: Pick<Org, "baseUrl">, env: Env, token: string): string[] {
  const server = fromEnv(env);
  const link = (address: string) => `  ${address}/auth/email?token=${token}`;
  if (!org.baseUrl || !server || server === org.baseUrl) return [link(org.baseUrl ?? server ?? "http://localhost:3000")];
  return [link(org.baseUrl), "", `That is the address saved in the app. GUSTWORK_URL is ${server}, where the same link is:`, "", link(server), "", useIt(server)];
}
