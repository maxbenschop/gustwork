import { can } from "@gustwork/core";
import { actorOf, mayOpenWorkspace, notifySession, sessions, withOrganization } from "@gustwork/db";
import { and, eq } from "drizzle-orm";
import { inVisibleWorkspaces } from "@/lib/access";
import { currentUser, denial } from "@/lib/auth";
import { currentOrganizationId, db } from "@/lib/db";
import { presenceOf, subscribe, type LiveEvent } from "@/lib/live";

export const dynamic = "force-dynamic";

const PING_MS = 25_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Server-sent events for one session: "data" when messages, activity, plans or
 * comments changed, and "presence" with who is here. Anyone who can open the
 * session's workspace can listen. The stream carries no content, only "reload"
 * signals and names, so every read still goes through the page's own permission checks.
 * Access is checked again on every ping: the stream closes within one ping of the listener
 * losing it (removed, made Viewer of nothing, taken out of the workspace's team).
 */
export async function GET(req: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  const blocked = await denial("view_workspaces");
  if (blocked) return new Response(blocked, { status: 403 });
  const { sessionId } = await params;
  if (!UUID.test(sessionId)) return new Response("not found", { status: 404 });
  // A session in a workspace of a team you are not in doesn't exist for you (docs/permissions.md).
  const [session] = await db
    .select({ id: sessions.id, workspaceId: sessions.workspaceId })
    .from(sessions)
    .where(and(eq(sessions.id, sessionId), await inVisibleWorkspaces(sessions.workspaceId)));
  if (!session) return new Response("not found", { status: 404 });
  const { id: userId } = await currentUser();
  const organizationId = await currentOrganizationId();
  // Outside the request's cache: what the person may do now, read from the database.
  const stillAllowed = () =>
    withOrganization(organizationId, async () => {
      const actor = await actorOf(db, userId);
      return !!actor && can(actor, "view_workspaces") && (await mayOpenWorkspace(db, actor, session.workspaceId));
    });
  const conn = new URL(req.url).searchParams.get("conn");

  const encoder = new TextEncoder();
  let close = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (text: string) => {
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          close();
        }
      };
      const send = (e: LiveEvent) => write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      const unsubscribe = subscribe(sessionId, send);
      // Comments keep proxies from closing an idle stream. Each ping checks access again first.
      const ping = setInterval(() => {
        void stillAllowed().then(
          (ok) => (ok ? write(": ping\n\n") : close()),
          (err) => {
            // Closed rather than trusted: the page reconnects, and the connect checks again.
            console.error("[live] access check failed", err);
            close();
          },
        );
      }, PING_MS);
      let closed = false;
      close = () => {
        if (closed) return;
        closed = true;
        clearInterval(ping);
        unsubscribe();
        // The tab is gone: tell everyone now instead of waiting for its heartbeat to go stale.
        if (conn && /^[\w-]{8,64}$/.test(conn)) void notifySession(db, { s: sessionId, k: "presence", left: conn });
        try {
          controller.close();
        } catch {}
      };
      req.signal.addEventListener("abort", close);
      write("retry: 2000\n\n");
      send(presenceOf(sessionId));
    },
    cancel() {
      close();
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" },
  });
}
