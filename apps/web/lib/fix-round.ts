/** What people read about a fix round: the agent's one attempt at the blocking findings of Gustwork's review (gustwork#16). */

export const blockingCount = (n: number) => (n === 1 ? "1 blocking finding" : `${n} blocking findings`);

/** The line under "AI review" in the review inbox. `live`: the run is still going, so the attempt may be too. */
export function fixRoundLine(round: { findings: number; fixed?: number; left?: number }, live: boolean): string {
  if (round.left === undefined) {
    return live ? `The agent is fixing ${blockingCount(round.findings)}.` : "The agent tried to fix this once, but the run ended before its fix was reviewed.";
  }
  if (round.left === 0) return `Gustwork's review found ${blockingCount(round.findings)}. The agent fixed ${round.findings === 1 ? "it" : "them"}.`;
  return `The agent tried to fix this once. ${blockingCount(round.left)} ${round.left === 1 ? "is" : "are"} left.`;
}

/** The end of a fix round in the run's timeline. `ok`: nothing blocking is left. */
export function fixRoundResult(round: { findings: number; fixed: number; left: number; commit: string | null; incomplete?: boolean }): { ok: boolean; title: string; body?: string } {
  const fixed = `Fixed ${round.fixed} of ${blockingCount(round.findings)}`;
  const unread = "The review of the fix is incomplete, so it may have more.";
  if (!round.left) return round.incomplete ? { ok: false, title: fixed, body: unread } : { ok: true, title: fixed };
  const fresh = round.left - (round.findings - round.fixed);
  const body = [
    round.commit ? `${fixed}.` : "The agent changed no code. Its reasons are in the findings' threads.",
    fresh > 0 && `The review of the fix found ${fresh === 1 ? "a new one" : `${fresh} new ones`}.`,
    round.incomplete && unread,
  ];
  return { ok: false, title: `${blockingCount(round.left)} left for a person`, body: body.filter(Boolean).join(" ") };
}
