import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { openSandboxNetwork, SANDBOX_NETWORK } from "@gustwork/core";
import { run } from "./exec";

export { SANDBOX_NETWORK };

/**
 * Creates `name` as an internal Docker network if it does not exist, and
 * refuses to continue if a network with that name exists but can reach the
 * internet (someone created it by hand without `--internal`).
 */
export async function ensureInternalNetwork(name = SANDBOX_NETWORK, bin = "docker"): Promise<void> {
  const inspect = await run(bin, ["network", "inspect", "-f", "{{.Internal}}", name]);
  if (inspect.exitCode === 0) {
    if (inspect.stdout.trim() !== "true") {
      const { problem, fix } = openSandboxNetwork(name);
      throw new Error(`${problem} ${fix}`);
    }
    return;
  }
  const created = await run(bin, ["network", "create", "--internal", "--label", "gustwork=sandbox-network", name]);
  // Another worker may have created it between our inspect and create.
  if (created.exitCode !== 0 && !/already exists/i.test(created.stderr)) throw new Error(dockerProblem(created.stderr) ?? `docker network create ${name}: ${created.stderr.trim()}`);
}

/**
 * Removes a network made for one check, with whatever is still attached to it: a worker in a
 * container stays connected to the network it exposed its proxy on (see `exposeProxy`), and
 * Docker refuses to remove a network with endpoints. Never for an install's own network.
 * Returns what went wrong, or null once the network is gone; it doesn't throw.
 */
export async function removeNetwork(name: string, bin = "docker"): Promise<string | null> {
  const attached = await run(bin, ["network", "inspect", "-f", "{{range $id, $_ := .Containers}}{{$id}} {{end}}", name]);
  // A failed disconnect needs no handling of its own: either the container is already gone, or `rm` says what is left.
  if (attached.exitCode === 0) for (const id of attached.stdout.split(/\s+/).filter(Boolean)) await run(bin, ["network", "disconnect", "-f", name, id]);
  const removed = await run(bin, ["network", "rm", name]);
  return removed.exitCode === 0 || /not found|no such network/i.test(removed.stderr) ? null : removed.stderr.trim();
}

/**
 * One line that says what to do about a Docker failure the worker can't start without, or null for
 * any other failure. Docker's own text for these (a missing image, a daemon that isn't running or
 * can't be reached) names neither the setting nor the command that fixes it.
 */
export function dockerProblem(stderr: string, image?: string): string | null {
  if (/Cannot connect to the Docker daemon|Is the docker daemon running|error during connect/i.test(stderr)) {
    return "Docker isn't running, or DOCKER_HOST points at a daemon that isn't there. Start Docker and run `gustwork doctor`.";
  }
  if (/permission denied.*docker(\.sock| daemon)/i.test(stderr)) {
    return "This user can't reach the Docker daemon (permission denied on its socket). Add the user to the docker group, or run the worker as one that can.";
  }
  if (image && /Unable to find image|No such image|pull access denied|manifest unknown|repository does not exist/i.test(stderr)) {
    return `The sandbox image ${image} is not on this machine. Run \`docker pull ${image}\` (or \`pnpm sandbox:build\` in a checkout). GUSTWORK_SANDBOX_IMAGE names the image.`;
  }
  return null;
}

/**
 * Makes the worker's egress proxy (listening on `port`) reachable from the
 * internal network and returns the address sandboxes should use for it.
 *
 * - Worker in a container (docker compose): connect the worker itself to the
 *   network; sandboxes reach the proxy at the worker's IP there. `close` leaves it connected.
 * - Worker on the host (`pnpm dev`): containers on an internal network cannot
 *   reach the host, so start a relay container on both the internal network
 *   and the default bridge that forwards to the host. It runs `node`, so it
 *   reuses the sandbox image rather than pulling another one.
 */
export async function exposeProxy(opts: { port: number; network?: string; relayImage: string; bin?: string; container?: string }): Promise<{ host: string; close(): Promise<void> }> {
  const bin = opts.bin ?? "docker";
  const network = opts.network ?? SANDBOX_NETWORK;
  const self = opts.container ?? (existsSync("/.dockerenv") ? hostname() : undefined);
  if (self) {
    const r = await run(bin, ["network", "connect", network, self]);
    if (r.exitCode !== 0 && !/already exists|already attached/i.test(r.stderr)) {
      throw new Error(`could not connect the worker container (${self}) to ${network}: ${r.stderr}. Set GUSTWORK_WORKER_CONTAINER to its name.`);
    }
    return { host: await ipOn(bin, self, network), close: async () => {} };
  }

  const name = `gustwork-egress-relay-${opts.port}`;
  await run(bin, ["rm", "-f", name]);
  const started = await run(bin, [
    "run", "-d", "--rm", "--name", name,
    "--label", "gustwork=egress-relay",
    "--network", "bridge",
    "--add-host", "host.docker.internal:host-gateway",
    "--security-opt", "no-new-privileges",
    "--user", "1001",
    "--entrypoint", "node",
    opts.relayImage, "-e", RELAY, String(opts.port),
  ]);
  if (started.exitCode !== 0) throw new Error(dockerProblem(started.stderr, opts.relayImage) ?? `could not start the egress relay: ${started.stderr.trim()}`);
  const connected = await run(bin, ["network", "connect", network, name]);
  if (connected.exitCode !== 0) {
    await run(bin, ["rm", "-f", name]);
    throw new Error(`could not connect the egress relay to ${network}: ${connected.stderr}`);
  }
  return { host: await ipOn(bin, name, network), close: async () => void (await run(bin, ["rm", "-f", name])) };
}

async function ipOn(bin: string, container: string, network: string): Promise<string> {
  const r = await run(bin, ["inspect", "-f", `{{(index .NetworkSettings.Networks ${JSON.stringify(network)}).IPAddress}}`, container]);
  const ip = r.stdout.trim();
  if (r.exitCode !== 0 || !ip) throw new Error(`no IP address for ${container} on ${network}: ${r.stderr}`);
  return ip;
}

/** TCP relay: listens on the given port and forwards every connection to the same port on the host. */
const RELAY = `
const net = require("node:net");
const port = Number(process.argv[1]);
net.createServer((c) => {
  const u = net.connect(port, "host.docker.internal");
  c.pipe(u).pipe(c);
  c.on("error", () => u.destroy());
  u.on("error", () => c.destroy());
}).listen(port, "0.0.0.0");
`;
