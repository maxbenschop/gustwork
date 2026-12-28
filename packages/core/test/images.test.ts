import { describe, expect, it } from "vitest";
import { DEFAULT_IMAGE_REGISTRIES, imageProblem, imageRegistries, imageRegistry } from "../src/images";

describe("imageRegistry", () => {
  it("follows Docker's rule for what the first path component is", () => {
    expect(imageRegistry("node:24")).toEqual({ registry: "docker.io", rest: "node:24" });
    expect(imageRegistry("acme/sandbox")).toEqual({ registry: "docker.io", rest: "acme/sandbox" });
    expect(imageRegistry("ghcr.io/acme/sandbox:1")).toEqual({ registry: "ghcr.io", rest: "acme/sandbox:1" });
    expect(imageRegistry("localhost/x").registry).toBe("localhost");
    expect(imageRegistry("registry:5000/x").registry).toBe("registry:5000");
  });
});

describe("imageProblem", () => {
  it.each([
    "node:24-bookworm-slim",
    "acme/sandbox",
    "docker.io/library/node:24",
    "index.docker.io/acme/sandbox:1",
    "ghcr.io/acme/sandbox:latest",
    "GHCR.IO/acme/sandbox",
    "quay.io/acme/sandbox@sha256:" + "a".repeat(64),
    "gcr.io/proj/img:v1.2.3@sha256:" + "b".repeat(64),
    "public.ecr.aws/docker/library/node:24",
  ])("allows %s", (ref) => {
    expect(imageProblem(ref)).toBeNull();
  });

  it.each([
    ["localhost:5000/x", /port or an address/],
    ["localhost/x", /by address/],
    ["127.0.0.1/x", /by address/],
    ["10.0.0.5:5000/x", /port or an address/],
    ["169.254.169.254/latest", /by address/],
    ["[::1]:5000/x", /port or an address/],
    ["ghcr.io:443/acme/sandbox", /port or an address/],
    ["registry.internal/acme/sandbox", /not an allowed registry/],
    ["ghcr.io.evil.example/acme/sandbox", /not an allowed registry/],
    ["0x7f.0.0.1/x", /not an allowed registry/],
    ["https://ghcr.io/acme/sandbox", /not an image reference/],
    ["ghcr.io/acme/sandbox --privileged", /not an image reference/],
    ["--privileged", /not an image reference/],
    ["ghcr.io/acme/../x", /not an image reference/],
    ["ghcr.io/Acme/Sandbox", /not an image reference/],
    ["", /empty/],
    ["snapshot:o-22222222-2222-4222-8222-222222222222-default-acme-api-main-1765000000-a1b2c3.ext4", /snapshot reference/],
    ["Snapshot:x.ext4", /snapshot reference/],
  ])("refuses %s", (ref, why) => {
    expect(imageProblem(ref)).toMatch(why);
  });

  it("uses the operator's list, where no registry means Docker Hub", () => {
    const only = ["registry.example.com"];
    expect(imageProblem("registry.example.com/team/sandbox:1", only)).toBeNull();
    expect(imageProblem("node:24", only)).toMatch(/docker\.io, which is not an allowed registry/);
    expect(imageProblem("ghcr.io/acme/sandbox", only)).toMatch(/registry\.example\.com/);
  });
});

describe("imageProblem with a snapshot repository", () => {
  const registries = ["ghcr.io", "docker.io"];
  it.each([
    ["ghcr.io/operator/snapshots", "ghcr.io/operator/snapshots:o-22222222-2222-4222-8222-222222222222-default-acme-api-main"],
    ["ghcr.io/operator/snapshots", "ghcr.io/operator/snapshots@sha256:" + "a".repeat(64)],
    ["ghcr.io/operator/snapshots:ignored", "GHCR.IO/operator/snapshots"],
    ["operator/snapshots", "index.docker.io/operator/snapshots:1"],
    ["docker.io/library/snapshots", "snapshots:1"],
  ])("refuses an image in %s: %s", (repository, ref) => {
    expect(imageProblem(ref, registries, repository)).toMatch(/snapshot reference/);
  });

  it("leaves other repositories on the same registry alone", () => {
    expect(imageProblem("ghcr.io/operator/snapshots-base:1", registries, "ghcr.io/operator/snapshots")).toBeNull();
    expect(imageProblem("ghcr.io/operator/snapshots/x:1", registries, "ghcr.io/operator/snapshots")).toBeNull();
    expect(imageProblem("ghcr.io/acme/sandbox:1", registries, "")).toBeNull();
  });
});

describe("imageRegistries", () => {
  it("reads GUSTWORK_IMAGE_REGISTRIES, falling back to the public registries", () => {
    expect(imageRegistries(undefined)).toEqual(DEFAULT_IMAGE_REGISTRIES);
    expect(imageRegistries("  ")).toEqual(DEFAULT_IMAGE_REGISTRIES);
    expect(imageRegistries("Docker.io, ghcr.io")).toEqual(["docker.io", "ghcr.io"]);
  });
});
