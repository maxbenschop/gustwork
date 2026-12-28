# Air-gapped and restricted-network installs

Gustwork runs on a network with no internet access: with a self-hosted model,
GitHub Enterprise Server, and your own mirrors for images and packages. This
page covers what to carry across and how to set it up.

## What Gustwork connects to

Gustwork opens connections only to what you configure.

| From | To | Set by |
| --- | --- | --- |
| Web app, worker | Postgres | `DATABASE_URL` |
| Worker | Your GitHub Enterprise Server: its API and git | `GITHUB_URL` and `GITHUB_API_URL`, or the App from Admin → Setup |
| Worker (model gateway) | Your model server | Admin → Models |
| Sandboxes | The worker's proxy only; through it, the hosts their environment allows | Admin → Environments |
| Worker (Go module gateway) | `proxy.golang.org`, and `storage.googleapis.com` where that keeps large modules, when a sandbox asks for a Go module | Admin → Environments: only for one that allows `proxy.golang.org` |
| Docker or Kubernetes nodes | Your image registry | The image names (below) |

There is no telemetry, update check, licence check or price download. Model
prices are a table in the code. The web app serves its own font and loads
nothing from another site. Tracing, Slack, Linear, Jira, the docs connectors,
cloud secret stores and audit streaming connect only once you set them up.
Email goes through your SMTP server (`GUSTWORK_SMTP_URL`); without one,
sign-in links are written to the web app's log and `gustwork auth link
<email>` prints one.

Three things reach the internet unless you change them, and each has a section
below: the images (ghcr.io and Docker Hub), the certificate on a one-server
install (Let's Encrypt), and the default list of package registries sandboxes
may reach.

CI checks this on every change. `scripts/offline-e2e.sh` starts the stack from
the offline bundle on a Docker network with no route out, and takes a plan to
a reviewed draft pull request against local stand-ins for GitHub Enterprise
Server and a model server. It fails if the run fails, if the sandbox tries a
host outside the network, if `gustwork doctor` reports a failure, or if the web
app or the worker log a failed outbound request.

`scripts/offline-e2e-k8s.sh` runs the same check on Kubernetes: the bundle's
images pushed to a registry with `gustwork images push`, the bundle's Helm
chart, and the run's sandbox as a Pod. `scripts/offline-e2e/kind-airgap.sh`
makes a local cluster for it with no route out. It is not in CI yet; run it
before a release that changes the chart or the Kubernetes sandboxes.

## 1. Carry the bundle across

Every release has an offline bundle per architecture attached to its
[GitHub Release](https://github.com/maxbenschop/gustwork/releases):
`gustwork-offline-<version>-linux-amd64.tar.gz` and `-linux-arm64.tar.gz`,
each with a `.sha256` and a `.cosign.bundle` (the signature). Verify it on the
connected machine, with cosign 3 or newer, before it crosses:

```sh
sha256sum -c gustwork-offline-X.Y.Z-linux-amd64.tar.gz.sha256
cosign verify-blob gustwork-offline-X.Y.Z-linux-amd64.tar.gz \
  --bundle gustwork-offline-X.Y.Z-linux-amd64.tar.gz.cosign.bundle \
  --certificate-identity-regexp '^https://github\.com/maxbenschop/gustwork/\.github/workflows/release\.yml@refs/tags/v' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

An archive over 2 GB is attached in parts; join them first:
`cat gustwork-offline-X.Y.Z-linux-amd64.tar.gz.part-* > gustwork-offline-X.Y.Z-linux-amd64.tar.gz`.

To build a bundle yourself, from a checkout on a machine with internet access
and Docker: `scripts/offline-bundle.sh` (`--images pull --version X.Y.Z` takes
the published images instead of building them).

What is in it:

| File | What |
| --- | --- |
| `images.tar` | Every image: web, worker (which also runs the database migrations), the default sandbox, Postgres and Caddy |
| `images.txt` | Their names |
| `gustwork-X.Y.Z.tgz` | The Helm chart |
| `docker-compose.yml`, `compose.server.yml` | The compose files, pinned to this version |
| `gustwork` | The installer and the `gustwork` command ([install.md](install.md)) |
| `env.example` | Every setting |
| `SHA256SUMS` | Checksums of the files above |

On the inside:

