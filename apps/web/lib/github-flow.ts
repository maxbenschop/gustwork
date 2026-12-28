import "server-only";
import { ForbiddenError } from "@gustwork/core";

/** The state cookie that ties GitHub's redirect to the person who started the flow. */
export const STATE_COOKIE = "gustwork_github_manifest";
export const STATE_PATH = "/admin/setup/github";

export interface ManifestState {
  state: string;
  web: string;
  api: string;
}

/**
 * Gustwork's public address, which GitHub redirects back to: the address saved under
 * Admin → Security (or GUSTWORK_URL) when there is one, else what the request says.
 */
export function gustworkUrl(req: Request, saved?: string | null): string {
  if (saved) return saved.replace(/\/+$/, "");
  if (process.env.GUSTWORK_URL) return process.env.GUSTWORK_URL.replace(/\/+$/, "");
  const url = new URL(req.url);
  const proto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() || url.protocol.replace(":", "");
  const host = req.headers.get("x-forwarded-host")?.split(",")[0]?.trim() || req.headers.get("host") || url.host;
  return `${proto}://${host}`;
}

/** Back to the GitHub step with a message: errors show in a banner there. */
export function backToSetup(req: Request, opts: { error?: unknown; notice?: string; step?: string } = {}): Response {
  const url = new URL("/admin/setup", gustworkUrl(req));
  if (opts.error !== undefined) {
    const msg = opts.error instanceof ForbiddenError || opts.error instanceof Error ? opts.error.message : String(opts.error);
    url.searchParams.set("error", msg.slice(0, 300));
  }
  if (opts.notice) url.searchParams.set("notice", opts.notice);
  url.hash = opts.step ?? "github";
  return Response.redirect(url, 303);
}
