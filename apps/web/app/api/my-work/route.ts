import { currentUser, denial } from "@/lib/auth";
import { signature } from "@/lib/my-work";
import { loadMyWork } from "@/lib/my-work-data";

export const dynamic = "force-dynamic";

/** What Home polls for live updates: one entry per row (lib/my-work.ts `signature`), no times. */
export async function GET() {
  if (await denial("view_workspaces")) return Response.json({ error: "forbidden" }, { status: 403 });
  const me = await currentUser();
  const work = await loadMyWork(me.id);
  return Response.json({ rows: signature(work) }, { headers: { "cache-control": "no-store" } });
}
