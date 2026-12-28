import { createHash } from "node:crypto";
import { createWriteStream, openAsBlob } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/**
 * Just enough of the OCI distribution API to save a snapshot without a Docker
 * daemon: read an image's manifest and config, add one layer on top and push
 * the result under a new tag (what `crane append` does).
 */

export interface ImageRef {
  /** As written in the reference, e.g. "ghcr.io", "localhost:5001", "docker.io". */
  registry: string;
  repository: string;
  tag?: string;
  digest?: string;
}

export function parseImageRef(ref: string): ImageRef {
  let rest = ref;
  let digest: string | undefined;
  const at = rest.indexOf("@");
  if (at >= 0) {
    digest = rest.slice(at + 1);
    rest = rest.slice(0, at);
  }
  let tag: string | undefined;
  const colon = rest.lastIndexOf(":");
  if (colon > rest.lastIndexOf("/")) {
    tag = rest.slice(colon + 1);
    rest = rest.slice(0, colon);
  }
  const slash = rest.indexOf("/");
  const first = slash < 0 ? "" : rest.slice(0, slash);
  // Docker's rule: the first part is a registry when it looks like a host.
  if (first && (first.includes(".") || first.includes(":") || first === "localhost")) {
    return { registry: first, repository: rest.slice(slash + 1), tag: tag ?? (digest ? undefined : "latest"), digest };
  }
  return { registry: "docker.io", repository: rest.includes("/") ? rest : `library/${rest}`, tag: tag ?? (digest ? undefined : "latest"), digest };
}

export const formatImageRef = (r: ImageRef) => `${r.registry}/${r.repository}${r.tag || !r.digest ? `:${r.tag ?? "latest"}` : ""}${r.digest ? `@${r.digest}` : ""}`;

export interface RegistryCredentials {
  username: string;
  password: string;
}

/** Credentials from a Docker config file's contents (`~/.docker/config.json`, or a `kubernetes.io/dockerconfigjson` secret). */
export function credentialsFromDockerConfig(json: string): (registry: string) => RegistryCredentials | undefined {
  const auths = (JSON.parse(json) as { auths?: Record<string, { auth?: string; username?: string; password?: string }> }).auths ?? {};
  const host = (key: string) => key.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  return (registry) => {
    const names = registry === "docker.io" ? ["docker.io", "index.docker.io", "registry-1.docker.io"] : [registry];
    const entry = Object.entries(auths).find(([key]) => names.includes(host(key)))?.[1];
    if (!entry) return undefined;
    if (entry.username && entry.password) return { username: entry.username, password: entry.password };
    if (!entry.auth) return undefined;
    const decoded = Buffer.from(entry.auth, "base64").toString("utf8");
    const sep = decoded.indexOf(":");
    return sep < 0 ? undefined : { username: decoded.slice(0, sep), password: decoded.slice(sep + 1) };
  };
}

export interface RegistryOptions {
  credentials?: (registry: string) => RegistryCredentials | undefined;
  /** Registries to reach over plain HTTP. localhost always is, as with Docker. */
  insecure?: string[];
  fetch?: typeof fetch;
}

interface Descriptor {
  mediaType: string;
  digest: string;
  size: number;
  platform?: { architecture: string; os: string; variant?: string };
}

interface Manifest {
  schemaVersion: number;
  mediaType?: string;
  config: Descriptor;
  layers: Descriptor[];
  manifests?: Descriptor[];
  annotations?: Record<string, string>;
}

const DOCKER_MANIFEST = "application/vnd.docker.distribution.manifest.v2+json";
const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json";
const INDEXES = ["application/vnd.docker.distribution.manifest.list.v2+json", "application/vnd.oci.image.index.v1+json"];
const ACCEPT = [OCI_MANIFEST, DOCKER_MANIFEST, ...INDEXES].join(", ");

const sha256 = (data: string | Uint8Array) => `sha256:${createHash("sha256").update(data).digest("hex")}`;

export class Registry {
  /** False once the registry refused to delete an image, for everyone or for these credentials. Its own retention then has to clean up. */
  deletes = true;
  private tokens = new Map<string, string>();
  private fetch: typeof fetch;

