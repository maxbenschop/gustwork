import { checkIn, DOC_SOURCE_LABELS, docSourceWhere } from "@gustwork/core";
import { decryptSecret, docSources, sealSecret } from "@gustwork/db";
import { exchangeCode } from "@gustwork/docs-connectors/oauth";
import { and, eq } from "drizzle-orm";
import { NextResponse, type NextRequest } from "next/server";
import { assertWorkspace, isUuid } from "@/lib/access";
import { withAudit } from "@/lib/audit";
import { currentUser, organization } from "@/lib/auth";
import { db } from "@/lib/db";
import { DOCS_ERROR_COOKIE, DOCS_OAUTH_COOKIE, docsOAuthApp, docsRedirectUri, OAUTH_CALLBACK_PATH, sourceConfig, type DocsOAuthPending } from "@/lib/docs-oauth";
import { enqueueDocsSync } from "@/lib/queue";
import { baseUrl } from "@/lib/sign-in";

const MAX_AGE_MS = 10 * 60_000;

/**
 * Where Notion, Atlassian and Google send the browser back after someone connects a docs
 * source (#72). Checks the state and that the same person, still allowed to manage the
 * workspace, is back; trades the code for tokens; stores them encrypted on a new source
 * (or the one being reconnected) and queues a sync. Failures go back to the Docs tab.
 */
export async function GET(req: NextRequest) {
  const base = await baseUrl(await organization());
  let pending: DocsOAuthPending | null = null;
  try {
    pending = JSON.parse(decryptSecret(req.cookies.get(DOCS_OAUTH_COOKIE)?.value ?? "")) as DocsOAuthPending;
  } catch {
    pending = null;
  }
  const done = (error?: string) => {
    const path = pending && isUuid(pending.workspaceId) ? `/w/${pending.workspaceId}?tab=docs${error ? "&connect=failed" : ""}` : "/";
    const res = NextResponse.redirect(new URL(path, base));
    res.cookies.delete({ name: DOCS_OAUTH_COOKIE, path: OAUTH_CALLBACK_PATH });
    if (error) res.cookies.set(DOCS_ERROR_COOKIE, error.slice(0, 500), { httpOnly: true, sameSite: "lax", path: "/", maxAge: 60 });
    return res;
  };
  if (!pending || Date.now() - pending.at > MAX_AGE_MS) return done("Connecting took too long or was started in another browser. Try again.");
  const label = DOC_SOURCE_LABELS[pending.kind];
  const params = req.nextUrl.searchParams;
  if (params.get("state") !== pending.state) return done(`${label} sent back a response Gustwork didn't ask for. Try again.`);
  if (params.get("error")) return done(params.get("error") === "access_denied" ? `Gustwork wasn't given access to ${label}.` : `${label} didn't connect (${params.get("error_description") ?? params.get("error")}).`);
  const code = params.get("code");
  if (!code) return done(`${label} sent no authorization code. Try again.`);

  try {
    const actor = await currentUser();
    if (actor.id !== pending.userId) return done("You were signed in as someone else when connecting started. Try again.");
    const ws = await assertWorkspace(actor, pending.workspaceId);
    if (!checkIn(actor, "manage_workspaces", { teamId: ws.teamId }).allowed) return done("Connecting docs sources needs Manage workspaces.");
    const setup = docsOAuthApp(pending.kind);
    if ("missing" in setup) return done(setup.missing);

    const { credentials, account } = await exchangeCode(pending.kind, setup.app, code, docsRedirectUri(base));
    const config = sourceConfig(pending, account);
    const credentialsEnc = await sealSecret(db, actor.organizationId, JSON.stringify(credentials));
    const kind = pending.kind;
    const where = docSourceWhere({ kind, config });
    const target = { type: "workspace", id: ws.id, name: ws.name } as const;

    let sourceId: string;
    if (pending.sourceId) {
      const id = pending.sourceId;
      const updated = await withAudit(
        actor,
        (tx) =>
          tx
            .update(docSources)
            .set({ config, credentialsEnc, connectedBy: actor.id, status: "syncing", error: null, errorKind: null })
            .where(and(eq(docSources.id, id), eq(docSources.workspaceId, ws.id), eq(docSources.kind, kind)))
            .returning({ id: docSources.id, name: docSources.name }),
        (rows) => (rows[0] ? { action: "workspace.docs_reconnected", target, data: { source: rows[0].name, kind, where, as: account.who } } : null),
      );
      if (!updated[0]) return done("That docs source was disconnected meanwhile. Connect it again.");
      sourceId = updated[0].id;
    } else {
      const name = pending.name || where;
      const created = await withAudit(
        actor,
        async (tx) => (await tx.insert(docSources).values({ workspaceId: ws.id, kind, name, config, credentialsEnc, connectedBy: actor.id }).returning({ id: docSources.id }))[0]!,
        { action: "workspace.docs_connected", target, data: { source: name, kind, where, as: account.who } },
      );
      sourceId = created.id;
    }
    await enqueueDocsSync(sourceId);
    return done();
  } catch (e) {
    return done(e instanceof Error ? e.message : `${label} didn't connect.`);
  }
}
