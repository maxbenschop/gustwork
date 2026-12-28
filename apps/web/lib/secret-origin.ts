import { UserError } from "./result";

/** The scheme, host and port of a URL, or null when it isn't one. */
function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** Whether two URLs point at the same server (scheme, host and port). False when either isn't a URL. */
export function sameOrigin(a: string, b: string): boolean {
  const x = originOf(a);
  return x !== null && x !== "null" && x === originOf(b);
}

/**
 * A stored secret may only go to the server it was saved for. Throws, on `field`, when the form
 * would keep using a stored secret (none typed, not cleared) while pointing at another server,
 * so the secret has to be typed again by someone who knows it.
 */
export function assertSecretStaysHome(o: { hasStored: boolean; storedUrl: string; url: string; field: string; what: string }): void {
  if (!o.hasStored || sameOrigin(o.storedUrl, o.url)) return;
  throw new UserError(`The URL now points to another server, and the stored ${o.what} is only used for the server it was saved for. Enter the ${o.what} again, or remove it.`, o.field);
}