  constructor(private opts: RegistryOptions = {}) {
    const send = opts.fetch ?? fetch;
    // Node's own message for a request that never got an answer is "fetch failed". Say which
    // registry and why (ECONNREFUSED, a certificate error), so a failed snapshot can be fixed.
    this.fetch = async (input, init) => {
      try {
        return await send(input, init);
      } catch (err) {
        const cause = err instanceof Error ? (err.cause as { code?: string; message?: string } | undefined) : undefined;
        const why = [cause?.code, cause?.message].filter(Boolean).join(": ") || (err instanceof Error ? err.message : String(err));
        const url = input instanceof Request ? input.url : String(input);
        throw new Error(`could not reach ${new URL(url).host}: ${why}`, { cause: err });
      }
    };
  }

  private base(registry: string) {
    const host = registry === "docker.io" ? "registry-1.docker.io" : registry;
    const plain = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(registry) || this.opts.insecure?.includes(registry);
    return `${plain ? "http" : "https"}://${host}`;
  }

  /** One request, answering the registry's auth challenge (Bearer token or Basic) once. */
  private async call(registry: string, scopes: string[], method: string, pathOrUrl: string, init: { headers?: Record<string, string>; body?: RequestInit["body"] } = {}): Promise<Response> {
    const url = /^https?:\/\//.test(pathOrUrl) ? pathOrUrl : this.base(registry) + pathOrUrl;
    const key = `${registry} ${scopes.join(" ")}`;
    const attempt = (authorization?: string) =>
      this.fetch(url, { method, headers: { ...init.headers, ...(authorization ? { authorization } : {}) }, body: init.body, redirect: "follow" });
    let res = await attempt(this.tokens.get(key));
    if (res.status !== 401) return res;
    await res.arrayBuffer().catch(() => {});
    const challenge = res.headers.get("www-authenticate") ?? "";
    const creds = this.opts.credentials?.(registry);
    const basic = creds ? `Basic ${Buffer.from(`${creds.username}:${creds.password}`).toString("base64")}` : undefined;
    let authorization = basic;
    if (/^bearer/i.test(challenge)) {
      const param = (name: string) => new RegExp(`${name}="([^"]*)"`, "i").exec(challenge)?.[1];
      const realm = param("realm");
      if (!realm) throw new Error(`registry ${registry}: unreadable auth challenge "${challenge}"`);
      const tokenUrl = new URL(realm);
      const service = param("service");
      if (service) tokenUrl.searchParams.set("service", service);
      for (const scope of scopes) tokenUrl.searchParams.append("scope", scope);
      const t = await this.fetch(tokenUrl, { headers: basic ? { authorization: basic } : {} });
      if (!t.ok) throw new Error(`registry ${registry}: could not get a token (${t.status}). Check the registry credentials.`);
      const body = (await t.json()) as { token?: string; access_token?: string };
      authorization = `Bearer ${body.token ?? body.access_token}`;
    }
    if (!authorization) return attempt();
    this.tokens.set(key, authorization);
    res = await attempt(authorization);
    return res;
  }

  private async ok(res: Response, what: string, ...allowed: number[]): Promise<Response> {
    if (res.ok || allowed.includes(res.status)) return res;
    const body = await res.text().catch(() => "");
    throw new Error(`registry: ${what} failed (${res.status}): ${body.slice(0, 300)}`);
  }

  private pull = (repository: string) => `repository:${repository}:pull`;
  private push = (repository: string) => `repository:${repository}:pull,push`;

  /** The image manifest for one platform, following an index (a multi-arch image) when the reference names one. */
  async manifest(ref: ImageRef, platform: { os: string; architecture: string }): Promise<{ manifest: Manifest; mediaType: string }> {
    const get = async (reference: string) => {
      const res = await this.ok(
        await this.call(ref.registry, [this.pull(ref.repository)], "GET", `/v2/${ref.repository}/manifests/${reference}`, { headers: { accept: ACCEPT } }),
        `reading the manifest of ${formatImageRef(ref)}`,
      );
      const body = (await res.json()) as Manifest;
      return { body, mediaType: body.mediaType ?? res.headers.get("content-type")?.split(";")[0] ?? OCI_MANIFEST };
    };
    let { body, mediaType } = await get(ref.digest ?? ref.tag ?? "latest");
    if (INDEXES.includes(mediaType) || body.manifests) {
      const match = body.manifests?.find((m) => m.platform?.os === platform.os && m.platform.architecture === platform.architecture);
      if (!match) throw new Error(`${formatImageRef(ref)} has no ${platform.os}/${platform.architecture} image`);
      ({ body, mediaType } = await get(match.digest));
    }
    if (!body.config || !body.layers) throw new Error(`${formatImageRef(ref)}: unsupported manifest type ${mediaType}`);
    return { manifest: body, mediaType };
  }

