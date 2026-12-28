import { ForbiddenError } from "@gustwork/core";
import { decryptSecret, isHosted } from "@gustwork/db";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { audit } from "@/lib/audit";
import { authorize, organization } from "@/lib/auth";
import { db } from "@/lib/db";
import { claimFound, claimMessage, parseInstallationId, type FoundInstallations } from "@/lib/github-claim";
import { APPROVAL_COOKIE_PATH, FOUND_COOKIE } from "@/lib/github-hosted";
import { baseUrl } from "@/lib/sign-in";

/**
 * Hosted (HALL-61): claims one of the installations "Find installations" listed. The list in the
 * sealed cookie is what the admin proved, minutes ago, with their own GitHub sign-in; it is theirs
 * and this organization's only, and is cleared once used.
 */
export async function POST(req: Request) {
  const org = await organization();
  const base = await baseUrl(org);
  const back = (q: { error?: string; notice?: string }) => {
    const url = new URL("/admin/setup", base);
    if (q.error) url.searchParams.set("error", q.error.slice(0, 300));
    if (q.notice) url.searchParams.set("notice", q.notice);
    url.hash = "github";
    const res = NextResponse.redirect(url, 303);
    res.cookies.set(FOUND_COOKIE, "", { path: APPROVAL_COOKIE_PATH, maxAge: 0 });
    return res;
  };
  try {
    const actor = await authorize("manage_github");
    if (!isHosted()) return back({ error: "Only hosted organizations connect the shared GitHub App." });
    let found: FoundInstallations | null = null;
    try {
      const raw = (await cookies()).get(FOUND_COOKIE)?.value;
      found = raw ? (JSON.parse(decryptSecret(raw)) as FoundInstallations) : null;
    } catch {
      found = null;
    }
    const form = await req.formData();
    const outcome = await claimFound(db, found, { organizationId: actor.organizationId, userId: actor.id, installationId: parseInstallationId(String(form.get("installationId") ?? "")) });
    if (outcome.result === "bad_state") return back({ error: "That list of installations has expired or isn't yours. Press Find installations again." });
    if (outcome.result === "unknown" || outcome.result === "not_admin") return back({ error: claimMessage(outcome) });
    const target = { type: "github_installation", id: String(outcome.installationId), name: outcome.account.login };
    if (outcome.result === "claimed") {
      await audit(actor, { action: "github.installation_claimed", target, data: { githubLogin: outcome.github.login, found: true } });
      return back({ notice: "github-claimed" });
    }
    if (outcome.result === "already") return back({ notice: "github-already" });
    await audit(actor, { action: "github.installation_refused", target, data: { reason: outcome.result, githubLogin: outcome.github.login } });
    return back({ error: claimMessage(outcome) });
  } catch (err) {
    if (err instanceof ForbiddenError) return back({ error: err.message });
    console.error("[github] claiming a found installation failed", err);
    return back({ error: "Gustwork couldn't connect GitHub. Try again." });
  }
}
