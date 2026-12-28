import { api, baseUrl, json } from "@/lib/api";
import { runDetail, runDetailForService } from "@/lib/cli";

type Ctx = { params: Promise<{ runId: string }> };
const after = (req: Request) => Number(new URL(req.url).searchParams.get("after")) || 0;

/** `gustwork watch`: the run and its events after `?after=<event id>`. The CLI polls this; so may a service account token with `runs:read`. */
export const GET = api(
  async (actor, req, ctx: Ctx) => json(await runDetail(actor, (await ctx.params).runId, after(req), await baseUrl(req))),
  {
    scope: "runs:read",
    handler: async (caller, req, ctx: Ctx) => json(await runDetailForService(caller, (await ctx.params).runId, after(req), await baseUrl(req))),
  },
);
