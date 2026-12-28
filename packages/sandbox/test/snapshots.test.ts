import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DockerSandboxProvider, startDockerBackend } from "../src/index";

describe("DockerSandboxProvider.isSnapshot", () => {
  const provider = new DockerSandboxProvider({ image: "gustwork-sandbox:local" });

  it.each([
    "sha256:" + "a".repeat(64),
    "SHA256:" + "A".repeat(64),
    "a".repeat(64),
    "0123456789ab",
    "gustwork-snapshot:o-11111111-1111-4111-8111-111111111111-default-acme-api-main",
    "gustwork-snapshot",
    "docker.io/library/gustwork-snapshot:x",
    "library/gustwork-snapshot@sha256:" + "b".repeat(64),
  ])("%s is a snapshot reference", (image) => {
    expect(provider.isSnapshot(image)).toBe(true);
  });

  it.each(["gustwork-sandbox:local", "node:24-bookworm-slim", "ghcr.io/acme/sandbox:1", "acme/gustwork-snapshot-tools:1", "node@sha256:" + "c".repeat(64)])("%s is an image a person may name", (image) => {
    expect(provider.isSnapshot(image)).toBe(false);
  });
});

/**
 * A Docker host in a file next to the script: its containers, and its images with their names and labels.
 * It follows Docker's rules for `commit` (moby's daemon/commit.go: a container's labels go into the image)
 * and `image rm` (daemon/images/image_delete.go: by its ID, an image also loses the only name it has).
 */
const DOCKER = `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require("node:fs");
const file = require("node:path").join(__dirname, "host.json");
const host = JSON.parse(readFileSync(file, "utf8"));
const args = process.argv.slice(2);
const values = (name) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));
const labels = (list) => Object.fromEntries(list.map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const fail = (message) => (process.stderr.write("Error response from daemon: " + message + "\\n"), (process.exitCode = 1));
const id = () => String(++host.made).padStart(64, "0");
const verbs = {
  "network inspect": () => console.log("true"),
  "network connect": () => {},
  "inspect -f": () => console.log("10.9.0.2"),
  "run -d": () => {
    const image = args.at(-3);
    if (image.startsWith("sha256:") && !host.images[image]) return fail("No such image: " + image);
    const container = id();
    host.containers[container] = { image, labels: { ...host.images[image]?.labels, ...labels(values("--label")) } };
    console.log(container);
  },
  "rm -f": () => delete host.containers[args[2]],
  "commit --change": () => {
    const [container, tag] = args.slice(-2);
    const image = "sha256:" + id();
    for (const other of Object.values(host.images)) other.tags = other.tags.filter((t) => t !== tag);
    host.images[image] = { tags: [tag], labels: { ...host.containers[container].labels, ...labels(values("--change").flatMap((c) => (c.startsWith("LABEL ") ? [c.slice(6)] : []))) } };
    console.log(image);
  },
  "image ls": () => {
    if (host.down) return fail("Cannot connect to the Docker daemon");
    const label = values("--filter")[0].slice("label=".length);
    // One line per name, as with every "docker image ls".
    for (const [image, i] of Object.entries(host.images)) if (label in i.labels) for (const _ of i.tags.length ? i.tags : [""]) console.log(image);
    for (const image of host.vanishing) console.log(image);
  },
  "image inspect": () => {
    for (const image of args.slice(4)) {
      const i = host.images[image];
      if (i) console.log(JSON.stringify({ Id: image, RepoTags: i.tags, Comment: i.comment ?? "", Config: { Labels: i.labels } }));
      else fail("No such image: " + image);
    }
  },
  "image rm": () => {
    const ref = args[2];
    const image = host.images[ref] ? ref : Object.keys(host.images).find((k) => host.images[k].tags.includes(ref));
    if (!image) return fail("No such image: " + ref);
    const { tags } = host.images[image];
    const repositories = new Set(tags.map((t) => t.split(":")[0]));
    if (ref !== image && tags.length > 1) return void (host.images[image].tags = tags.filter((t) => t !== ref));
    if (repositories.size > 1) return fail("conflict: unable to delete " + image + " (must be forced) - image is referenced in multiple repositories");
    if (Object.values(host.containers).some((c) => c.image === image)) return fail("conflict: unable to delete " + image + " (cannot be forced) - image is being used by running container");
    delete host.images[image];
  },
};
verbs[args[0] + " " + args[1]]();
writeFileSync(file, JSON.stringify(host));
`;

