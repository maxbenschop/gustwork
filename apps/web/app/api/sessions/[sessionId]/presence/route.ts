import { check, parseBeat, sameOrigin, type PresenceBeat } from "@gustwork/core";
import { notifySession, sessions } from "@gustwork/db";
import { and, eq } from "drizzle-orm";
import { inVisibleWorkspaces } from "@/lib/access";
import { currentUser } from "@/lib/auth";
import { db } from "@/lib/db";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A tab's presence heartbeat: where the person is looking and what they are doing.
 * Who they are comes from the server, never from the request body.
 */
export async function POST(req: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  const user = await currentUser();
  if (!check(user, "view_workspaces").allowed) return new Response(null, { status: 403 });
  // Heartbeats are sent with fetch from our own pages; refuse anything a browser sends from another site.
  if (!sameOrigin(req.headers.get("origin"), req.headers.get("x-forwarded-host") ?? req.headers.get("host"))) return new Response(null, { status: 403 });
  const { sessionId } = await params;
  const beat = parseBeat(await req.json().catch(() => null), Date.now());
  if (!beat || !UUID.test(sessionId)) return new Response(null, { status: 400 });
  const [session] = await db.select({ id: sessions.id }).from(sessions).where(and(eq(sessions.id, sessionId), await inVisibleWorkspaces(sessions.workspaceId)));
  if (!session) return new Response(null, { status: 404 });
  const full: PresenceBeat = { ...beat, userId: user.id, name: user.name };
  await notifySession(db, { s: sessionId, k: "presence", beat: full });
  return new Response(null, { status: 204 });
}
