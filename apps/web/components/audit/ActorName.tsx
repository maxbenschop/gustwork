import type { StoredAuditEvent } from "@gustwork/core";
import { Badge } from "@/components/StatusPill";

/** The actor as named at the time, with "Removed" for people no longer in the organization. */
export function ActorName({ event, removed }: { event: Pick<StoredAuditEvent, "actorName" | "actorKind" | "data">; removed: boolean }) {
  const onBehalfOf = typeof event.data.onBehalfOf === "string" ? event.data.onBehalfOf : null;
  return (
    <span className="row" style={{ gap: 6 }}>
      <span>{event.actorName}</span>
      {event.actorKind === "agent" && onBehalfOf && <span className="faint">on behalf of {onBehalfOf}</span>}
      {removed && <Badge tone="neutral">Removed</Badge>}
    </span>
  );
}
