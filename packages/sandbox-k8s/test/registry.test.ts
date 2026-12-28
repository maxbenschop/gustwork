import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { credentialsFromDockerConfig, formatImageRef, parseImageRef, Registry } from "../src/registry";

const sha = (d: string | Buffer) => `sha256:${createHash("sha256").update(d).digest("hex")}`;

describe("image references", () => {
  it("parses registries, Docker Hub shorthands, tags and digests", () => {
    expect(parseImageRef("node:24")).toEqual({ registry: "docker.io", repository: "library/node", tag: "24", digest: undefined });
    expect(parseImageRef("acme/tools")).toEqual({ registry: "docker.io", repository: "acme/tools", tag: "latest", digest: undefined });
    expect(parseImageRef("localhost:5001/gustwork/snapshots")).toEqual({ registry: "localhost:5001", repository: "gustwork/snapshots", tag: "latest", digest: undefined });
    expect(parseImageRef("ghcr.io/a/b@sha256:abc")).toEqual({ registry: "ghcr.io", repository: "a/b", tag: undefined, digest: "sha256:abc" });
    for (const ref of ["registry.internal:5000/a/b:v1", "ghcr.io/a/b@sha256:abc", "ghcr.io/a/b:v1@sha256:abc"]) expect(formatImageRef(parseImageRef(ref))).toBe(ref);
    expect(formatImageRef(parseImageRef("node"))).toBe("docker.io/library/node:latest");
  });

  it("finds credentials in a Docker config", () => {
    const creds = credentialsFromDockerConfig(JSON.stringify({ auths: { "https://index.docker.io/v1/": { auth: Buffer.from("me:pw:with:colons").toString("base64") }, "ghcr.io": { username: "u", password: "p" } } }));
    expect(creds("docker.io")).toEqual({ username: "me", password: "pw:with:colons" });
    expect(creds("ghcr.io")).toEqual({ username: "u", password: "p" });
    expect(creds("other.io")).toBeUndefined();
  });
});

