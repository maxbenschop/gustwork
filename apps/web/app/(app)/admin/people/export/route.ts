import { check } from "@gustwork/core";
import { audit } from "@/lib/audit";
import { currentUser } from "@/lib/auth";
import { csvCell } from "@/lib/csv";
import { invitationList, people } from "@/lib/people";

/** "Export": everyone and their access, for access reviews. Needs "Manage members and roles". */
export async function GET() {
  const me = await currentUser();
  const d = check(me, "manage_members");
  if (!d.allowed) return new Response(d.reason, { status: 403 });
  const [everyone, invites] = await Promise.all([people(), invitationList()]);
  const iso = (x: Date | null) => (x ? x.toISOString() : "");
  const rows = [
    ["Name", "Email", "Role", "Teams", "Lead of", "Status", "Last active", "Sign-in method", "Joined", "Removed"],
    ...everyone.map((u) => [
      u.name,
      u.email,
      u.roleName,
      u.teams.map((t) => t.name).join("; "),
      u.teams.filter((t) => t.lead).map((t) => t.name).join("; "),
      u.status === "active" ? "Active" : "Removed",
      iso(u.lastActiveAt),
      "",
      iso(u.createdAt),
      iso(u.removedAt),
    ]),
    ...invites
      .filter((i) => i.state === "pending")
      .map((i) => ["", i.email, i.roleName, i.teams.join("; "), "", "Invited", "", "", iso(i.createdAt), ""]),
  ];
  const body = rows.map((r) => r.map(csvCell).join(",")).join("\r\n");
  await audit(me, { action: "people.exported", data: { count: rows.length - 1 } });
  const date = new Date().toISOString().slice(0, 10);
  return new Response(body, {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="gustwork-people-${date}.csv"`, "cache-control": "no-store" },
  });
}
