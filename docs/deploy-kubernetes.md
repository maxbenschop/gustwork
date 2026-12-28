# Running Gustwork on Kubernetes

The Helm chart (`docker/helm/gustwork`) runs the web app and the workers, and
with `GUSTWORK_SANDBOX_PROVIDER=kubernetes` each sandbox is a Pod. Capacity is
the cluster's rather than one machine's, sandboxes survive a worker restart
until the reaper decides about them, and a RuntimeClass can put gVisor or a
VM between agent code and your nodes. See
[sandbox-providers.md](sandbox-providers.md) for how the providers compare.

## What you need

- **A network plugin that enforces NetworkPolicy** (Calico, Cilium, kindnet,
  most managed offerings when turned on). This is the whole network lockdown:
  without it sandboxes can reach the cluster and the internet. Workers test it
  when they start, by having one sandbox try to connect to another, and refuse
  to take work if that still succeeds after 30 seconds.
- **A namespace for sandboxes only** (default `gustwork-sandboxes`). Nothing
  else should run there: the policy and the reaper act on every Pod labelled
  `gustwork=sandbox` in it.
- **Images the nodes can pull**: the chart defaults to the published
  `ghcr.io/maxbenschop/gustwork-{web,worker,sandbox}` at its version
  ([releases.md](releases.md)). Environments with their own images need those
  in a registry the nodes can reach too.
- **Postgres**, reachable from the web app and the workers: a
  managed one (RDS, Cloud SQL, Azure Database) with backups turned on
  ([backup-and-restore.md](backup-and-restore.md)). The chart can run its own
  for an evaluation (`postgresql.enabled`, below).
