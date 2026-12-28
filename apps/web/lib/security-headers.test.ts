/** The headers every response carries, resolved the way Next.js does: each match in order, the last value wins. */
import { describe, expect, it } from "vitest";
import config from "../next.config";
import { contentSecurityPolicy } from "./security-headers";

const sent = async (path: string) => {
  const out: Record<string, string> = {};
  for (const rule of await config.headers!()) {
    if (rule.source !== "/:path*" && rule.source !== path) continue;
    for (const h of rule.headers) out[h.key.toLowerCase()] = h.value;
  }
  return out;
};

describe("security headers", () => {
  it("are on every response, and Next.js doesn't name itself", async () => {
    expect(await sent("/w/abc")).toEqual({
      "x-content-type-options": "nosniff",
      "content-security-policy": "frame-ancestors 'none'",
      "x-frame-options": "DENY",
      "referrer-policy": "strict-origin-when-cross-origin",
    });
    expect(config.poweredByHeader).toBe(false);
  });

  it("send no referrer at all from pages with a secret in their address", async () => {
    for (const path of ["/auth/email", "/sign-up/verify"]) expect(await sent(path)).toMatchObject({ "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" });
  });
});

describe("contentSecurityPolicy", () => {
  it("runs only scripts with the nonce, and lets the terminal's WebSocket connect", () => {
    const policy = contentSecurityPolicy("abc", false);
    expect(policy).toContain("script-src 'self' 'nonce-abc' 'strict-dynamic';");
    expect(policy).toContain("connect-src 'self' ws: wss:;");
    expect(policy).not.toContain("unsafe-eval");
    // It replaces next.config.ts's frame-ancestors header on the responses proxy.ts handles.
    expect(policy).toContain("frame-ancestors 'none'");
  });
});
