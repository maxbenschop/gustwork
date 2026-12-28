import { accessLabel, accessSummary, type ResourceKind, type TeamAccess } from "@gustwork/core";
import Link from "next/link";

/** The Access column on Models, Environments and Tools: "Everyone", "Payments", "2 teams" or "No teams". */
export function AccessCell({ teams, kind, id, unitId = null }: { teams: readonly TeamAccess[]; kind: ResourceKind; id: string; unitId?: string | null }) {
  const summary = accessSummary(teams, kind, { id, unitId });
  const label = accessLabel(summary);
  const title = summary.everyone ? "Every team may use this. Change it on a team's Access section." : summary.teams.length ? `Allowed for ${summary.teams.join(", ")}` : "No team may use this.";
  return (
    <Link href="/admin/people/teams" className={summary.everyone ? "muted" : "link"} title={title}>
      {label}
    </Link>
  );
}
