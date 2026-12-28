/**
 * Which container images a hosted organization's environment may name (docs/hosted.md section 3).
 * An image is pulled by the sandbox host or its nodes, so a reference such as `localhost:5000/x`
 * or `10.0.0.5/x` would reach the host's own network. On hosted, the registry must be on the
 * operator's list of public registries.
 */

/** GUSTWORK_IMAGE_REGISTRIES when it is not set. */
export const DEFAULT_IMAGE_REGISTRIES = ["docker.io", "ghcr.io", "quay.io", "gcr.io", "public.ecr.aws"];

/** GUSTWORK_IMAGE_REGISTRIES ("docker.io,ghcr.io"), lowercased; the default list when unset or empty. */
export function imageRegistries(value: string | undefined): string[] {
  const list = (value ?? "").split(/[\s,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  return list.length ? list : DEFAULT_IMAGE_REGISTRIES;
}

const DOCKER_HUB = new Set(["docker.io", "index.docker.io", "registry-1.docker.io"]);
const NAME = /^[a-z0-9]+(?:(?:\.|_{1,2}|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:\.|_{1,2}|-+)[a-z0-9]+)*)*$/;
const TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const DIGEST = /^[a-z0-9]+(?:[+._-][a-z0-9]+)*:[0-9a-fA-F]{32,}$/;

/**
 * The registry an image reference names, by Docker's rule: the first path component is a
 * registry when it has a dot or a colon or is `localhost`; otherwise the image is on Docker Hub.
 */
export function imageRegistry(ref: string): { registry: string; rest: string } {
  const slash = ref.indexOf("/");
  const first = slash < 0 ? "" : ref.slice(0, slash);
  if (first && (first.includes(".") || first.includes(":") || first.toLowerCase() === "localhost")) return { registry: first.toLowerCase(), rest: ref.slice(slash + 1) };
  return { registry: "docker.io", rest: ref };
}

/** `registry/path` of a reference without its tag and digest, as Docker spells it: Docker Hub is `docker.io`, a bare name is under `library/`. */
export function imageRepository(ref: string): string {
  const { registry, rest } = imageRegistry(ref.trim());
  let path = rest.split("@")[0]!;
  const colon = path.lastIndexOf(":");
  if (colon > path.lastIndexOf("/")) path = path.slice(0, colon);
  const hub = DOCKER_HUB.has(registry);
  return `${hub ? "docker.io" : registry}/${hub && !path.includes("/") ? `library/${path}` : path}`;
}

/**
 * Why `ref` may not be used, as a sentence for the person who typed it, or null when it may.
 * The registry must be on `registries`; an address, a port or a name off the list is refused.
 * Tags and digests are fine.
 *
 * A repo snapshot is never an image a person names, because it holds one organization's code:
 * `snapshot:…` (Firecracker's references, which would otherwise read as a Docker Hub image) is
 * refused, and so is anything in `snapshotRepository` (GUSTWORK_K8S_SNAPSHOT_REPOSITORY), which may
 * well sit on an allowed registry. The worker's warm pools refuse the same by the provider's own
 * rule; this is so the person saving an environment is told.
 */
export function imageProblem(ref: string, registries: string[] = DEFAULT_IMAGE_REGISTRIES, snapshotRepository?: string): string | null {
  const image = ref.trim();
  if (!image) return "The image is empty.";
  const snapshot = `"${image}" is a snapshot reference. An environment or a blueprint cannot name a snapshot; give the image it should start from.`;
  if (/^snapshot:/i.test(image)) return snapshot;
  if (snapshotRepository?.trim() && !/\s/.test(image) && imageRepository(image) === imageRepository(snapshotRepository)) return snapshot;
  if (/\s/.test(image) || image.includes("://")) return `"${image}" is not an image reference. Write it like ghcr.io/acme/sandbox:1.`;
  const { registry, rest } = imageRegistry(image);
  const allowed = new Set(registries.map((r) => r.toLowerCase()));
  const list = [...allowed].join(", ");
  if (registry.includes(":") || registry.startsWith("[")) return `"${image}" names a registry with a port or an address (${registry}). Images must come from one of: ${list}.`;
  if (/^\d+(\.\d+){3}$/.test(registry) || registry === "localhost") return `"${image}" names a registry by address (${registry}). Images must come from one of: ${list}.`;
  const onList = allowed.has(registry) || (DOCKER_HUB.has(registry) && [...DOCKER_HUB].some((h) => allowed.has(h)));
  if (!onList) return `"${image}" comes from ${registry}, which is not an allowed registry. Images must come from one of: ${list}.`;
  // What is left is path[:tag][@digest]. Anything else (a second registry, an option) is not a reference.
  const at = rest.indexOf("@");
  const digest = at >= 0 ? rest.slice(at + 1) : undefined;
  const named = at >= 0 ? rest.slice(0, at) : rest;
  const colon = named.lastIndexOf(":");
  const tag = colon >= 0 ? named.slice(colon + 1) : undefined;
  const path = colon >= 0 ? named.slice(0, colon) : named;
  if (!NAME.test(path) || (tag !== undefined && !TAG.test(tag)) || (digest !== undefined && !DIGEST.test(digest))) {
    return `"${image}" is not an image reference. Write it like ghcr.io/acme/sandbox:1.`;
  }
  return null;
}
