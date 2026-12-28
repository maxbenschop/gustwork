import { api, json } from "@/lib/api";
import { cancelRunFor } from "@/lib/work";

/** `gustwork cancel <run>`: cancels a queued or running run. */
export const POST = api(async (actor, _req, ctx: { params: Promise<{ runId: string }> }) => {
  const { runId } = await ctx.params;
  const { cancelled } = await cancelRunFor(actor, runId, "cli");
  return json({ cancelled, message: cancelled ? "Cancelled." : "That run already finished, so there's nothing to cancel." });
});
