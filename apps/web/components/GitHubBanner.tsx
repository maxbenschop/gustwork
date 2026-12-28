import { TriangleAlert } from "lucide-react";
import Link from "next/link";
import { codeHost } from "@/lib/code-host";
import { githubMode } from "@/lib/github";
import { DismissibleBanner } from "./DismissibleBanner";

/**
 * Warns on every page while GitHub is connected with a personal token, or not at all.
 * Each browser can dismiss it; it comes back when the connection changes.
 */
export async function GitHubBanner() {
  const host = await codeHost();
  // GitLab, Bitbucket and Azure DevOps have no GitHub App to prefer: nothing to warn about once they work.
  const tokenHost = host.kind !== "github";
  if (tokenHost && host.connected) return null;
  const mode = tokenHost ? "none" : await githubMode();
  if (mode === "app") return null;
  const t = host.terms;
  return (
    <DismissibleBanner storageKey={`gustwork.dismissed.github-banner.${tokenHost ? host.kind : mode}`} tone="warn">
      <TriangleAlert size={15} aria-hidden />
      <div>
        <strong>{mode === "token" ? "GitHub is connected with a personal token." : `${t.name} is not connected.`}</strong>
        {mode === "token"
          ? "Fine for development: agents never see it. But it is long-lived and reaches every repository you can, so connect the GitHub App before using Gustwork on real code. "
          : `Runs can't clone or open ${t.changes} yet. `}
        <Link href="/admin/setup#github" className="link" style={{ color: "inherit", textDecoration: "underline" }}>
          Connect {t.name}
        </Link>
      </div>
    </DismissibleBanner>
  );
}