  private async blobJson<T>(ref: ImageRef, digest: string): Promise<T> {
    const res = await this.ok(await this.call(ref.registry, [this.pull(ref.repository)], "GET", `/v2/${ref.repository}/blobs/${digest}`), `reading ${digest} of ${formatImageRef(ref)}`);
    return (await res.json()) as T;
  }

  private async hasBlob(target: ImageRef, digest: string) {
    const res = await this.call(target.registry, [this.push(target.repository)], "HEAD", `/v2/${target.repository}/blobs/${digest}`);
    return res.ok;
  }

  private async upload(target: ImageRef, digest: string, body: Blob | Uint8Array | string, scopes = [this.push(target.repository)]) {
    const start = await this.ok(await this.call(target.registry, scopes, "POST", `/v2/${target.repository}/blobs/uploads/`), `starting an upload to ${target.registry}/${target.repository}`);
    const location = start.headers.get("location");
    if (!location) throw new Error(`registry ${target.registry}: no upload location`);
    const url = new URL(location, this.base(target.registry));
    url.searchParams.set("digest", digest);
    // No content-length of our own: fetch sets it for a string, bytes or a Blob, and refuses the
    // request ("invalid content-length header") when a newer undici is loaded in the process, as
    // it is in the worker.
    await this.ok(
      await this.call(target.registry, scopes, "PUT", url.toString(), { headers: { "content-type": "application/octet-stream" }, body: body as RequestInit["body"] }),
      `uploading ${digest} to ${target.registry}/${target.repository}`,
    );
  }

  /** Makes a blob of `source` available in `target`'s repository: nothing to do, a registry-side mount, or a copy. */
  private async ensureBlob(source: ImageRef, target: ImageRef, blob: Descriptor, tmpDir: string) {
    if (source.registry === target.registry && source.repository === target.repository) return;
    if (await this.hasBlob(target, blob.digest)) return;
    if (source.registry === target.registry) {
      const scopes = [this.push(target.repository), this.pull(source.repository)];
      const res = await this.call(target.registry, scopes, "POST", `/v2/${target.repository}/blobs/uploads/?mount=${encodeURIComponent(blob.digest)}&from=${encodeURIComponent(source.repository)}`);
      await res.arrayBuffer().catch(() => {});
      if (res.status === 201) return;
    }
    // Another registry (or one that does not mount): through a file, so the upload has a length.
    const file = `${tmpDir}/copy-${blob.digest.replace(":", "-")}`;
    try {
      const res = await this.ok(await this.call(source.registry, [this.pull(source.repository)], "GET", `/v2/${source.repository}/blobs/${blob.digest}`), `reading ${blob.digest} of ${formatImageRef(source)}`);
      await pipeline(Readable.fromWeb(res.body as never), createWriteStream(file));
      await this.upload(target, blob.digest, await openAsBlob(file));
    } finally {
      await rm(file, { force: true });
    }
  }