describe("snapshots on a Docker host", () => {
  const NAME = "o-11111111-1111-4111-8111-111111111111-w0a1b2c3d-default-acme-api-main";
  let tmp: string;
  let docker: string;
  type Host = { made: number; down?: boolean; containers: Record<string, unknown>; images: Record<string, { tags: string[]; labels: Record<string, string>; comment?: string }>; vanishing: string[] };
  const host = (): Host => JSON.parse(readFileSync(join(tmp, "host.json"), "utf8"));
  const change = (fn: (h: Host) => void) => {
    const h = host();
    fn(h);
    writeFileSync(join(tmp, "host.json"), JSON.stringify(h));
  };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "gustwork-snapshots-"));
    docker = join(tmp, "docker");
    writeFileSync(docker, DOCKER);
    chmodSync(docker, 0o755);
    writeFileSync(join(tmp, "host.json"), JSON.stringify({ made: 0, containers: {}, images: {}, vanishing: [] }));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const install = async (network = "gustwork-sandbox") => (await startDockerBackend({ image: "gustwork-sandbox:local", proxyPort: 3128, network, workerContainer: "worker", docker })).provider;
  /** A snapshot as `buildSnapshot` takes one: from a sandbox it labels, and removes after. */
  const taken = async (provider: Awaited<ReturnType<typeof install>>, name = NAME) => {
    const sandbox = await provider.create({ labels: { organization: "acme", worker: "0a1b2c3d", snapshot: name, pooled: "1700000000" } });
    const image = await provider.snapshot!(sandbox, name);
    await sandbox.destroy();
    return image;
  };

  it("finds every snapshot by its label, also the ones whose tag went to the next", async () => {
    const provider = await install();
    const images = [await taken(provider), await taken(provider), await taken(provider, "Other/Name")];
    expect(host().images[images[0]!]!.tags).toEqual([]);
    expect(await provider.listSnapshots!()).toEqual([
      { image: images[0], name: NAME },
      { image: images[1], name: NAME },
      { image: images[2], name: "other-name" },
    ]);
    for (const image of images) expect(await provider.removeSnapshot!(image)).toBe(true);
    expect(host().images).toEqual({});
    expect(await provider.listSnapshots!()).toEqual([]);
    expect(await provider.removeSnapshot!(images[0]!), "already gone").toBe(true);
  });

  it("lists nothing a person made from a snapshot", async () => {
    const provider = await install();
    const [kept, plain] = [await taken(provider), await taken(provider)];
    // `docker commit` of the sandbox of a run, to keep what the agent did there.
    const run = await provider.create({ image: plain, labels: { pool: "acme|default|acme/api|main", run: "r1", worker: "0a1b2c3d" } });
    change((h) => {
      // `docker tag <id> mine:1`
      h.images[kept]!.tags.push("mine:1");
      h.images["sha256:committed"] = { tags: [], labels: (h.containers[run.id] as { labels: Record<string, string> }).labels };
      // `docker build` with FROM that snapshot, with and without a name.
      h.images["sha256:built"] = { tags: [], labels: h.images[plain]!.labels, comment: "buildkit.dockerfile.v0" };
      h.images["sha256:named"] = { tags: ["acme/tools:1"], labels: h.images[plain]!.labels };
    });
    expect(await provider.listSnapshots!()).toEqual([{ image: plain, name: NAME }]);
  });

  it("leaves a snapshot a person gave a name to that person, and takes only its own name off", async () => {
    const provider = await install();
    const [latest, older] = [await taken(provider, "latest"), await taken(provider)];
    await taken(provider);
    change((h) => {
      h.images[latest]!.tags.push("mine:1");
      // This one's own tag has gone to the next snapshot: the person's is the only name it has.
      h.images[older]!.tags.push("mine:2");
    });
    expect(await provider.removeSnapshot!(latest)).toBe(true);
    expect(await provider.removeSnapshot!(older)).toBe(true);
    expect(host().images[latest]!.tags).toEqual(["mine:1"]);
    expect(host().images[older]!.tags).toEqual(["mine:2"]);
  });

  it("keeps a snapshot while a sandbox runs from it", async () => {
    const provider = await install();
    const image = await taken(provider);
    const sandbox = await provider.create({ image });
    expect(await provider.removeSnapshot!(image)).toBe(false);
    expect(host().images[image]!.tags).toHaveLength(1);
    await sandbox.destroy();
    expect(await provider.removeSnapshot!(image)).toBe(true);
    expect(host().images).toEqual({});
  });

  it("leaves another install on the same host its snapshots", async () => {
    const [production, staging] = [await install("production"), await install("staging")];
    const [a, b] = [await taken(production, "a"), await taken(staging, "b")];
    // From before the label said which install made it: its organization then has to tell.
    const old = await taken(production, "old");
    change((h) => void delete h.images[old]!.labels["gustwork.network"]);
    expect(await production.listSnapshots!()).toEqual([{ image: a, name: "a" }, { image: old, name: "old" }]);
    expect(await staging.listSnapshots!()).toEqual([{ image: b, name: "b" }, { image: old, name: "old" }]);
  });

  it("goes on when a snapshot disappears while it looks, and says so when Docker does not answer", async () => {
    const provider = await install();
    const image = await taken(provider);
    change((h) => void h.vanishing.push("sha256:gone"));
    expect(await provider.listSnapshots!()).toEqual([{ image, name: NAME }]);
    change((h) => void (h.down = true));
    await expect(provider.listSnapshots!()).rejects.toThrow("docker image ls failed: Error response from daemon: Cannot connect to the Docker daemon");
  });
});
