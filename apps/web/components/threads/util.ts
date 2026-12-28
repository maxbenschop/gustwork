/**
 * The message to show for a failed action. Messages returned by the server are written for people;
 * a network failure or a message Next.js has hidden is not, so those get `fallback` instead.
 */
export function errorMessage(e: unknown, fallback: string): string {
  if (!(e instanceof Error) || !e.message || e instanceof TypeError) return fallback;
  return /server components render|digest|failed to fetch|networkerror|load failed/i.test(e.message) ? fallback : e.message;
}

/** "smooth", unless the person asked for reduced motion. */
export const scrollBehavior = (): ScrollBehavior => (window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth");