```sh
tar -xzf gustwork-offline-X.Y.Z-linux-amd64.tar.gz
cd gustwork-offline-X.Y.Z-linux-amd64
sha256sum -c SHA256SUMS
```

## 2. Images

**One server.** Nothing to do: the installer in step 3 loads `images.tar` into
Docker. `./gustwork images load` does only that.

**Your own registry** (needed for Kubernetes, and when workers run on other
machines). Log in to it, then:

```sh
docker login registry.internal
./gustwork images push --registry registry.internal/gustwork
```

This loads the images, pushes each one as `registry.internal/gustwork/<name>:<tag>`
(`gustwork-web`, `gustwork-worker`, `gustwork-sandbox`, `postgres`, `caddy`)
and prints the settings to use. `./gustwork images list` shows the names.

## 3. Install

### One server

Run the bundle's installer. Inside a bundle it downloads nothing: the release
files and images come from the bundle.

```sh
sudo ./gustwork install --domain gustwork.corp.internal --email you@corp.internal \
  --tls-cert gustwork.crt --tls-key gustwork.key
```

- `--tls-cert` and `--tls-key`: a certificate from your own authority (PEM;
  put intermediates in the certificate file). Without internet access Let's
  Encrypt cannot issue one, so always pass one of the TLS options.
- `--tls internal` instead: Caddy signs with an authority it creates. Browsers
  and the GitHub Enterprise Server that delivers webhooks must then trust its
  root, which you copy out with
  `gustwork compose cp caddy:/data/caddy/pki/authorities/local/root.crt .`
- `--registry registry.internal/gustwork`: pull the images from your registry
  instead of loading `images.tar`.
- Docker and Compose 2.24 or newer must be installed already, from your
  package mirror. The installer cannot fetch them.

Everything else is as in [install.md](install.md). To change a setting later
(a new domain, a renewed certificate with `--tls-cert` and `--tls-key`), run
`sudo gustwork install` again: the installed command is enough, because the
release's images are already in Docker and nothing is pulled. If an image has
gone since (`docker image prune -a` removes the sandbox image when no run is
on), it stops before it changes anything and tells you to run the bundle's
`./gustwork install` instead, which loads the images again.

To upgrade, carry the next release's bundle across and run
`sudo ./gustwork upgrade` from it. The installed `gustwork upgrade` has no
bundle to read and would try to download the release.

### Docker compose by hand

```sh
./gustwork images load          # or: images push --registry ..., and set GUSTWORK_REGISTRY
cp env.example .env             # set GUSTWORK_SECRET_KEY, POSTGRES_PASSWORD and the settings below
docker compose up -d --pull never
```

`--pull never` makes Docker fail on a missing image instead of looking for it
on the internet. With a registry, set in `.env`:

```sh
GUSTWORK_REGISTRY=registry.internal/gustwork
GUSTWORK_POSTGRES_IMAGE=registry.internal/gustwork/postgres:17
```

### Kubernetes

Push the images (step 2), then install the chart from the bundle with your
registry in its values. [deploy-kubernetes.md](deploy-kubernetes.md) has the
rest (the Secret, the sandbox namespace, network policies).

```sh
helm install gustwork ./gustwork-X.Y.Z.tgz -n gustwork \
  --set web.image.repository=registry.internal/gustwork/gustwork-web \
  --set worker.image.repository=registry.internal/gustwork/gustwork-worker \
  --set sandbox.image=registry.internal/gustwork/gustwork-sandbox:X.Y.Z
```

Nodes pull sandbox images themselves, so the registry must be reachable from
them (`sandbox.imagePullSecret` for a private one). Use your own Postgres
through `DATABASE_URL`; if you turn on the chart's evaluation Postgres, also
set `postgresql.image.repository`. With snapshots, `sandbox.snapshots.repository`
must be in your registry too.

A Pod of your own that talks to the chart's evaluation Postgres (a one-off
`gustwork` command, say) needs the release's labels,
`app.kubernetes.io/name: gustwork` and `app.kubernetes.io/instance: <release>`:
its NetworkPolicy admits only the release's Pods.

## 4. GitHub Enterprise Server

