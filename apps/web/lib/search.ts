import "server-only";
import { codeHostTerms } from "@gustwork/core";
import { messages, planVersions, plans, runs, sessions, workspaces } from "@gustwork/db";
import { and, desc, eq, ilike, or, sql } from "drizzle-orm";
import { inVisibleRuns, inVisibleWorkspaces } from "./access";
import { codeHostKinds, workspaceHosts } from "./code-host";
import { db } from "./db";
import { blueprintLabel } from "./labels";

/** A LIKE pattern that matches `term` literally anywhere. */
export const likePattern = (term: string) => `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/**
 * Full search for the search page: names and titles, plus the text of messages and plans,
 * limited to the workspaces the signed-in person may see.
 * Snippets come from the newest matching message or plan version.
 */
export async function searchAll(term: string) {
  const like = likePattern(term);
  const [wsScope, sessionScope, runScope] = await Promise.all([inVisibleWorkspaces(workspaces.id), inVisibleWorkspaces(sessions.workspaceId), inVisibleRuns()]);
  const inMessage = and(eq(messages.sessionId, sessions.id), ilike(messages.content, like), runScope);
  const messageHit = sql<string | null>`(select ${messages.content} from ${messages} where ${inMessage} order by ${messages.createdAt} desc limit 1)`;
  const planHit = sql<string | null>`(select ${planVersions.content} from ${planVersions} where ${planVersions.planId} = ${plans.id} and ${planVersions.content} ilike ${like} order by ${planVersions.version} desc limit 1)`;
  const [ws, ss, ps] = await Promise.all([
    db.select().from(workspaces).where(and(or(ilike(workspaces.name, like), ilike(workspaces.repo, like)), wsScope)).orderBy(workspaces.name).limit(20),
    db
      .select({ s: sessions, wsName: workspaces.name, hit: messageHit })
      .from(sessions)
      .innerJoin(workspaces, eq(sessions.workspaceId, workspaces.id))
      .where(and(or(ilike(sessions.title, like), sql`exists (select 1 from ${messages} where ${inMessage})`), sessionScope))
      .orderBy(desc(sessions.createdAt))
      .limit(30),
    db
      .select({ p: plans, s: sessions, wsName: workspaces.name, hit: planHit })
      .from(plans)
      .innerJoin(sessions, eq(plans.sessionId, sessions.id))
      .innerJoin(workspaces, eq(sessions.workspaceId, workspaces.id))
      .where(and(or(ilike(plans.title, like), sql`exists (select 1 from ${planVersions} where ${planVersions.planId} = ${plans.id} and ${planVersions.content} ilike ${like})`), sessionScope))
      .orderBy(desc(plans.createdAt))
      .limit(30),
  ]);
  return { workspaces: ws, sessions: ss, plans: ps };
}

export interface PaletteResult {
  kind: "workspace" | "session" | "plan" | "run";
  title: string;
  detail: string;
  href: string;
}

/** Quick title matches for the command palette: a few of each kind, from the workspaces the person may see. */
export async function paletteSearch(term: string): Promise<PaletteResult[]> {
  const like = likePattern(term);
  const [wsScope, sessionScope, runScope] = await Promise.all([inVisibleWorkspaces(workspaces.id), inVisibleWorkspaces(sessions.workspaceId), inVisibleWorkspaces(runs.workspaceId)]);
  // Results mix workspaces (gustwork#212): each run in its own host's words, each workspace named by host when there are several.
  const [hostOf, kinds] = await Promise.all([workspaceHosts(), codeHostKinds()]);
  const several = kinds.length > 1;
  const [ws, ss, ps, rs] = await Promise.all([
    db.select().from(workspaces).where(and(or(ilike(workspaces.name, like), ilike(workspaces.repo, like)), wsScope)).orderBy(workspaces.name).limit(5),
    db
      .select({ s: sessions, wsName: workspaces.name })
      .from(sessions)
      .innerJoin(workspaces, eq(sessions.workspaceId, workspaces.id))
      .where(and(ilike(sessions.title, like), sessionScope))
      .orderBy(desc(sessions.createdAt))
      .limit(6),
    db
      .select({ p: plans, s: sessions, wsName: workspaces.name })
      .from(plans)
      .innerJoin(sessions, eq(plans.sessionId, sessions.id))
      .innerJoin(workspaces, eq(sessions.workspaceId, workspaces.id))
      .where(and(ilike(plans.title, like), sessionScope))
      .orderBy(desc(plans.createdAt))
      .limit(5),
    db
      .select({ r: runs, wsName: workspaces.name, sessionTitle: sessions.title })
      .from(runs)
      .innerJoin(workspaces, eq(runs.workspaceId, workspaces.id))
      .leftJoin(sessions, eq(runs.sessionId, sessions.id))
      .where(and(or(ilike(runs.branch, like), ilike(runs.prUrl, like), ilike(runs.blueprint, like), ilike(sessions.title, like)), runScope))
      .orderBy(desc(runs.createdAt))
      .limit(5),
  ]);
  return [
    ...ws.map((w) => ({ kind: "workspace" as const, title: w.name, detail: several ? `${w.repo} · ${codeHostTerms(hostOf(w.id)).name}` : w.repo, href: `/w/${w.id}` })),
    ...ss.map(({ s, wsName }) => ({ kind: "session" as const, title: s.title, detail: wsName, href: `/w/${s.workspaceId}/s/${s.id}` })),
    ...ps.map(({ p, s, wsName }) => ({ kind: "plan" as const, title: p.title, detail: wsName, href: `/w/${s.workspaceId}/s/${s.id}` })),
    ...rs.map(({ r, wsName, sessionTitle }) => ({
      kind: "run" as const,
      title: `${blueprintLabel(r.blueprint, codeHostTerms(hostOf(r.workspaceId)))}${sessionTitle ? `: ${sessionTitle}` : r.branch ? ` on ${r.branch}` : ""}`,
      detail: wsName,
      href: `/runs/${r.id}`,
    })),
  ];
}

/**
 * The part of `text` around the first match of `term`, split so the match can be highlighted.
 * Newlines are collapsed; null when the term isn't in the text.
 */
export function snippet(text: string | null | undefined, term: string, radius = 70): { before: string; match: string; after: string } | null {
  if (!text || !term) return null;
  const flat = text.replace(/\s+/g, " ").trim();
  const i = flat.toLowerCase().indexOf(term.toLowerCase());
  if (i < 0) return null;
  const start = Math.max(0, i - radius);
  const end = Math.min(flat.length, i + term.length + radius);
  return {
    before: `${start > 0 ? "…" : ""}${flat.slice(start, i)}`,
    match: flat.slice(i, i + term.length),
    after: `${flat.slice(i + term.length, end)}${end < flat.length ? "…" : ""}`,
  };
}
