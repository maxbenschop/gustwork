import { readiness } from "@/lib/health";

/** Readiness: 200 when the database is reachable and its schema is current, 503 with the failing check otherwise. */
export const dynamic = "force-dynamic";

export async function GET() {
  const r = await readiness();
  return Response.json(r, { status: r.status === "ok" ? 200 : 503, headers: { "cache-control": "no-store" } });
}
