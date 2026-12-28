/** The network sandboxes join: `--internal`, so it has no route out except through the egress proxy. */
export const SANDBOX_NETWORK = "gustwork-sandbox";

/**
 * What is wrong, and what to do, when the Docker network sandboxes join is not internal.
 * Shared by the worker (which refuses to start) and `gustwork doctor`, so both give the same fix.
 * Only Gustwork's own network can be removed and recreated: the worker creates it when it is
 * missing. A network the operator named (GUSTWORK_SANDBOX_NETWORK) may be one of Docker's
 * predefined ones, such as `bridge`, which Docker refuses to remove.
 */
export function openSandboxNetwork(name: string): { problem: string; fix: string } {
  return {
    problem: `Docker network "${name}" is not internal, so sandboxes on it could reach the internet.`,
    fix:
      name === SANDBOX_NETWORK
        ? `Stop the worker, run \`docker network rm ${SANDBOX_NETWORK}\`, and start the worker again; it recreates the network with --internal.`
        : `Unset GUSTWORK_SANDBOX_NETWORK to use "${SANDBOX_NETWORK}", or name a network created with --internal.`,
  };
}
