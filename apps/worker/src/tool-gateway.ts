import { accessTeams, checkUse, CODE_SEARCH_SERVER, CODE_TOOLS, codeSearchConfig, decideTool, mcpFetch, toolCallKey, unitEgressCeiling, urlOverCeiling, type CodeHostKind, type ToolCall, type ToolGateway } from "@gustwork/core";
import { CURRENT_ORGANIZATION, loadOrgPolicy, loadTeamAccess, mcpServers, openSecret, organizations, teamMembers, type Db } from "@gustwork/db";
import { DEFAULT_ALLOWED_HOSTS, mcpServerUrl, proxyEnv, type McpGateway, type McpUpstream } from "@gustwork/egress";
import { eq, inArray } from "drizzle-orm";
import type { CodeHosts } from "./code-hosts";
import { codeSearchRepos, codeSearchServer, pgCodeSearch } from "./code-search";
import { useExternalCodeSearch } from "./repo-access";

export interface ToolGatewayDeps {
  db: Db;
  mcp: Pick<McpGateway, "grant">;
  hosts: Pick<CodeHosts, "kind" | "kinds" | "hostWeb">;
  /** GUSTWORK_SANDBOX_EGRESS=open: the sandbox has no proxy settings of its own, so the agent is given them. */
  open: boolean;
  /** The egress proxy's address as sandboxes see it. */
  egressHost: string;
  log?: Pick<Console, "warn">;
}

/** Who a run's tool calls are on behalf of: the team it is billed to, and whoever started it. */
export interface ToolSubject {
  ws: { teamId: string | null };
  createdBy: string | null;
}

/*
 * MCP servers are reached through the MCP gateway at http://mcp.gustwork.internal/<server>.
 * Gives one run's agent steps their tools through it. Each step replaces the previous step's
 * grant; closing the session revokes it. Each approval allows one call: the gateway uses it up
 * here, and the next run in the chain leaves out the approvals this run used.
 */
