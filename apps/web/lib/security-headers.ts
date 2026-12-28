/**
 * The security headers the web app sends (docs/security.md, "Browser security headers").
 * HSTS is not here: only what terminates TLS knows the address is HTTPS for good, so the
 * installer's Caddyfile sends it (deploy/install.sh) and other installs add it at their proxy.
 */

type Header = { key: string; value: string };

/** Sent on every response, static files included (next.config.ts). */
const EVERYWHERE: Header[] = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  // Nothing frames Gustwork. X-Frame-Options says the same to browsers and scanners that don't read frame-ancestors.
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
];

/** Pages whose address holds a sign-in secret. They also say so in their metadata; the two must agree. */
export const NO_REFERRER = ["/auth/email", "/sign-up/verify"];

/** For `headers()` in next.config.ts, where a later match overrides an earlier one. */
export const securityHeaders = () => [
  { source: "/:path*", headers: EVERYWHERE },
  ...NO_REFERRER.map((source) => ({ source, headers: [{ key: "Referrer-Policy", value: "no-referrer" }] })),
];

/**
 * The full policy, enforced: proxy.ts sends it as Content-Security-Policy with a fresh nonce on every
 * response it handles. Next.js reads the nonce from the header of the same name on the request and
 * puts it on its own scripts; that needs pages rendered per request, which the root layout's
 * `dynamic = "force-dynamic"` makes them. It repeats `frame-ancestors 'none'` so framing stays refused
 * whichever of this and next.config.ts's header a response ends up with.
 *
 * - `connect-src` allows a WebSocket to any host: the browser terminal's address (GUSTWORK_ATTACH_URL)
 *   is a worker's setting, can differ per worker, and the web app only learns it from a run. Sending
 *   data out that way first needs a script to run, which `script-src` refuses.
 * - `style-src` allows inline styles: components use `style`, and xterm adds <style> elements.
 * - There is no `form-action`: "Create the App" posts to the GitHub server an admin named, sign-in
 *   redirects to an identity provider, and browsers also apply it to where a form's answer redirects.
 */
export const contentSecurityPolicy = (nonce: string, dev = process.env.NODE_ENV === "development") =>
  [
    "default-src 'self'",
    // React's development build uses eval for its error stacks; production doesn't.
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    "connect-src 'self' ws: wss:",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
