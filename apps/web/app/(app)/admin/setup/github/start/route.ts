import { randomBytes } from "node:crypto";
import { appCreationUrl, appManifest, githubUrls, likelyUnreachableFromGitHub, manifestFormHtml } from "@gustwork/forge-github";
import { isHosted } from "@gustwork/db";
import { cookies } from "next/headers";
import { authorize, organization } from "@/lib/auth";
import { STATE_COOKIE, STATE_PATH, backToSetup, gustworkUrl, type ManifestState } from "@/lib/github-flow";

/**
 * Step 1 of "Connect GitHub": posts Gustwork's App manifest to GitHub. GitHub only
 * accepts the manifest as a form post from the browser, so this returns a page
 * that submits itself.
 */
export async function POST(req: Request) {
  try {
    await authorize("manage_github");
    // Hosted: one shared App for every organization (HALL-50); "Connect GitHub" installs it instead.
    if (isHosted()) throw new Error("Hosted Gustwork uses the shared Gustwork GitHub App. Press Connect GitHub to install it.");
    const fd = await req.formData();
    const urls = githubUrls(String(fd.get("server") ?? ""));
    // Hosted: a GitHub server address is a URL our servers would then call (docs/hosted.md section 3).
    if (isHosted() && urls.api !== githubUrls().api) throw new Error("Hosted Gustwork connects to github.com only. GitHub Enterprise Server needs a self-hosted install.");
    const org = fd.get("owner") === "org" ? String(fd.get("org") ?? "").trim() : "";
    if (fd.get("owner") === "org" && !org) throw new Error("Enter the name of the GitHub organization to create the App in.");
    const name = String(fd.get("name") ?? "").trim() || `Gustwork ${randomBytes(2).toString("hex")}`;
    const base = gustworkUrl(req, (await organization()).baseUrl);
    const state = randomBytes(16).toString("hex");
    const value: ManifestState = { state, web: urls.web, api: urls.api };
    (await cookies()).set(STATE_COOKIE, JSON.stringify(value), {
      httpOnly: true,
      sameSite: "lax",
      secure: base.startsWith("https://"),
      path: STATE_PATH,
      maxAge: 3600,
    });
    // A name GitHub can't reach (VPN, Tailscale, internal DNS) starts without a webhook, polling instead (HALL-157).
    const webhook = !(await likelyUnreachableFromGitHub(base));
    const html = manifestFormHtml(appCreationUrl(urls, org, state), appManifest({ gustworkUrl: base, name, webhook }), name, req.headers.get("x-nonce"));
    return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  } catch (err) {
    return backToSetup(req, { error: err });
  }
}
