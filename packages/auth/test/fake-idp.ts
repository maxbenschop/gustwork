import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";

/**
 * A minimal OpenID provider for tests, shaped like Google or Keycloak: discovery, an
 * authorization step the test drives directly, a token endpoint that checks the client secret,
 * PKCE and redirect URI, and signed ID tokens.
 */
export interface FakeUser {
  sub: string;
  email?: string;
  email_verified?: boolean | string;
  /** Entra ID's optional "email domain owner verified" claim. */
  xms_edov?: boolean | string;
  name?: string;
  /** Okta's groups claim (or Entra ID's group object ids). */
  groups?: string[];
}

export type Flavor = "google" | "keycloak" | "entra";

const PATHS: Record<Flavor, { auth: string; token: string }> = {
  google: { auth: "o/oauth2/v2/auth", token: "token" },
  keycloak: { auth: "protocol/openid-connect/auth", token: "protocol/openid-connect/token" },
  // Entra's real endpoints sit beside the issuer path (/<tenant>/oauth2/v2.0/...); under it is close enough here.
  entra: { auth: "oauth2/v2.0/authorize", token: "oauth2/v2.0/token" },
};

export async function fakeIdp(flavor: Flavor, opts: { clientId: string; clientSecret: string }) {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const codes = new Map<string, { user: FakeUser; nonce: string; challenge: string; redirectUri: string }>();
  /** Shifts the ID token's timestamps, to test clock skew. */
  let clockOffsetSec = 0;

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url!, base());
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === `${prefix}/.well-known/openid-configuration`) {
      return send(200, {
        issuer: issuer(),
        authorization_endpoint: `${issuer()}/${PATHS[flavor].auth}`,
        token_endpoint: `${issuer()}/${PATHS[flavor].token}`,
        jwks_uri: `${issuer()}/certs`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
        code_challenge_methods_supported: ["plain", "S256"],
        // Keycloak returns iss with the authorization response (RFC 9207); Google doesn't.
        ...(flavor === "keycloak" ? { authorization_response_iss_parameter_supported: true } : {}),
      });
    }
    if (url.pathname === `${prefix}/certs`) return send(200, { keys: [jwk] });
    if (req.method === "POST" && url.pathname.endsWith("token")) {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = new URLSearchParams(raw);
      if (body.get("client_id") !== opts.clientId || body.get("client_secret") !== opts.clientSecret) return send(401, { error: "invalid_client", error_description: "Invalid client credentials" });
      const grant = codes.get(body.get("code") ?? "");
      codes.delete(body.get("code") ?? "");
      if (!grant) return send(400, { error: "invalid_grant", error_description: "Code not valid" });
      if (body.get("redirect_uri") !== grant.redirectUri) return send(400, { error: "invalid_grant", error_description: "Incorrect redirect_uri" });
      const challenge = createHash("sha256").update(body.get("code_verifier") ?? "").digest("base64url");
      if (challenge !== grant.challenge) return send(400, { error: "invalid_grant", error_description: "PKCE verification failed" });
      const now = Math.floor(Date.now() / 1000) + clockOffsetSec;
      // Entra sends tid/oid/preferred_username and never email_verified.
      const extra =
        flavor === "google"
          ? { azp: opts.clientId, hd: "acme.com" }
          : flavor === "entra"
            ? { tid: "acme-tenant", oid: grant.user.sub, preferred_username: grant.user.email, ver: "2.0" }
            : { azp: opts.clientId, typ: "ID", preferred_username: grant.user.email?.split("@")[0], session_state: "s1" };
      const idToken = await new SignJWT({ ...grant.user, ...extra, nonce: grant.nonce })
        .setProtectedHeader({ alg: "RS256", kid: "k1" })
        .setIssuer(issuer())
        .setAudience(opts.clientId)
        .setIssuedAt(now)
        .setExpirationTime(now + 300)
        .sign(privateKey);
      return send(200, { access_token: "at", token_type: "Bearer", expires_in: 300, id_token: idToken, scope: "openid email profile" });
    }
    send(404, { error: "not_found" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const prefix = flavor === "keycloak" ? "/realms/acme" : flavor === "entra" ? "/acme-tenant/v2.0" : "";
  const issuer = () => `${base()}${prefix}`;

  return {
    issuer: issuer(),
    /** The person signs in at the provider; returns the URL the provider redirects back to. */
    approve(authorizationUrl: string, user: FakeUser): URL {
      const a = new URL(authorizationUrl);
      if (a.searchParams.get("code_challenge_method") !== "S256") throw new Error("PKCE S256 expected");
      const code = randomBytes(16).toString("hex");
      const redirectUri = a.searchParams.get("redirect_uri")!;
      codes.set(code, { user, nonce: a.searchParams.get("nonce")!, challenge: a.searchParams.get("code_challenge")!, redirectUri });
      const back = new URL(redirectUri);
      back.searchParams.set("code", code);
      back.searchParams.set("state", a.searchParams.get("state")!);
      if (flavor === "keycloak") {
        back.searchParams.set("iss", issuer());
        back.searchParams.set("session_state", "s1");
      }
      return back;
    },
    /** The provider refuses, e.g. the app isn't assigned to this person. */
    deny(authorizationUrl: string, description: string): URL {
      const a = new URL(authorizationUrl);
      const back = new URL(a.searchParams.get("redirect_uri")!);
      back.searchParams.set("error", "access_denied");
      back.searchParams.set("error_description", description);
      back.searchParams.set("state", a.searchParams.get("state")!);
      if (flavor === "keycloak") back.searchParams.set("iss", issuer());
      return back;
    },
    skewClock(seconds: number) {
      clockOffsetSec = seconds;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
