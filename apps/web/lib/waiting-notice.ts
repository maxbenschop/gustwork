/**
 * Where a hand-off waiting for review capacity (gustwork#214) shows its notice in the session: in place
 * of the run's latest event message (the one saying it waits).
 *
 * Only event messages count. "Handed off version N…" (a text message) is written in the same
 * transaction as the waiting event, so both get the same `created_at` and their order in the session
 * is down to their random ids: the text message can come last.
 */
export function waitingNoticeAt(msgs: readonly { id: string; runId: string | null; kind: string }[], waiting: { has(runId: string): boolean }): Map<string, string> {
  const at = new Map<string, string>();
  for (const m of msgs) if (m.runId && m.kind === "event" && waiting.has(m.runId)) at.set(m.runId, m.id);
  return at;
}
