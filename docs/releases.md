# Releases

Gustwork ships as signed container images, a Helm chart and a GitHub Release
for every version. You don't need Node, pnpm or a checkout to run it.

> **No release is published yet**, so the downloads, images and chart on this
> page return 404 or "not found". Until the first one is out,
> [install from a checkout](install.md#install-from-a-checkout).

| What | Where |
| --- | --- |
| Web app | `ghcr.io/maxbenschop/gustwork-web:X.Y.Z` |
| Worker (also runs `gustwork-migrate`, the schema upgrade) | `ghcr.io/maxbenschop/gustwork-worker:X.Y.Z` |
| Default sandbox image | `ghcr.io/maxbenschop/gustwork-sandbox:X.Y.Z` |
| Operator console, for hosted Gustwork only ([operator-console.md](operator-console.md)) | `ghcr.io/maxbenschop/gustwork-console:X.Y.Z` |
| Helm chart | `oci://ghcr.io/maxbenschop/charts/gustwork`, chart version = `X.Y.Z` |
| Release notes, pinned `docker-compose.yml`, `env.example`, `install.sh` | [GitHub Releases](https://github.com/maxbenschop/gustwork/releases) |
| Offline bundle (every image, the chart, the compose files), per architecture | The same GitHub Release; see [air-gapped.md](air-gapped.md) |

Images are built for `linux/amd64` and `linux/arm64`. Each version is tagged
`X.Y.Z`, `X.Y` and (for the newest stable release) `latest`. Pre-releases
(`X.Y.Z-rc.1`) get only their own tag. A patch for the older supported minor
(say `1.4.3` after `1.5.0`) moves `1.4` but not `latest`, and is not marked as
the Latest GitHub Release. `X.Y` and `latest` move last, once every image of a
version is published and signed.

## Running a release

### One server, with HTTPS

[install.md](install.md): one command installs a release behind Caddy, and
`gustwork upgrade` moves it to the next one.

### Docker compose

```sh
curl -fsSLO https://github.com/maxbenschop/gustwork/releases/latest/download/docker-compose.yml
curl -fsSL -o .env https://github.com/maxbenschop/gustwork/releases/latest/download/env.example
# edit .env: GUSTWORK_SECRET_KEY, POSTGRES_PASSWORD (openssl rand -hex 24), the GitHub App settings
docker compose up -d
```

This is for one machine. Every published port (the web app on 3000, the
browser terminal on 3200, SSH into sandboxes on 2222, Postgres on 5432)
answers on `127.0.0.1` only, and `docker compose` refuses to start without a
`POSTGRES_PASSWORD`. `GUSTWORK_BIND` in `.env` publishes the web app, the
terminal and SSH on another address; Postgres stays on `127.0.0.1`. Docker's
published ports bypass `ufw`, so on a server use [install.md](install.md),
or put your own TLS proxy in front before you set `GUSTWORK_BIND`.

The compose file attached to a release pins that version. `GUSTWORK_VERSION` in
`.env` overrides it; the `docker-compose.yml` in the repository defaults to
`latest`. `docker compose up -d` runs Postgres, a one-off `migrate` container
that creates or upgrades the schema, the web app on port 3000 and a worker. It
also pulls the default sandbox image before the worker starts.

To pull from your own registry instead of ghcr.io and Docker Hub, set
`GUSTWORK_REGISTRY` (and `GUSTWORK_POSTGRES_IMAGE`) in `.env`;
[air-gapped.md](air-gapped.md) shows how to mirror the images.

To build everything from a checkout instead (development):

```sh
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

### Helm

```sh
helm install gustwork oci://ghcr.io/maxbenschop/charts/gustwork --version X.Y.Z -n gustwork
```

The chart's images default to the published ones at its `appVersion`, and a
pre-install/pre-upgrade Job runs `gustwork-migrate`. Create the Secret first; see
[deploy-kubernetes.md](deploy-kubernetes.md).

## Upgrading

1. Read the release notes' **Breaking changes / upgrade steps** for every
   version between yours and the target.
2. Docker compose: set `GUSTWORK_VERSION` (or download the new release's
   `docker-compose.yml`), then `docker compose pull && docker compose up -d`.
   Helm: `helm upgrade gustwork oci://ghcr.io/maxbenschop/charts/gustwork --version X.Y.Z`.
3. The schema upgrades before the new web app and worker start. Back up
   Postgres first.

Skipping minor versions is supported within the support window unless the
notes say otherwise.

## Versioning

Gustwork follows [semantic versioning](https://semver.org) for what operators
depend on: environment variables, Helm values, the blueprint format, the
`gustwork` CLI, and the database (upgrades in place, never a manual migration
without notice).

- **Patch** (`1.4.1`): fixes and security updates. No configuration changes.
- **Minor** (`1.5.0`): new features. Existing settings keep working;
  deprecated ones log a warning for at least one minor version before they go.
- **Major** (`2.0.0`): may remove settings or need upgrade steps, all listed
  in the release notes.

Before 1.0, minor versions (`0.x`) may break things; the notes say how.

## Support window

The two latest minor versions get fixes. Security fixes go out as patch
releases for both; other fixes land in the latest minor only. When `1.6.0` is
released, `1.4.x` stops getting updates.

## Verifying a release

Every image and the chart are signed with [cosign](https://docs.sigstore.dev)
keyless signing by the release workflow; no keys to distribute. Use cosign 3
or newer: older versions look for signatures in another place and report
`no signatures found`. Check that an image was built by this repository's
release workflow from a version tag:

```sh
cosign verify ghcr.io/maxbenschop/gustwork-web:X.Y.Z \
  --certificate-identity-regexp '^https://github\.com/maxbenschop/gustwork/\.github/workflows/release\.yml@refs/tags/v' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

The same works for `gustwork-worker`, `gustwork-sandbox`, `gustwork-console` and
`ghcr.io/maxbenschop/charts/gustwork:X.Y.Z`.

Each image also carries an SPDX SBOM and SLSA provenance as attestations:

```sh
docker buildx imagetools inspect ghcr.io/maxbenschop/gustwork-web:X.Y.Z --format '{{ json .SBOM }}'
docker buildx imagetools inspect ghcr.io/maxbenschop/gustwork-web:X.Y.Z --format '{{ json .Provenance }}'
```

Every image is scanned with Trivy before any of them is pushed; a critical
vulnerability with a fix available in any one stops the whole release, so no
tag moves. Between releases the same scan, and a dependency audit, run
weekly on `preview` ([security.md](security.md#supply-chain-and-scanning)).

## Agent CLIs

The sandbox image holds Claude Code and Codex at the versions pinned in
[`docker/sandbox/Dockerfile`](../docker/sandbox/Dockerfile). Gustwork depends
on their flags and on what they print, and a new version can change both, so a
rebuild never brings one in by itself. `gustwork check agents` tells whether a
version works: in a container without a network, both CLIs do a small task
against a stand-in for the model. They have to call the address they are given
with the run's key, send nothing that the model gateway refuses or leaves out
([What the provider may open](security.md#model-access)), use an MCP tool
without asking, hand back their answer, and say why when a call is refused. It
takes well under a minute and needs Docker and the image, but no install and no
model key.

**Raising a version (maintainers).** Dependabot doesn't see these two, so it is
done by hand:

1. Try it in the image you have:
   `pnpm gustwork check agents --claude-code X.Y.Z --codex X.Y.Z`. It installs
   them in the throwaway container only.
2. When it passes, change `CLAUDE_CODE_VERSION` or `CODEX_VERSION` in the
   Dockerfile and open a pull request. The "Security scans" workflow builds the
   image and runs the same check on it.
3. When it fails, the fix belongs in `packages/harness`, in the same pull
   request. A new tool of the provider's that opens no address goes on the list
   in `packages/gateway/src/reach.ts`.

**Your own versions.** Build the image with other ones
(`docker build --build-arg CODEX_VERSION=X.Y.Z -t <image> docker/sandbox`), or
start from any image that has the CLIs, and check it before runs use it:
`pnpm gustwork check agents --image <image>` in a checkout, or
`docker compose exec worker gustwork check agents --image <image>` on a Docker
install.

## Cutting a release (maintainers)

Work reaches `main` through `preview`, the default branch
([CONTRIBUTING.md](../CONTRIBUTING.md#branches)). A release is cut from
`main`; a release candidate may be cut from `preview`.

1. Set the version: `pnpm release:version X.Y.Z`. It updates `package.json`
   and the chart's `version` and `appVersion` (which pick the image tags).
2. Breaking changes or manual steps? Write them in
   `docs/upgrades/X.Y.Z.md`; the release notes include it under
   **Breaking changes / upgrade steps**. Label such PRs `breaking change` so
   the generated notes group them.
3. Merge that to `preview`. To try the images before anyone depends on them,
   set the version to `X.Y.Z-rc.1`, tag that commit on `preview`
   (`git tag vX.Y.Z-rc.1 && git push origin vX.Y.Z-rc.1`) and walk the
   [manual checklist](qa.md) with what it publishes. A pre-release gets only
   its own tag, is not held back by the end-to-end gate, and never moves
   `latest`. Set the version back to `X.Y.Z` before promoting.
4. Promote `preview` to `main` with a merge commit. A stable release needs a
   week of green nightly [end-to-end runs](e2e.md#the-release-gate) on preview;
   check with `pnpm --filter @gustwork/e2e release:gate` and walk the
   [manual checklist](qa.md) before a minor release.
5. Tag the promotion's merge commit on `main` and push the tag:
   `git tag vX.Y.Z && git push origin vX.Y.Z`. The workflow refuses a stable
   tag on a commit that is not on `main`.

A patch for the older supported minor (`1.4.3` after `1.5.0`) can't come from
`main`, which has moved on. Make a `release/1.4` branch from that minor's
last tag, put the fix there by pull request, and tag it on that branch; the
workflow accepts a stable tag on a `release/` branch too.

[`.github/workflows/release.yml`](../.github/workflows/release.yml) then checks
the versions match the tag and the end-to-end gate is open, scans the images, and
builds and pushes them, each platform on a runner of its own kind. When all of
them are there, one job tags and signs them, and moves `X.Y` and `latest` last.
It publishes and signs the chart, and creates the GitHub Release with notes from
merged PRs (grouped by [`.github/release.yml`](../.github/release.yml)), the
pinned `docker-compose.yml`, `env.example`, and the one-server installer
(`install.sh`, `compose.server.yml`). A last job builds the offline bundles
from the published images (`scripts/offline-bundle.sh`), signs them and
attaches them.

When a job fails, use **Re-run failed jobs** on that run: it goes on where it
stopped. Until every image is published and signed, `X.Y` and `latest` stay on
the version before.

### The first release

The install commands in the README answer 404 until a stable release exists and
the public can reach it. A release candidate is not enough: GitHub's
`releases/latest` skips pre-releases. Test a candidate with its own URL
(`releases/download/vX.Y.Z-rc.1/install.sh`) and `install --version X.Y.Z-rc.1`.

GitHub Actions must be able to start jobs, or the tag publishes nothing: check
the account's billing and spending limit first. Three more things are done
once, by hand, because they are settings and not code.

1. **Make the repository public** before tagging (Settings → General →
   Change visibility). The installer and `docker-compose.yml` are downloaded
   from the GitHub Release, which only the public can reach in a public
   repository. Public repositories also don't pay for Actions minutes, and a
   release is the most expensive run there is: four images built for two
   architectures.
2. **Turn on private vulnerability reporting** in the repository's security
   settings. [SECURITY.md](../SECURITY.md) sends reporters to it, and GitHub
   only offers it on a public repository.
3. **Make the packages public** after the workflow has run: `gustwork-web`,
   `gustwork-worker`, `gustwork-sandbox`, `gustwork-console` and
   `charts/gustwork` on ghcr.io (each package's settings → Change
   visibility). GitHub creates a package private. The release workflow itself
   does not depend on this: its last job pulls the images signed in.

Then check it the way a stranger would, signed out and on a clean server: the
README's install commands, `docker pull ghcr.io/maxbenschop/gustwork-web:X.Y.Z`, and the
`cosign verify` command above.

When all of that works, remove the "No release is published yet" notes from the
README, [install.md](install.md) and this page, move the README's
"Install from a checkout" below the release commands, and tick
"A first release" in [roadmap.md](roadmap.md).