export function toolGateways({ db, mcp, hosts, open, egressHost, log = console }: ToolGatewayDeps) {
  async function codeSearchBackend() {
    const [org] = await db.select({ codeSearch: organizations.codeSearch }).from(organizations).where(eq(organizations.id, CURRENT_ORGANIZATION));
    return codeSearchConfig(org?.codeSearch);
  }

  return function toolGateway(token: string, proxyUrl: string, approvedKeys: string[], who: ToolSubject): ToolGateway {
    const approved = new Set(approvedKeys);
    return {
      async open({ tools, onCall, onResult }) {
        const names = tools.map((t) => t.server);
        const registered = names.filter((n) => n !== CODE_SEARCH_SERVER);
        const rows = registered.length ? await db.select().from(mcpServers).where(inArray(mcpServers.name, registered)) : [];
        for (const name of registered) {
          const row = rows.find((r) => r.name === name);
          if (!row) throw new Error(`tool server "${name}" is not registered (Admin → Tools)`);
          if (!row.enabled) throw new Error(`tool server "${name}" is disabled`);
        }
        // Team access applies to tool servers as to models and environments (Admin → Tools).
        const [teams, memberships] = await Promise.all([
          loadTeamAccess(db),
          who.createdBy ? db.select({ teamId: teamMembers.teamId }).from(teamMembers).where(eq(teamMembers.userId, who.createdBy)) : Promise.resolve([]),
        ]);
        const subject = accessTeams(who.ws, memberships.map((m) => m.teamId));
        for (const row of rows) {
          const d = checkUse(teams, subject, "tools", row);
          if (!d.allowed) throw new Error(`${d.reason} Ask an admin to change the team's access, or take it out of the blueprint's tools.`);
        }
        // A unit's own tool server stays inside the organization's egress ceiling (docs/business-units.md):
        // the web app refuses another address when it is saved, and this covers a ceiling tightened afterwards.
        if (rows.some((r) => r.unitId)) {
          const ceiling = unitEgressCeiling(await loadOrgPolicy(db), DEFAULT_ALLOWED_HOSTS);
          for (const row of rows) {
            const over = row.unitId ? urlOverCeiling(row.url, ceiling) : null;
            if (over) throw new Error(`Organization policy doesn't let a business unit's tool server be at ${over} (tool server "${row.name}"). Ask an organization admin to add it under Admin → Policies, or take it out of the blueprint's tools.`);
          }
        }
        const selected = new Map(tools.map((t) => [t.server, t]));
        const held = new Map<string, ToolCall>();
        const upstream = async (r: (typeof rows)[number]): Promise<McpUpstream> => ({ url: r.url, headers: r.authorizationEnc ? { authorization: await openSecret(db, r.organizationId, r.authorizationEnc, `The saved authorization of tool server "${r.name}"`) } : {} });
        const servers: Record<string, McpUpstream> = Object.fromEntries(await Promise.all(rows.map(async (r) => [r.name, await upstream(r)] as const)));
        if (names.includes(CODE_SEARCH_SERVER)) {
          // Gustwork's own index, or the registered server an admin chose for code search (Admin → Code search).
          const config = await codeSearchBackend();
          const [row] = config.backend === "mcp" ? await db.select().from(mcpServers).where(eq(mcpServers.name, config.server)) : [];
          // Research, plan and implement blueprints all list code_search: if the chosen server is gone, disabled or not
          // for this team, they keep working on the built-in index rather than fail.
          const usable = row?.enabled && checkUse(teams, subject, "tools", row).allowed;
          // Only the repositories this run's teams may use (gustwork#186). A registered server can't be
          // told that, so while repositories are limited the run gets the built-in index instead.
          const repos = await codeSearchRepos(db, teams, subject);
          if (row && useExternalCodeSearch(config, !!usable, repos)) {
            // Its tools under our names: blueprints and their tool rules stay the same.
            const rename = Object.fromEntries(CODE_TOOLS.flatMap((t) => (config.tools[t] ? [[t, config.tools[t]!]] : [])));
            servers[CODE_SEARCH_SERVER] = { ...(await upstream(row)), rename };
          } else {
            if (config.backend === "mcp") {
              log.warn(`[code-search] "${config.server}" is ${repos === null ? "missing, disabled or not allowed for this team" : "not limited to the repositories this team may use"}: using the built-in index`);
            }
            // Several hosts (gustwork#212): each result names its host and links there, whichever host the run is on.
            const several = hosts.kinds().length > 1;
            const web = (kind: CodeHostKind = hosts.kind()) => {
              try {
                return { kind, web: hosts.hostWeb(kind) };
              } catch {
                // Its connection broke since it was indexed: a path without an address, never another host's.
                return { kind, web: "" };
              }
            };
            const server = codeSearchServer(pgCodeSearch(db, { repos, hosts: several ? { default: hosts.kind() } : undefined }), several ? web : web(), (tool, r) =>
              onResult?.({ server: CODE_SEARCH_SERVER, tool, summary: r.summary, links: r.links.slice(0, 20) }),
            );
            servers[CODE_SEARCH_SERVER] = { url: `gustwork:${CODE_SEARCH_SERVER}`, fetch: mcpFetch(server) };
          }
        }
        const revoke = mcp.grant(token, {
          servers,
          decide: (server, tool, annotations) => decideTool(selected.get(server), tool, annotations),
          approved: (server, tool, args) => approved.delete(toolCallKey({ server, tool, args })),
          onCall: ({ server, tool, args, decision, reason, approved: usedApproval }) => {
            if (decision === "approval_required") held.set(toolCallKey({ server, tool, args }), { server, tool, args: JSON.stringify(args) });
            // The event names the approval it used, so the next run in the chain does not get it again.
            onCall({ server, tool, decision, reason, ...(usedApproval ? { approval: toolCallKey({ server, tool, args }) } : {}) });
          },
        });
        return {
          servers: Object.keys(servers).map((name) => ({ name, url: mcpServerUrl(name) })),
          // In open mode the sandbox has no proxy settings of its own; the agent needs them to reach the gateway.
          env: open ? proxyEnv(proxyUrl, [egressHost]) : undefined,
          pending: () => [...held.values()],
          close: revoke,
        };
      },
    };
  };
}
