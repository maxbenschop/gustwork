/** CPUs per sandbox when GUSTWORK_SANDBOX_CPUS is not set. On Docker less, when its host has fewer. */
export const DEFAULT_SANDBOX_CPUS = 4;

/**
 * What is wrong, and what to do, when each sandbox asks for more CPUs than the Docker host has:
 * Docker starts no such container. Shared by the worker (a run fails with it) and `gustwork doctor`.
 */
export function tooManySandboxCpus(asked: number, host: number): { problem: string; fix: string } {
  return {
    problem: `Each sandbox asks for ${asked} CPUs (GUSTWORK_SANDBOX_CPUS), but the Docker host has ${host}, so Docker refuses to start any.`,
    fix: `Set GUSTWORK_SANDBOX_CPUS to ${host} or less and restart the worker.`,
  };
}