  /**
   * Pushes `base` plus one more layer to `target` (a repository and tag) and
   * returns the new image by digest. `layer.file` is the gzipped tar;
   * `layer.diffId` the digest of the tar before gzip.
   */
  async append(input: {
    base: ImageRef;
    target: ImageRef;
    layer: { file: string; digest: string; diffId: string };
    platform: { os: string; architecture: string };
    createdBy: string;
    tmpDir: string;
    now?: Date;
  }): Promise<string> {
    const { base, target, layer } = input;
    const { manifest, mediaType } = await this.manifest(base, input.platform);
    const config = await this.blobJson<{ rootfs?: { type?: string; diff_ids?: string[] }; history?: unknown[]; created?: string }>(base, manifest.config.digest);
    for (const blob of manifest.layers) await this.ensureBlob(base, target, blob, input.tmpDir);

    await this.upload(target, layer.digest, await openAsBlob(layer.file));
    const created = (input.now ?? new Date()).toISOString();
    const newConfig = JSON.stringify({
      ...config,
      created,
      rootfs: { type: "layers", ...config.rootfs, diff_ids: [...(config.rootfs?.diff_ids ?? []), layer.diffId] },
      history: [...(config.history ?? []), { created, created_by: input.createdBy }],
    });
    const configDigest = sha256(newConfig);
    await this.upload(target, configDigest, newConfig);

    const docker = mediaType === DOCKER_MANIFEST;
    const body = JSON.stringify({
      schemaVersion: 2,
      mediaType: docker ? DOCKER_MANIFEST : OCI_MANIFEST,
      config: { mediaType: manifest.config.mediaType, digest: configDigest, size: Buffer.byteLength(newConfig) },
      layers: [
        ...manifest.layers,
        { mediaType: docker ? "application/vnd.docker.image.rootfs.diff.tar.gzip" : "application/vnd.oci.image.layer.v1.tar+gzip", digest: layer.digest, size: (await stat(layer.file)).size },
      ],
    });
    await this.ok(
      await this.call(target.registry, [this.push(target.repository)], "PUT", `/v2/${target.repository}/manifests/${target.tag ?? "latest"}`, {
        headers: { "content-type": docker ? DOCKER_MANIFEST : OCI_MANIFEST },
        body,
      }),
      `pushing ${formatImageRef(target)}`,
    );
    return formatImageRef({ ...target, tag: undefined, digest: sha256(body) });
  }

  /**
   * The tags of a repository, with the digest each points at now. For finding snapshots left behind.
   * Listing is one request per 1000 tags; the digest is one request per tag, so `only` says which
   * tags are worth it.
   */
  async tags(ref: ImageRef, only?: (tag: string) => boolean): Promise<{ tag: string; digest: string }[]> {
    const scopes = [this.pull(ref.repository)];
    const out: { tag: string; digest: string }[] = [];
    let next: string | undefined = `/v2/${ref.repository}/tags/list?n=1000`;
    for (let page = 0; next && page < 50; page++) {
      const res: Response = await this.call(ref.registry, scopes, "GET", next);
      // A repository nothing was pushed to yet.
      if (res.status === 404) return out;
      await this.ok(res, `listing the tags of ${ref.registry}/${ref.repository}`);
      const body = (await res.json()) as { tags?: string[] | null };
      for (const tag of body.tags ?? []) {
        if (only && !only(tag)) continue;
        const head = await this.call(ref.registry, scopes, "HEAD", `/v2/${ref.repository}/manifests/${tag}`, { headers: { accept: ACCEPT } });
        const digest = head.headers.get("docker-content-digest");
        if (head.ok && digest) out.push({ tag, digest });
      }
      const link = /<([^>]+)>\s*;\s*rel="?next"?/i.exec(res.headers.get("link") ?? "")?.[1];
      next = link ? (/^https?:\/\//.test(link) ? link : link.startsWith("/") ? link : `/${link}`) : undefined;
    }
    return out;
  }

  /**
   * Deletes an image by digest. True when it is gone or the registry does not
   * delete at all (then there is nothing to retry); false when it failed for now.
   */
  async remove(ref: ImageRef): Promise<boolean> {
    if (!ref.digest) throw new Error(`can only remove an image by digest, not ${formatImageRef(ref)}`);
    if (!this.deletes) return true;
    const ask = async (reference: string) => {
      const res = await this.call(ref.registry, [`repository:${ref.repository}:pull,push,delete`], "DELETE", `/v2/${ref.repository}/manifests/${reference}`);
      return { status: res.status, body: await res.text().catch(() => "") };
    };
    // A tag the reference names goes first: Google's registry keeps an image that has one. Not every registry
    // deletes tags, and one that doesn't drops them with the image, so the answer to this says nothing.
    if (ref.tag) await ask(ref.tag);
    const { status, body } = await ask(ref.digest);
    // 405 / 400 UNSUPPORTED: deletion is turned off. 401 / 403: these credentials may only push.
    if ([401, 403, 405].includes(status) || (status === 400 && body.includes("UNSUPPORTED"))) this.deletes = false;
    // Another 400 is about this image, and asking again won't change it.
    return !this.deletes || (status >= 200 && status < 300) || status === 400 || status === 404;
  }
}
