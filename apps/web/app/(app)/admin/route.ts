import { NextResponse } from "next/server";
import { firstAdminPage } from "@/lib/admin-nav";
import { currentUser, organization } from "@/lib/auth";
import { setupDone } from "@/lib/setup";
import { baseUrl } from "@/lib/sign-in";

/** /admin has no page of its own: people type it, or get it by shortening an admin address (gustwork#344). */
export async function GET() {
  await currentUser();
  // Not req.url: behind a proxy that is the address the server listens on (http://0.0.0.0:3000).
  return NextResponse.redirect(new URL(firstAdminPage(await setupDone()).href, await baseUrl(await organization())));
}
