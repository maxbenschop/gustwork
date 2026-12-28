import { backToSetup } from "@/lib/github-flow";

/**
 * Step 3: GitHub sends the person here after they install the App (or change its
 * repositories). Nothing in the request is trusted: the setup page asks GitHub
 * itself which repositories the App can reach.
 */
export async function GET(req: Request) {
  const action = new URL(req.url).searchParams.get("setup_action");
  return backToSetup(req, { notice: action === "update" ? "github-updated" : "github-installed", step: "workspace" });
}