- Kubernetes 1.28 or newer; 1.30 for SSH port forwarding and editors (they
  need the exec API's v5 protocol to close a stream).
- For HTTPS: an ingress controller (or a Gateway) and, to get the certificate
  by itself, [cert-manager](https://cert-manager.io) with an issuer.
- To scale workers by themselves: [KEDA](https://keda.sh). To scale the web
  app: metrics-server.

## Install with the chart

```sh
kubectl create namespace gustwork
kubectl -n gustwork create secret generic gustwork \
  --from-literal=DATABASE_URL=postgres://gustwork:...@db.example.com:5432/gustwork \
  --from-literal=GUSTWORK_SECRET_KEY="$(openssl rand -base64 32)"

helm install gustwork oci://ghcr.io/maxbenschop/charts/gustwork --version X.Y.Z -n gustwork \
  --set host=gustwork.example.com \
  --set ingress.enabled=true --set ingress.className=nginx \
  --set-string 'ingress.annotations.cert-manager\.io/cluster-issuer=letsencrypt-prod'
```

Point the DNS name at the ingress controller, open `https://gustwork.example.com`
and enter the setup code from `kubectl -n gustwork logs deploy/gustwork-web`
([sign-in.md](sign-in.md)). GitHub, model providers and sign-in are connected
in the app. `helm test gustwork -n gustwork` checks that the web app and every
worker are ready.

That gives the web app and the browser terminal. `ssh` and editor access to
sandboxes needs its own address, because it does not go through the Ingress:
see [Terminals and SSH](#terminals-and-ssh). Until then runs show an SSH
address that only works inside the cluster.

The Secret is the only thing to make by hand (Amazon RDS and Cloud SQL need
[a ConfigMap too](#certificates-from-another-authority)), and it must exist before
`helm install`: a pre-install and pre-upgrade hook Job (`migrate`, which runs
`gustwork-migrate` from the worker image) applies the database migrations
before any Pod starts; see [upgrading.md](upgrading.md). The chart's default
name for it is `gustwork` (`existingSecret`).

Your own builds instead: `--set web.image.repository=...,worker.image.repository=...`
(tags default to the chart's `appVersion`; set `web.image.tag` and
`worker.image.tag` to override) and `--set sandbox.image=registry/sandbox:tag`.
From a checkout, `docker/helm/gustwork` installs the same chart.
`values.schema.json` checks your values: a misspelled key fails the install
instead of being ignored.

### The Secret

Every key becomes an environment variable of the web app, the workers and the
migration Job. `.env.example` explains each one.

| Key | |
| --- | --- |
| `DATABASE_URL` | Required (not with `postgresql.enabled`). For a managed database, add what [its certificate](#certificates-from-another-authority) needs |
| `GUSTWORK_SECRET_KEY` | Required. 32 bytes, base64. Keep a copy: it decrypts the saved model API keys |
| `GUSTWORK_KMS_URL`, `GUSTWORK_KMS_TOKEN`, `GUSTWORK_ORGANIZATION_KEYS` | A Vault or OpenBao transit engine, or an AWS KMS, Google Cloud KMS or Azure Key Vault key, as the master key ([security.md](security.md#secrets-at-rest)). With a cloud key, give the web and worker service accounts the cloud identity (IRSA, workload identity) |
| `GUSTWORK_SECRET_KEY_NEXT`, `GUSTWORK_SECRET_KEY_PREVIOUS` | Only while rotating `GUSTWORK_SECRET_KEY` ([security.md](security.md#rotating-keys)); run `gustwork secrets rotate` with `kubectl exec` in a worker Pod |
| `GUSTWORK_EXTERNAL_SECRETS`, `VAULT_ADDR`, `VAULT_TOKEN` | Let saved secrets be references to Vault, AWS Secrets Manager or Google Secret Manager ([security.md](security.md#secrets-in-an-external-store)) |
| `GUSTWORK_OWNER_EMAIL`, `GUSTWORK_OWNER_NAME`, `GUSTWORK_ORG_NAME` | Set up without the setup code; the web log has a sign-in link instead |
| `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`, `GITHUB_URL`, `GITHUB_API_URL` | A GitHub App from the environment instead of Admin → Setup |
| `GUSTWORK_SMTP_URL`, `GUSTWORK_EMAIL_FROM` | Email for sign-in links and notifications |
| `GUSTWORK_SLACK_BOT_TOKEN`, `GUSTWORK_SLACK_SIGNING_SECRET` | Slack |
| `GUSTWORK_LINEAR_API_KEY`, `GUSTWORK_LINEAR_WEBHOOK_SECRET`, `GUSTWORK_JIRA_URL`, `GUSTWORK_JIRA_EMAIL`, `GUSTWORK_JIRA_API_TOKEN`, `GUSTWORK_JIRA_WEBHOOK_SECRET` | Issue trackers ([issue-trackers.md](issue-trackers.md)) |
| `GUSTWORK_NOTION_CLIENT_ID`, `GUSTWORK_NOTION_CLIENT_SECRET`, `GUSTWORK_ATLASSIAN_CLIENT_ID`, `GUSTWORK_ATLASSIAN_CLIENT_SECRET`, `GUSTWORK_GOOGLE_CLIENT_ID`, `GUSTWORK_GOOGLE_CLIENT_SECRET` | Docs connectors |
| `GOOGLE_DIRECTORY_CREDENTIALS` | Google groups for teams and roles |
| `GUSTWORK_METRICS_TOKEN`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` | Monitoring ([monitoring/README.md](monitoring/README.md)) |

`GUSTWORK_URL` counts only until an address is saved in the app, which first-run
setup does. When you change `host` later, change that one too: on Admin →
Security, or with `gustwork url https://<host>` in the worker's pod
([sign-in.md](sign-in.md#the-gustwork-url)).

Settings that are not secret can also go in `web.env` and `worker.env`. Leave
these out of the Secret; the chart sets them from its values: `GUSTWORK_URL`
(with `host`), `GUSTWORK_TRUSTED_PROXIES`, `GUSTWORK_ATTACH_URL`,
`GUSTWORK_SSH_HOST`, `GUSTWORK_WORKER_CONCURRENCY`,
`GUSTWORK_WORKER_DRAIN_SECONDS`, `GUSTWORK_SANDBOX_*` and `GUSTWORK_K8S_*`.

The caps per run, `GUSTWORK_RUN_TOKEN_BUDGET` and `GUSTWORK_RUN_BUDGET_USD`
([access-and-budgets.md](access-and-budgets.md)), are enforced by the worker
and shown by the web app (the hand-off dialog, Admin → Usage), so both need the
same values. Put them in the Secret or in `worker.env`: the chart passes the
ones in `worker.env` on to the web app. Don't set a different value in
`web.env`; the worker's would still apply, and the web app would show the
wrong cap.

### Certificates from another authority

Gustwork checks certificates against the public authorities. Amazon RDS and
Cloud SQL sign theirs with one of their own, and so may a GitHub Enterprise
Server or a model server in your network. Connections to those fail with
`self-signed certificate in certificate chain` or `unable to verify the first
certificate` until you add the authority: put its certificate in a ConfigMap,
as PEM (one file may hold several), and name that in `caBundle.configMap`. Like
the Secret, it must exist before `helm install`:

```sh
kubectl -n gustwork create configmap gustwork-ca --from-file=ca.crt=./authority.pem
helm install gustwork ... --set caBundle.configMap=gustwork-ca
```

The web app, the workers and the migration Job then trust it besides the public
ones, for Postgres and everything else they connect to. They read the file
(`/etc/gustwork/ca/ca.crt`) when they start: after changing it, run
`kubectl -n gustwork rollout restart deployment/gustwork-web statefulset/gustwork-worker`.
Sandboxes don't get it; see
[air-gapped.md](air-gapped.md#your-own-certificate-authority) for those.

For the database, `DATABASE_URL` has to ask for the check as well:

| Database | The authority | Add to `DATABASE_URL` |
| --- | --- | --- |
| Amazon RDS and Aurora. RDS refuses connections without TLS from PostgreSQL 15 on | [The bundle for your region](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.SSL.html), e.g. `https://truststore.pki.rds.amazonaws.com/eu-west-1/eu-west-1-bundle.pem` | `?sslmode=verify-full` |
| Cloud SQL, with an authority per instance (its default) | `gcloud sql instances describe <instance> --format='value(serverCaCert.cert)'` | `?uselibpqcompat=true&sslmode=verify-ca&sslrootcert=/etc/gustwork/ca/ca.crt` |
| Cloud SQL, with a shared or customer-managed authority | [The bundle for your region](https://cloud.google.com/sql/docs/postgres/manage-ssl-instance), or your own | `?sslmode=verify-full`, and connect to [the instance's DNS name](https://cloud.google.com/sql/docs/postgres/configure-ssl-instance) |
| Azure Database for PostgreSQL | None: it uses public ones | `?sslmode=verify-full` |

The second row checks the authority but not the name, because those certificates
don't hold the name you connect to. That is enough there: the authority signs
for that one instance only.

### What the chart creates

- the sandbox namespace, held to the `baseline` Pod Security Standard;
- the NetworkPolicy `gustwork-sandbox-egress`: sandbox Pods accept no
  connections and may open them only to worker Pods on the proxy port;
- a ServiceAccount for the workers, with a Role **in the sandbox namespace
  only**: create, get, list, patch and delete Pods, exec into them, and read
  the NetworkPolicy. Workers have no rights anywhere else in the cluster;
- the worker StatefulSet, and for each worker a Service for its terminal
  gateway and one for SSH;
- the web Deployment and Service, with a PodDisruptionBudget each for web and
  workers;
- with `ingress.enabled` an Ingress, or with `httpRoute.enabled` a Gateway API
  HTTPRoute: the web app at `/` and each worker's terminal WebSocket at
  `/_attach/<worker>`;
- NetworkPolicies for web and workers (below);
- the `migrate` Job, run as a Helm hook before each install and upgrade.

Web, workers and the migration Job run as user 1000 with a read-only root
filesystem, no capabilities and the default seccomp profile
(`podSecurityContext`, `securityContext`); `/tmp` is an emptyDir. Probes are
HTTP on the health endpoints ([monitoring/README.md](monitoring/README.md)).

Each sandbox talks to the worker that started its run, at that worker's Pod
IP: proxy credentials live in one worker's memory. The chart passes it as
`POD_IP`.

Useful values (`docker/helm/gustwork/values.yaml` has them all):

| Value | What it does |
| --- | --- |
| `host`, `scheme` | Where people reach Gustwork |
| `ingress.*`, `httpRoute.*` | The Ingress or HTTPRoute |
| `web.replicas`, `web.autoscaling.*` | Web replicas (default 2), or a HorizontalPodAutoscaler on CPU |
| `worker.replicas`, `worker.concurrency` | Workers, and runs per worker |
| `worker.autoscaling.*`, `worker.drainSeconds` | Scaling workers on load (below) |
| `worker.attach.ssh.*` | The SSH address and how it is published |
| `web.resources`, `worker.resources` | Requests and limits; the defaults suit a small install |
| `sandbox.runtimeClass` | RuntimeClass for sandbox Pods, e.g. `gvisor` or `kata` |
| `sandbox.cpus`, `sandbox.memory` | Limits per sandbox (default 4 and `8g`) |
| `sandbox.cpuRequest`, `sandbox.memoryRequest` | What each sandbox reserves (default `250m`, `512Mi`), so idle pooled sandboxes pack tightly |
| `sandbox.podSpec` | Merged into every sandbox Pod: `nodeSelector`, `tolerations`, `priorityClassName` |
| `sandbox.resourceQuota` | A ResourceQuota on the sandbox namespace: the hard cap on what agents can use |
| `sandbox.imagePullSecret` | Pull secret in the sandbox namespace for private images |
| `sandbox.snapshots.repository` | Turns repo snapshots on (below) |

### Terminals and SSH

People reach a sandbox through the worker that holds it, so every worker has
its own address, and writes it on the runs whose sandboxes it holds:

- **Browser terminal:** `wss://<host>/_attach/<release>-worker-<n>`, routed by
  the Ingress or HTTPRoute to that worker. The WebSocket must stay open: with
  ingress-nginx set `nginx.ingress.kubernetes.io/proxy-read-timeout: "3600"`
  in `ingress.annotations`.
- **SSH and editors:** worker 0 on `worker.attach.ssh.port` (2222), worker 1
  on the next port, and so on, at `worker.attach.ssh.host`. That is never
  `host`: `host` names the ingress controller, which does not carry SSH.
  Each worker has a Service `<release>-worker-<n>-ssh` of
  `worker.attach.ssh.service.type`:
  - `LoadBalancer`: one load balancer per worker. Give each a name:
    `--set worker.attach.ssh.service.type=LoadBalancer --set-string
    'worker.attach.ssh.host=$(POD_NAME).ssh.example.com'`, then make a DNS
    record per worker (`gustwork-worker-0.ssh.example.com`, ...) for the
    address `kubectl -n gustwork get svc` shows on its Service. Or point one
    name at all of them where your load balancer can share an address.
  - `NodePort`: set `service.nodePort` and `port` to the same number (say
    30022) and `worker.attach.ssh.host` to a node address; worker 1 is then
    on 30023.
  - `ClusterIP` (the default): not reachable from outside, and runs show the
    Service's in-cluster name (`<release>-worker-<n>-ssh.<namespace>.svc`).
    Behind your own TCP proxy, set `worker.attach.ssh.host` to the proxy's
    address; to hide SSH, set `worker.attach.ssh.enabled=false`.

  The chart refuses `LoadBalancer` or `NodePort` without
  `worker.attach.ssh.host`, since it cannot know that address.

### Scaling and upgrades

The web app keeps nothing in memory that matters (live updates go through
Postgres), so it runs two replicas by default and `web.autoscaling.enabled`
adds a HorizontalPodAutoscaler.

`worker.autoscaling.enabled` adds a KEDA ScaledObject: one worker for every
`worker.concurrency` runs that are queued or running, between `minReplicas`
and `maxReplicas`. Runs in progress count, so a busy worker is not scaled
away just because the queue is empty. KEDA reads `DATABASE_URL` from the
worker's environment and must be able to reach the database. Its role must
see every run: if `DATABASE_URL` is a role under row-level security (the
hosted `gustwork_app`), the count is always 0 and workers stay at
`minReplicas`, so set `worker.autoscaling.databaseUrlEnv` to
`GUSTWORK_SYSTEM_DATABASE_URL`. An install that connects as the tables'
owner needs nothing. KEDA connects from its own Pod, so it can't use
[`caBundle`](#certificates-from-another-authority): if your `DATABASE_URL`
relies on that, add the same URL with only `?sslmode=require` to the Secret
under another name, such as `KEDA_DATABASE_URL`, and set `databaseUrlEnv` to
that. KEDA then encrypts the connection without checking the certificate.

A worker that is told to stop (an upgrade, a scale-down, a node drain) first
drains: it takes no new runs and lets its own finish for
`worker.drainSeconds` (default 600), and people stay connected to its
sandboxes meanwhile. Runs still going after that are stopped and continue on
another worker from their last finished step, which is what a restart did to
every run before. To interrupt less, raise `worker.drainSeconds` (up to
86400); upgrades and scale-downs then wait that long per worker at most.
Workers restart one at a time. A run inside a `stack` step still fails when
it is stopped (docs/architecture.md, "Shutdown"), so the drain should be
longer than those steps take.

`helm upgrade` runs the migration Job, then replaces web Pods one by one
(a new one is ready before an old one goes) and workers one by one.

With `--wait` or `--atomic`, also pass `--timeout`: Helm gives up after 5
minutes, and each worker may drain for `worker.drainSeconds` before the next
one starts. Allow workers × (`drainSeconds` + 2 minutes to start), e.g.
`--timeout 40m` for three workers with the default 600. A timeout does not
stop the rollout, but `--atomic` then rolls the release back while the
migrations stay applied. Without `--wait`, Helm returns once the migrations
are done and the rollout goes on by itself
(`kubectl -n gustwork rollout status statefulset/gustwork-worker`).

### Network policies

`networkPolicy.enabled` (on by default) limits who may connect:

- web: its port 3000, from anything, or only from the release namespace and
  `networkPolicy.webFrom` (your ingress controller's namespace);
- workers: the egress proxy port from the sandbox namespace, the terminal and
  SSH gateways from anything or `networkPolicy.attachFrom`, and the probe and
  metrics port from the release namespace and `networkPolicy.metricsFrom`.

Outgoing connections are not limited: the workers are the sandboxes' proxy,
and both call Postgres, GitHub, model providers and your identity provider.

### Evaluating without a database

```sh
helm install gustwork oci://ghcr.io/maxbenschop/charts/gustwork --version X.Y.Z -n gustwork \
  --set postgresql.enabled=true
kubectl -n gustwork port-forward svc/gustwork-web 3000:3000
```

`postgresql.enabled` runs one Postgres Pod with a volume and sets
`DATABASE_URL` itself (the Secret then needs only `GUSTWORK_SECRET_KEY`). It
has no backups and no failover: not for production. There is no migration Job
in this mode; every web and worker Pod migrates in an init container before
it starts. `helm uninstall` keeps the volume and the `<release>-postgresql`
Secret.

### Coming from chart 0.1

Workers were a Deployment behind one `<release>-attach` Service. They are now
a StatefulSet with a Service per worker; `helm upgrade` replaces one with the
other. Change anything that pointed at `<release>-attach` to
`<release>-worker-0` (terminal, port 3200) and `<release>-worker-0-ssh`. The
Pods now run as a non-root user with a read-only root filesystem, and web
defaults to two replicas.

## Stronger isolation

Without a RuntimeClass, sandboxes are ordinary containers sharing each node's
kernel, with privilege escalation off, all capabilities dropped and the
default seccomp profile. Set `sandbox.runtimeClass` to a class your cluster
provides for more:

- **gVisor** (`runsc`): a user-space kernel between the agent and the node.
- **Kata Containers**: each Pod in its own lightweight VM.

Admin → Environments shows "Sandboxed container" for a RuntimeClass and
"Virtual machine" when its name says so (kata, firecracker, qemu...). Set
`GUSTWORK_K8S_ISOLATION` (`container`, `sandboxed-container`, `vm`) on the
workers when your class is named something else.

Run sandboxes on their own nodes when you can (`sandbox.podSpec.nodeSelector`
and a taint): it keeps a kernel exploit away from the workers, which hold the
credentials.

## Repo snapshots

A snapshot is the environment's image plus one layer holding what a sandbox
wrote: `/workspace` and the agent's home directory (the clone, installed
dependencies, caches). The worker reads those files out of the sandbox and
pushes the image itself; there is no Docker daemon and no build Pod.

```yaml
sandbox:
  imagePullSecret: registry-credentials        # in the sandbox namespace: nodes pull snapshots with it
  snapshots:
    repository: registry.example.com/gustwork/snapshots
    authSecret: registry-credentials           # in the release namespace: workers push with it
```

Both are `kubernetes.io/dockerconfigjson` Secrets with push access to the
repository and pull access to the environment images. `authSecret` also needs to
be allowed to delete there, or old snapshots stay in the registry. Without
`snapshots.repository` the warm pool still works; idle sandboxes then start
from the environment's image and clone when claimed.

Things to know:

- The environment's image must be in a registry the worker can read. When it
  lives in another registry than the snapshots, its layers are copied over
  once.
- Only added and changed files under the snapshot paths are kept
  (`GUSTWORK_K8S_SNAPSHOT_PATHS`, default `/workspace,~`). A setup script that
  writes elsewhere needs those paths added. Deleted files come back.
- Old snapshots are deleted from the registry: the tag, then the image by its
  digest. Each worker has its own tags, and the others delete those of a worker
  that stopped (after 10 minutes, when it crashed). If the registry refuses
  deletes, set up its own retention by age: a snapshot that is gone costs a run
  its warm start until the next build, nothing more.

## Running a worker outside the cluster

For development, or when workers stay on VMs: the worker uses a kubeconfig
(`GUSTWORK_K8S_KUBECONFIG`, `KUBECONFIG` or `~/.kube/config`, with
`GUSTWORK_K8S_CONTEXT`) and manages the NetworkPolicy itself.

```sh
GUSTWORK_SANDBOX_PROVIDER=kubernetes
GUSTWORK_K8S_PROXY_HOST=10.0.0.12     # an address Pods can reach this worker at
GUSTWORK_SANDBOX_IMAGE=registry.example.com/gustwork/sandbox:latest
```

The policy then allows sandboxes that one address on the proxy port. It needs
a user that may create the namespace (or an existing one) and write
NetworkPolicies in it. One such worker per sandbox namespace: a second would
replace the first one's address in the policy.

To try it locally, `packages/sandbox-k8s/scripts/kind-up.sh` starts a kind
cluster with a registry at `localhost:5001`; push the sandbox image there and
use the proxy address from [sandbox-providers.md](sandbox-providers.md).

## Worker settings

| Variable | Default | |
| --- | --- | --- |
| `GUSTWORK_K8S_NAMESPACE` | `gustwork-sandboxes` | Where sandbox Pods run |
| `GUSTWORK_K8S_PROXY_HOST` | `POD_IP` | The worker's address as Pods see it |
| `GUSTWORK_K8S_WORKER_SELECTOR`, `GUSTWORK_K8S_WORKER_NAMESPACE` | | Labels (`a=b,c=d`) of worker Pods, for a worker-managed policy in a cluster |
| `GUSTWORK_K8S_NETWORK_POLICY` | `manage` | `external`: the chart installed the policy; only check that it exists |
| `GUSTWORK_K8S_VERIFY_EGRESS` | on | `off` skips the start-up test of the policy |
| `GUSTWORK_K8S_RUNTIME_CLASS`, `GUSTWORK_K8S_ISOLATION` | | See "Stronger isolation" |
| `GUSTWORK_K8S_CPU_REQUEST`, `GUSTWORK_K8S_MEMORY_REQUEST` | `250m`, `512Mi` | Requests per sandbox |
| `GUSTWORK_K8S_IMAGE_PULL_SECRET` | | Pull secret in the sandbox namespace |
| `GUSTWORK_K8S_POD_SPEC` | | JSON merged into every sandbox Pod's spec |
| `GUSTWORK_K8S_START_TIMEOUT_SECONDS` | `300` | How long a Pod may take to start, image pull included |
| `GUSTWORK_K8S_SNAPSHOT_REPOSITORY` | | Turns snapshots on |
| `GUSTWORK_K8S_REGISTRY_AUTH_FILE` | | A Docker config JSON with registry credentials |
| `GUSTWORK_K8S_REGISTRY_USERNAME`, `GUSTWORK_K8S_REGISTRY_PASSWORD` | | Or a username and password for the snapshot registry (the host in `GUSTWORK_K8S_SNAPSHOT_REPOSITORY`). They are sent to no other registry; use the auth file for those |
| `GUSTWORK_K8S_REGISTRY_INSECURE` | | Registries reached over plain HTTP, comma-separated |
| `GUSTWORK_K8S_SNAPSHOT_PATHS` | `/workspace,~` | What a snapshot holds |
| `GUSTWORK_WORKER_DRAIN_SECONDS` | `0` (chart and compose: `600`) | How long a stopping worker lets its runs finish before handing them off |
| `GUSTWORK_SSH_PORT_OFFSET` | `0` | Added to the public SSH port in `GUSTWORK_SSH_HOST`; the chart sets it to the worker's index |

## Limits

- **A sandbox can open connections to its own node** on some network plugins
  (kindnet, and others that only police forwarded traffic): the kubelet and,
  on single-node clusters, the API server. Both ask for credentials, and
  sandboxes have none (no ServiceAccount token is mounted). A VM RuntimeClass,
  host-level policy (Calico, Cilium) or dedicated sandbox nodes close this.
- **A new Pod is briefly unpoliced on some plugins**, until the policy
  reaches its node. On Amazon EKS that is every new Pod, unless its network
  plugin runs in
  [strict mode](https://docs.aws.amazon.com/eks/latest/userguide/cni-network-policy-configure.html).
  Warm sandboxes sit idle in that window. One started for a run begins with
  the checkout, before the agent or any command of the repository.
- `GUSTWORK_SANDBOX_EGRESS=open` applies no policy at all. Experiments only.
- Resource limits are per worker setting, not yet per environment.

## Checking an install

`kubectl -n gustwork exec gustwork-worker-0 -c worker -- gustwork doctor` checks
what the install depends on ([install.md](install.md#gustwork-doctor)). Run in
a Pod, its fixes name this chart: the Secret, the values, the Ingress or
Gateway. Its disk check measures the worker Pod's filesystem, not the nodes
sandboxes run on.

From a machine or Pod with the worker's settings:

```sh
pnpm --filter @gustwork/worker check:egress   # the allowlist, git through the gateway, nothing else reachable
pnpm --filter @gustwork/worker check:attach   # take over, terminal, SSH, hand back (needs DATABASE_URL)
```

Both use the namespace `gustwork-check` (`GUSTWORK_K8S_CHECK_NAMESPACE`) and need
rights to write a NetworkPolicy there, so run them with an admin's kubeconfig
rather than the worker's ServiceAccount.