/** An in-memory registry with token auth, enough of the distribution API to push and pull. */
describe("Registry.append", () => {
  let server: Server;
  let host: string;
  const blobs = new Map<string, Map<string, Buffer>>(); // repository -> digest -> bytes
  const manifests = new Map<string, { type: string; body: Buffer }>(); // "repo:reference"
  const mounts: string[] = [];
  const tokenScopes: string[][] = [];
  const dir = mkdtempSync(join(tmpdir(), "gustwork-registry-test-"));
  const repo = (name: string) => blobs.get(name) ?? blobs.set(name, new Map()).get(name)!;
  const putManifest = (name: string, reference: string, type: string, body: string) => {
    manifests.set(`${name}:${reference}`, { type, body: Buffer.from(body) });
    manifests.set(`${name}:${sha(body)}`, { type, body: Buffer.from(body) });
  };

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (d) => chunks.push(d));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        const url = new URL(req.url!, `http://${host}`);
        if (url.pathname === "/token") {
          if (req.headers.authorization !== `Basic ${Buffer.from("user:pass").toString("base64")}`) return void res.writeHead(401).end();
          tokenScopes.push(url.searchParams.getAll("scope"));
          return void res.end(JSON.stringify({ token: "good" }));
        }
        if (req.headers.authorization !== "Bearer good") {
          return void res.writeHead(401, { "www-authenticate": `Bearer realm="http://${host}/token",service="test"` }).end();
        }
        let m: RegExpExecArray | null;
        if ((m = /^\/v2\/(.+)\/manifests\/(.+)$/.exec(url.pathname))) {
          const key = `${m[1]}:${m[2]}`;
          if (req.method === "PUT") return putManifest(m[1]!, m[2]!, req.headers["content-type"]!, body.toString()), void res.writeHead(201).end();
          if (req.method === "DELETE") return void res.writeHead(manifests.delete(key) ? 202 : 404).end();
          const found = manifests.get(key);
          return found ? void res.writeHead(200, { "content-type": found.type }).end(found.body) : void res.writeHead(404).end();
        }
        if ((m = /^\/v2\/(.+)\/blobs\/uploads\/$/.exec(url.pathname))) {
          const from = url.searchParams.get("from");
          const mount = url.searchParams.get("mount");
          if (mount && from && repo(from).has(mount)) {
            repo(m[1]!).set(mount, repo(from).get(mount)!);
            mounts.push(mount);
            return void res.writeHead(201).end();
          }
          return void res.writeHead(202, { location: `/v2/${m[1]}/blobs/uploads/session-1?state=x` }).end();
        }
        if ((m = /^\/v2\/(.+)\/blobs\/uploads\/session-1$/.exec(url.pathname))) {
          const digest = url.searchParams.get("digest")!;
          if (sha(body) !== digest || url.searchParams.get("state") !== "x") return void res.writeHead(400).end("digest mismatch");
          repo(m[1]!).set(digest, body);
          return void res.writeHead(201).end();
        }
        if ((m = /^\/v2\/(.+)\/blobs\/(sha256:[0-9a-f]+)$/.exec(url.pathname))) {
          const blob = repo(m[1]!).get(m[2]!);
          return blob ? void res.writeHead(200).end(req.method === "HEAD" ? undefined : blob) : void res.writeHead(404).end();
        }
        res.writeHead(404).end();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    host = `127.0.0.1:${(server.address() as AddressInfo).port}`;

    // A two-platform base image in another repository of the same registry.
    const layer = Buffer.from("base layer");
    const config = JSON.stringify({ architecture: "arm64", os: "linux", config: { User: "agent" }, rootfs: { type: "layers", diff_ids: ["sha256:base"] }, history: [{ created_by: "base" }] });
    repo("env/ruby").set(sha(layer), layer).set(sha(config), Buffer.from(config));
    const arm = JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.manifest.v1+json",
      config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: sha(config), size: config.length },
      layers: [{ mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", digest: sha(layer), size: layer.length }],
    });
    putManifest("env/ruby", "arm", "application/vnd.oci.image.manifest.v1+json", arm);
    const index = JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.index.v1+json",
      manifests: [
        { mediaType: "application/vnd.oci.image.manifest.v1+json", digest: "sha256:amd", size: 1, platform: { os: "linux", architecture: "amd64" } },
        { mediaType: "application/vnd.oci.image.manifest.v1+json", digest: sha(arm), size: arm.length, platform: { os: "linux", architecture: "arm64" } },
      ],
    });
    putManifest("env/ruby", "3.4", "application/vnd.oci.image.index.v1+json", index);
  });
  afterAll(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("pushes the base image plus one layer under a new tag, and returns it by digest", async () => {
    const sent: Headers[] = [];
    const registry = new Registry({
      credentials: () => ({ username: "user", password: "pass" }),
      fetch: (input, init) => {
        sent.push(new Headers(init?.headers));
        return fetch(input, init);
      },
    });
    const file = join(dir, "layer.tar.gz");
    writeFileSync(file, "snapshot layer");
    const ref = await registry.append({
      base: parseImageRef(`${host}/env/ruby:3.4`),
      target: { ...parseImageRef(`${host}/gustwork/snapshots`), tag: "ruby-acme-web-main" },
      layer: { file, digest: sha("snapshot layer"), diffId: "sha256:plain" },
      platform: { os: "linux", architecture: "arm64" },
      createdBy: "gustwork snapshot test",
      tmpDir: dir,
      now: new Date("2026-12-02T00:00:00Z"),
    });

    const pushed = manifests.get("gustwork/snapshots:ruby-acme-web-main")!;
    expect(ref).toBe(`${host}/gustwork/snapshots@${sha(pushed.body)}`);
    const manifest = JSON.parse(pushed.body.toString());
    expect(manifest.layers.map((l: { digest: string }) => l.digest)).toEqual([sha("base layer"), sha("snapshot layer")]);
    expect(manifest.layers[1]).toMatchObject({ mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", size: 14 });
    const config = JSON.parse(repo("gustwork/snapshots").get(manifest.config.digest)!.toString());
    expect(config).toMatchObject({ config: { User: "agent" }, created: "2026-12-02T00:00:00.000Z", rootfs: { type: "layers", diff_ids: ["sha256:base", "sha256:plain"] } });
    expect(config.history).toHaveLength(2);
    // The base layer was mounted inside the registry, not downloaded and uploaded again.
    expect(mounts).toEqual([sha("base layer")]);
    expect(tokenScopes).toContainEqual(["repository:gustwork/snapshots:pull,push", "repository:env/ruby:pull"]);

    // fetch works out the length itself; the worker's undici refuses a request that names one.
    expect(sent.filter((h) => h.has("content-length"))).toEqual([]);

    expect(await registry.remove(parseImageRef(ref))).toBe(true);
    expect(await registry.remove(parseImageRef(ref)), "already gone").toBe(true);
    expect(manifests.has(`gustwork/snapshots:${sha(pushed.body)}`)).toBe(false);
  });

  it("says which platform is missing, and refuses to remove by tag", async () => {
    const registry = new Registry({ credentials: () => ({ username: "user", password: "pass" }) });
    await expect(registry.manifest(parseImageRef(`${host}/env/ruby:3.4`), { os: "linux", architecture: "s390x" })).rejects.toThrow(/no linux\/s390x image/);
    await expect(registry.remove(parseImageRef(`${host}/gustwork/snapshots:tag`))).rejects.toThrow(/by digest/);
  });

  it("names the registry and the reason when it cannot be reached", async () => {
    const refused = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5001"), { code: "ECONNREFUSED" }) });
    const registry = new Registry({ fetch: async () => Promise.reject(refused) });
    await expect(registry.manifest(parseImageRef("localhost:5001/gustwork/snapshots:tag"), { os: "linux", architecture: "amd64" })).rejects.toThrow("could not reach localhost:5001: ECONNREFUSED: connect ECONNREFUSED 127.0.0.1:5001");
  });

  it("fails clearly with wrong credentials", async () => {
    const registry = new Registry({ credentials: () => ({ username: "user", password: "wrong" }) });
    await expect(registry.manifest(parseImageRef(`${host}/env/ruby:arm`), { os: "linux", architecture: "arm64" })).rejects.toThrow(/could not get a token \(401\)/);
  });
});

describe("Registry.remove", () => {
  const image = "registry.internal/gustwork/snapshots";
  /** A registry that answers each DELETE with `answer(reference)`: a status, and an error code in the body. */
  function registry(answer: (reference: string) => [status: number, code?: string]) {
    const asked: string[] = [];
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      expect(init?.method).toBe("DELETE");
      const reference = String(input).split("/manifests/")[1]!;
      asked.push(reference);
      const [status, code] = answer(reference);
      return new Response(code ? JSON.stringify({ errors: [{ code }] }) : null, { status });
    }) as typeof fetch;
    return { registry: new Registry({ fetch: fake }), asked };
  }

  it("deletes a tag it is given before the image, which Google's registry keeps while it has one", async () => {
    const tags = new Set(["left"]);
    const google = registry((reference) => (reference.startsWith("sha256:") ? (tags.size ? [400, "GOOGLE_MANIFEST_DANGLING_TAG"] : [202]) : (tags.delete(reference), [202])));
    expect(await google.registry.remove(parseImageRef(`${image}:left@sha256:a`))).toBe(true);
    expect(google.asked).toEqual(["left", "sha256:a"]);
    expect(tags.size).toBe(0);
  });

  it("deletes the image also where a tag can't be deleted", async () => {
    const plain = registry((reference) => (reference.startsWith("sha256:") ? [202] : [400, "DIGEST_INVALID"]));
    expect(await plain.registry.remove(parseImageRef(`${image}:left@sha256:a`))).toBe(true);
    expect(plain.asked).toEqual(["left", "sha256:a"]);
    expect(plain.registry.deletes).toBe(true);
  });

  it.each<[string, [number, string?]]>([
    ["deletes nothing", [405, "UNSUPPORTED"]],
    ["says so with a 400", [400, "UNSUPPORTED"]],
    ["lets these credentials only push", [403, "DENIED"]],
  ])("asks no more once the registry %s", async (_, answer) => {
    const closed = registry(() => answer);
    expect(await closed.registry.remove(parseImageRef(`${image}@sha256:a`))).toBe(true);
    expect(closed.registry.deletes).toBe(false);
    expect(await closed.registry.remove(parseImageRef(`${image}@sha256:b`))).toBe(true);
    expect(closed.asked).toEqual(["sha256:a"]);
  });

  it("goes on after a refusal that is about one image, and tries again after a failure", async () => {
    const answers: [number, string?][] = [[400, "GOOGLE_MANIFEST_DANGLING_TAG"], [503], [202]];
    const busy = registry(() => answers.shift()!);
    const remove = () => busy.registry.remove(parseImageRef(`${image}@sha256:a`));
    expect([await remove(), await remove(), await remove()]).toEqual([true, false, true]);
    expect(busy.registry.deletes).toBe(true);
  });
});
