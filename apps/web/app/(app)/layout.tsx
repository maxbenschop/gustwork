import { can, canAnywhere, resolveRole } from "@gustwork/core";
import { auditStreams, evalRuns, evalSets, isHosted, mcpServers, organizations, reviewerVersions, sessions, users, workspaces } from "@gustwork/db";
import { and, asc, eq, lte, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { BudgetBanner } from "@/components/BudgetBanner";
import { CredentialBanner } from "@/components/CredentialBanner";
import { DeliveryBanner } from "@/components/DeliveryBanner";
import { GitHubBanner } from "@/components/GitHubBanner";
import { HostTermsProvider } from "@/components/HostTerms";
import { MenuKeys } from "@/components/MenuKeys";
import { Shortcuts } from "@/components/Shortcuts";
import { Tooltips } from "@/components/Tooltips";
import { Shell } from "@/components/Shell";
import type {
  SidebarAccount,
  SidebarData,
  SidebarWorkspace,
} from "@/components/Sidebar";
import { inVisibleWorkspaces } from "@/lib/access";
import { usedAdminPages } from "@/lib/admin-nav";
import {
  actAsAllowed,
  currentUser,
  customRoles,
  organization,
} from "@/lib/auth";
import { codeHost } from "@/lib/code-host";
import { db } from "@/lib/db";
import { needsYouCount } from "@/lib/notifications";
import { reviewCount } from "@/lib/reviews";
import { setupDone } from "@/lib/setup";

async function accountData(): Promise<SidebarAccount> {
  const [org, me, custom] = await Promise.all([
    organization(),
    currentUser(),
    customRoles(),
  ]);
  const people = actAsAllowed()
    ? (
        await db
          .select({ id: users.id, name: users.name, role: users.role })
          .from(users)
          .where(
            and(eq(users.organizationId, org.id), eq(users.status, "active")),
          )
          .orderBy(asc(users.name))
      ).map((u) => ({
        id: u.id,
        name: u.name,
        roleName: resolveRole(u.role, custom).name,
      }))
    : null;
  return {
    orgName: org.name,
    userId: me.id,
    userName: me.name,
    roleName: me.role.name,
    // A business unit's admin reads their units' part of the log (gustwork#217).
    canViewAuditLog: can(me, "view_audit_log") || (me.adminOf ?? []).length > 0,
    // Hosted: the install's health belongs to the operator console, not to any organization (HALL-54).
    canViewSystem: !isHosted() && can(me, "view_system"),
    hosted: isHosted(),
    people,
  };
}

/**
 * What shortens the Admin group (gustwork#198): whether Setup is done, and which Advanced pages
 * the organization has put something in. The rules are in lib/admin-nav.ts.
 *
 * This runs for everyone on every refresh of the frame, as often as every 800 ms while an agent
 * works (components/session/Live.tsx), so it is two small reads: the recorded setup steps rather
 * than the live checklist (`loadSetup` is for Admin → Setup and Home), and one row of `exists`.
 */
async function adminData(): Promise<SidebarData["admin"]> {
  const org = await organization();
  const has = (table: PgTable) => sql<boolean>`exists (select 1 from ${table})`;
  const [done, [facts]] = await Promise.all([
    setupDone(),
    db
      .select({ tools: has(mcpServers), reviewerVersions: has(reviewerVersions), evalSets: has(evalSets), evalRuns: has(evalRuns), auditStreams: has(auditStreams) })
      .from(organizations)
      .where(eq(organizations.id, org.id)),
  ]);
  return {
    setupDone: done,
    used: usedAdminPages({
      tools: !!facts?.tools,
      codeSearch: org.codeSearch,
      reviewerVersions: !!facts?.reviewerVersions,
      evalSets: !!facts?.evalSets,
      evalRuns: !!facts?.evalRuns,
      auditStreams: !!facts?.auditStreams,
      policy: org.policy,
      branchPattern: org.branchPattern,
      retention: org.retention,
      redaction: org.redaction,
      storeModelCallBodies: org.storeModelCallBodies,
    }),
  };
}

/** Sessions listed under each workspace in the sidebar; "View all" links to the rest. */
const SIDEBAR_SESSIONS = 8;

/** Workspaces the person may see, with their newest few sessions each (one query, ranked per workspace). */
async function workspaceData(): Promise<SidebarWorkspace[]> {
  if (!can(await currentUser(), "view_workspaces")) return [];
  const [wsScope, sessionScope] = await Promise.all([
    inVisibleWorkspaces(workspaces.id),
    inVisibleWorkspaces(sessions.workspaceId),
  ]);
  const ranked = db
    .select({
      id: sessions.id,
      title: sessions.title,
      workspaceId: sessions.workspaceId,
      rank: sql<number>`row_number() over (partition by ${sessions.workspaceId} order by ${sessions.createdAt} desc)`.as("rank"),
      total: sql<number>`(count(*) over (partition by ${sessions.workspaceId}))::int`.as("total"),
    })
    .from(sessions)
    .where(sessionScope)
    .as("ranked");
  const [ws, ss] = await Promise.all([
    db
      .select({ id: workspaces.id, name: workspaces.name })
      .from(workspaces)
      .where(wsScope)
      .orderBy(asc(workspaces.name)),
    db.select().from(ranked).where(lte(ranked.rank, SIDEBAR_SESSIONS)).orderBy(asc(ranked.rank)),
  ]);
  return ws.map((w) => {
    const mine = ss.filter((s) => s.workspaceId === w.id);
    return { ...w, sessions: mine.map((s) => ({ id: s.id, title: s.title })), sessionCount: Number(mine[0]?.total ?? 0) };
  });
}

/** The signed-in app: sidebar, command palette and the page panel. Sign-in, setup and invitations live in (auth) without it. */
export default async function AppLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const me = await currentUser();
  const [ws, account, admin, needsYou, reviews, host] = await Promise.all([
    workspaceData(),
    accountData(),
    adminData(),
    needsYouCount(me.id).catch(() => 0),
    can(me, "view_workspaces") ? reviewCount(me) : 0,
    codeHost(),
  ]);
  const sidebar: SidebarData = { workspaces: ws, account, admin, needsYou, reviews, canManageWorkspaces: canAnywhere(me, "manage_workspaces") };
  return (
    <HostTermsProvider kind={host.kind} web={host.web}>
      <a href="#content" className="skip-link">
        Skip to content
      </a>
      <Shortcuts />
      <MenuKeys />
      <Tooltips />
      <Shell sidebar={sidebar} canStartSessions={can(me, "start_sessions")}>
        <main className="content" id="content" tabIndex={-1}>
          <GitHubBanner />
          <CredentialBanner />
          <DeliveryBanner />
          <BudgetBanner />
          {children}
        </main>
      </Shell>
    </HostTermsProvider>
  );
}
