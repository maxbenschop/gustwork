import { api, baseUrl, json } from "@/lib/api";
import { listRuns, listRunsForService } from "@/lib/cli";

/** `gustwork ls`: your runs, newest first. `?all=1` for everyone's. A service account token with `runs:read` gets every run its workspaces have. */
export const GET = api(
  async (actor, req) => {
    const q = new URL(req.url).searchParams;
    return json(await listRuns(actor, { all: q.get("all") === "1", limit: Number(q.get("limit")) || 20 }, await baseUrl(req)));
  },
  {
    scope: "runs:read",
    handler: async (caller, req) => json(await listRunsForService(caller, { limit: Number(new URL(req.url).searchParams.get("limit")) || 20 }, await baseUrl(req))),
  },
);