Gustwork works with GitHub Enterprise Server. Self-managed GitLab, Azure
DevOps Server and Bitbucket Data Center are set up as described in
[code-hosts.md](code-hosts.md); they have not been tried without internet
access. Gitea is not supported yet.

In Admin → Setup, enter your server's address when connecting GitHub; Gustwork
creates its GitHub App there. Or set it in `.env`. Both URLs are needed: with
only `GITHUB_URL`, API calls would still go to `api.github.com`.

```sh
GITHUB_URL=https://ghe.corp.internal
GITHUB_API_URL=https://ghe.corp.internal/api/v3
GITHUB_APP_ID=
GITHUB_APP_PRIVATE_KEY=
```

Your server must reach Gustwork's address to deliver webhooks.

## 5. A self-hosted model

In Admin → Models, add your model server's address: anything with OpenAI's
Responses API ([vLLM](https://docs.vllm.ai/en/latest/serving/integrations/codex.html),
[Ollama](https://docs.ollama.com/integrations/codex),
[LM Studio](https://lmstudio.ai/docs/integrations/codex), LiteLLM) or the
Anthropic Messages API. **Test connection** makes the call an agent will make.
Reviews use Chat Completions, which these servers have too. They are streamed, so
a slow model can take its time, unless it stays silent for five minutes. Agents
and reviewers reach the server through the worker's model gateway, so sandboxes
need no allowlist entry for it.

The agent CLI has to match: Codex speaks the Responses API, Claude Code the
Anthropic API (put LiteLLM in front of a self-hosted model to use it). A server
that only has Chat Completions, such as TGI, can't run agents by itself: put
LiteLLM in front of it, with
[`use_chat_completions_api: true`](https://docs.litellm.ai/docs/response_api)
for that model.
Gustwork starts Claude Code with telemetry, update checks and error reports
switched off. Codex has no such switch set; what it tries beyond the model is
refused by the sandbox proxy and listed on the run as a blocked request.

## 6. Package mirrors for sandboxes

Sandboxes have no network except the worker's proxy
([security.md](security.md#sandbox-network)). An environment with no host list
of its own may reach the public registries (npm, PyPI, RubyGems, crates.io,
the Go proxy, Maven Central, Gradle's plugin portal), which do not exist on
your network. Point each environment at your mirror instead, in
Admin → Environments:

1. **Allowed hosts:** replace the list with your mirror, for example
   `artifactory.corp.internal` (add `:port` for a port other than 80 or 443).
   `GUSTWORK_EGRESS_ALLOW=artifactory.corp.internal` in `.env` allows it for
   every run instead.
2. **Config files:** add the files that tell each package manager where the
   mirror is. Gustwork writes them into every sandbox of that environment
   before the agent starts, readable by the sandbox user only. `~/` is that
   user's home directory.

| Package manager | Path | Example |
| --- | --- | --- |
| npm, pnpm | `~/.npmrc` | `registry=https://artifactory.corp.internal/api/npm/npm/` |
| Yarn 2+ | `~/.yarnrc.yml` | `npmRegistryServer: "https://artifactory.corp.internal/api/npm/npm/"` |
| pip | `~/.config/pip/pip.conf` | `[global]`<br>`index-url = https://artifactory.corp.internal/api/pypi/pypi/simple` |
| uv | `~/.config/uv/uv.toml` | `index-url = "https://artifactory.corp.internal/api/pypi/pypi/simple"` |
| Go | `~/.config/go/env` | `GOPROXY=https://artifactory.corp.internal/api/go/go`<br>`GOSUMDB=off` (or your checksum database) |
| Maven | `~/.m2/settings.xml` | a `<mirror>` with `<mirrorOf>*</mirrorOf>` and your repository URL |
| Gradle | `~/.gradle/init.gradle` | an init script that replaces the repositories |
| Cargo | `~/.cargo/config.toml` | `[source.crates-io]`<br>`replace-with = "internal"`<br>`[source.internal]`<br>`registry = "sparse+https://artifactory.corp.internal/api/cargo/crates/index/"` |
| Bundler | `~/.bundle/config` | `BUNDLE_MIRROR__HTTPS://RUBYGEMS__ORG/: "https://artifactory.corp.internal/api/gems/gems/"` |

The dialog has starting points for npm, pip, Go and Maven. Good to know:

- These files need no proxy settings, not for Maven and Gradle either: every
  sandbox has them ([security.md](security.md#java-and-go)).
- The Gradle wrapper downloads Gradle from the address in the repository's own
  `gradle/wrapper/gradle-wrapper.properties`. Point its `distributionUrl` at
  your mirror, or put that Gradle in the sandbox image.
- Up to 20 files per environment, 64 KB each. A change applies to runs started
  after you save.
- The files are also there while a repo snapshot is built, so
  `.gustwork/setup.sh` can install from the mirror. They are removed again
  before the snapshot is saved.
- Contents are encrypted like model keys and rotate with them. The agent, and
  anyone who takes over the sandbox, can read them: use a read-only token if
  the mirror needs one. The audit log records which paths changed, never the
  contents.
- They are not part of `gustwork config export` and `apply` yet.
- The default environment's files reach every run nobody picked an
  environment for: questions, plans and reviews, and hand-offs from Slack or
  the CLI. Without any environment, runs get no config files and the built-in
  host list, so create one and make it the default. A team's own default
  environment (**Teams → Defaults**) takes its place for that team's runs, so
  give it the same files.

When an install fails in a run, open the run: every refused request is listed
as a blocked request with its host. That is the host a config file still
points at.

**What needs root** (apt sources, a certificate authority) goes into the
sandbox image, because agents do not run as root. Start from the bundled
image, on a machine that reaches your mirrors:

```dockerfile
FROM registry.internal/gustwork/gustwork-sandbox:X.Y.Z
USER root
COPY corp-ca.crt /usr/local/share/ca-certificates/
RUN update-ca-certificates
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt
RUN rm -f /etc/apt/sources.list.d/debian.sources \
    && echo 'deb https://artifactory.corp.internal/artifactory/debian bookworm main' > /etc/apt/sources.list.d/corp.list
USER agent
```

Java keeps a list of authorities of its own. For a JDK that doesn't come from
Debian's packages ([security.md](security.md#java-and-go) shows how to add one),
also run this as root:

```dockerfile
RUN keytool -importcert -noprompt -cacerts -storepass changeit -alias corp-ca \
      -file /usr/local/share/ca-certificates/corp-ca.crt
```

Push it and name it as the environment's image. An image with other versions
of the agent CLIs than the bundled one: check it first, with
`gustwork check agents --image <image>` ([releases.md](releases.md#agent-clis)).

## Your own certificate authority

If your GitHub Enterprise Server, model server or mirrors use certificates
from an internal authority:

- **Web app and worker:** with Docker Compose, mount the authority's PEM file
  into both and set `NODE_EXTRA_CA_CERTS` to its path, in a
  `compose.override.yml` next to the install. On Kubernetes, put the file in a
  ConfigMap and name it in the chart's `caBundle.configMap`
  ([deploy-kubernetes.md](deploy-kubernetes.md#certificates-from-another-authority)).
- **Sandboxes:** add it to the sandbox image, as above.

## Checking an install

- `gustwork doctor` checks the database, the sandbox image, the egress proxy,
  the GitHub App, SMTP and every model provider, from where the worker runs.
- From a checkout, `scripts/offline-e2e.sh --bundle <dir>` runs the CI check
  described at the top against any bundle. `--keep` leaves the stack up.
- On a cluster: `scripts/offline-e2e-k8s.sh --bundle <dir> --registry
  registry.internal/gustwork [--push]` installs the chart in a namespace of its
  own, runs the same check and removes it again.
- The full acceptance suite can run against GitHub Enterprise Server and a
  local model: [e2e.md](e2e.md#on-a-network-without-internet-access).

## Not covered yet

- The acceptance suite has not been run against a real GitHub Enterprise
  Server and a real self-hosted model server by this project. The automated
  checks, on Docker and on Kubernetes, use stand-ins for both. What has been
  tried on real infrastructure: `gustwork images push` to a Docker registry,
  and the bundle's Helm chart on a kind cluster with no route out, where
  `helm test` passes and the check above takes a plan to a reviewed pull
  request.
- GitLab, Azure DevOps and Bitbucket Data Center without internet access
  (untried), and Gitea (not supported).
- The Firecracker sandbox provider and repo snapshots on Kubernetes have not
  been tried without internet access.
- Building the images from source without internet access. Use the bundle.
