import { notifications } from "@gustwork/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { currentUser, organization } from "@/lib/auth";
import { db } from "@/lib/db";
import { baseUrl } from "@/lib/sign-in";

/**
 * Opening an item (from the inbox, an email or Slack) marks it read, which cancels its
 * pending sends, and goes to what it is about. Only your own items.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const me = await currentUser();
  const [row] = await db
    .update(notifications)
    .set({ readAt: new Date(), emailAt: null, slackAt: null })
    .where(and(eq(notifications.id, id), eq(notifications.userId, me.id)))
    .returning({ href: notifications.href })
    .catch(() => []);
  // Only ever redirect inside Gustwork.
  const href = row?.href.startsWith("/") && !row.href.startsWith("//") ? row.href : "/inbox";
  // Not req.url: behind a proxy that is the address the server listens on (http://0.0.0.0:3000).
  return NextResponse.redirect(new URL(href, await baseUrl(await organization())));
}
