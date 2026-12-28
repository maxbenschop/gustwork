/**
 * The browser half of passkeys: turns the JSON options from the server into what
 * navigator.credentials wants, and the credential the authenticator returns back into JSON.
 * Client components only. The server half is @gustwork/auth (passkeys.ts).
 */
import type { AuthenticationResponseJSON, PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON, RegistrationResponseJSON } from "@gustwork/auth/webauthn-types";

const toBytes = (b64url: string) => {
  const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(b64url.length / 4) * 4, "=");
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
};
const toB64url = (buf: ArrayBuffer | null | undefined) => {
  if (!buf) return undefined;
  let s = "";
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export const passkeysSupported = () => typeof window !== "undefined" && typeof window.PublicKeyCredential === "function" && Boolean(navigator.credentials);

/** Why the browser stopped, in words for the person; null when they simply cancelled. */
export function passkeyError(e: unknown, what: "sign_in" | "add"): string | null {
  const name = e instanceof DOMException ? e.name : "";
  if (name === "NotAllowedError" || name === "AbortError") return null;
  if (name === "InvalidStateError") return "This device already has a passkey for your account.";
  if (name === "SecurityError") return "Your browser refused passkeys on this address. Gustwork must be opened at its own URL, over https.";
  if (name === "NotSupportedError") return "This browser or device can't make passkeys.";
  return what === "sign_in" ? "Your device didn't sign you in. Try again." : "Your device didn't make a passkey. Try again.";
}

export async function createPasskey(options: PublicKeyCredentialCreationOptionsJSON): Promise<RegistrationResponseJSON> {
  const cred = (await navigator.credentials.create({
    publicKey: {
      ...options,
      challenge: toBytes(options.challenge),
      user: { ...options.user, id: toBytes(options.user.id) },
      excludeCredentials: options.excludeCredentials?.map((c) => ({ ...c, id: toBytes(c.id), transports: c.transports as AuthenticatorTransport[] | undefined })),
    } as PublicKeyCredentialCreationOptions,
  })) as PublicKeyCredential | null;
  if (!cred) throw new DOMException("No passkey", "NotAllowedError");
  const r = cred.response as AuthenticatorAttestationResponse;
  return {
    id: cred.id,
    rawId: toB64url(cred.rawId)!,
    type: "public-key",
    authenticatorAttachment: (cred.authenticatorAttachment ?? undefined) as RegistrationResponseJSON["authenticatorAttachment"],
    clientExtensionResults: cred.getClientExtensionResults(),
    response: {
      clientDataJSON: toB64url(r.clientDataJSON)!,
      attestationObject: toB64url(r.attestationObject)!,
      transports: (typeof r.getTransports === "function" ? r.getTransports() : []) as RegistrationResponseJSON["response"]["transports"],
    },
  };
}

export async function getPasskey(options: PublicKeyCredentialRequestOptionsJSON): Promise<AuthenticationResponseJSON> {
  const cred = (await navigator.credentials.get({
    publicKey: {
      ...options,
      challenge: toBytes(options.challenge),
      allowCredentials: options.allowCredentials?.map((c) => ({ ...c, id: toBytes(c.id), transports: c.transports as AuthenticatorTransport[] | undefined })),
    } as PublicKeyCredentialRequestOptions,
  })) as PublicKeyCredential | null;
  if (!cred) throw new DOMException("No passkey", "NotAllowedError");
  const r = cred.response as AuthenticatorAssertionResponse;
  return {
    id: cred.id,
    rawId: toB64url(cred.rawId)!,
    type: "public-key",
    authenticatorAttachment: (cred.authenticatorAttachment ?? undefined) as AuthenticationResponseJSON["authenticatorAttachment"],
    clientExtensionResults: cred.getClientExtensionResults(),
    response: {
      clientDataJSON: toB64url(r.clientDataJSON)!,
      authenticatorData: toB64url(r.authenticatorData)!,
      signature: toB64url(r.signature)!,
      userHandle: toB64url(r.userHandle),
    },
  };
}
