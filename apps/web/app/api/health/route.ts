import { sql } from "drizzle-orm";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

/**
 * Liveness for container healthchecks, the installer and `gustwork doctor` (docs/install.md):
 * 200 once the app can query its database. It answers without a session (proxy.ts) and says
 * nothing but "ok".
 */
export async function GET() {
  try {
    await db.execute(sql`select 1`);
    return Response.json({ ok: true });
  } catch {
    return Response.json({ ok: false }, { status: 503 });
  }
}
