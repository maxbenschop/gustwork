#!/usr/bin/env bash
# The offline check of scripts/offline-e2e.sh, on Kubernetes: installs Gustwork from the offline
# bundle's Helm chart, with its images from your registry, and drives one full run (sandbox Pod,
# clone through the git gateway, agent, local checks, push, draft pull request, CI status, AI
# review) against the same stand-ins for GitHub Enterprise Server and a model server, which run
# in the cluster. It uses the driver and stand-ins of the compose check unchanged.
#
#   scripts/offline-e2e-k8s.sh --bundle <dir> --registry <host/path> [--context <kube context>]
#                              [--namespace gustwork-offline-e2e] [--push] [--keep]
#
#   --bundle     an unpacked offline bundle (scripts/offline-bundle.sh)
#   --registry   where the cluster's nodes pull the bundle's images from, as `gustwork images push
#                --registry` named them
#   --push       run `gustwork images push --registry <registry>` from this machine first
#   --context    the kubectl and helm context (default: the current one)
#   --namespace  the release's namespace; sandboxes go in <namespace>-sandboxes. Both are created
#                and removed again
#   --keep       leave everything installed afterwards
#
# It does not cut the cluster off from the internet: run it on a cluster that already has no
# route out (scripts/offline-e2e/kind-airgap.sh makes one on Docker), and its first checks fail
# if a Pod can reach the internet. Needs kubectl, helm and openssl. The cluster must enforce
# NetworkPolicy, as sandboxes need anyway.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
bundle=
registry=
context=
ns=gustwork-offline-e2e
push=0
keep=0
while [ $# -gt 0 ]; do
  case "$1" in
    --bundle) bundle=$2; shift 2 ;;
    --registry) registry=${2%/}; shift 2 ;;
    --context) context=$2; shift 2 ;;
    --namespace) ns=$2; shift 2 ;;
    --push) push=1; shift ;;
    --keep) keep=1; shift ;;
    -h | --help) sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done
[ -f "$bundle/images.txt" ] || { echo "--bundle must be an unpacked offline bundle (no images.txt in '$bundle')" >&2; exit 1; }
[ -n "$registry" ] || { echo "--registry is required" >&2; exit 1; }
bundle=$(cd "$bundle" && pwd)
version=$(cat "$bundle/VERSION")
chart="$bundle/gustwork-$version.tgz"
[ -f "$chart" ] || { echo "The bundle has no Helm chart ($chart)" >&2; exit 1; }
started=$(date +%s)

k() { kubectl ${context:+--context "$context"} -n "$ns" "$@"; }
h() { helm ${context:+--kube-context "$context"} -n "$ns" "$@"; }
release=gustwork
sandbox_ns=$ns-sandboxes
web="http://$release-web.$ns.svc.cluster.local"
stubs="http://stubs.$ns.svc.cluster.local:8080"
worker="http://$release-worker-0.$release-worker.$ns.svc.cluster.local:9464"
sandbox_image="$registry/gustwork-sandbox:$version"
worker_image="$registry/gustwork-worker:$version"

# Before the cleanup trap goes in: a namespace left by an earlier --keep run, or one still
# Terminating after an earlier run, is not this run's to remove.
for n in "$ns" "$sandbox_ns"; do
  phase=$(kubectl ${context:+--context "$context"} get namespace "$n" -o jsonpath='{.status.phase}' 2>/dev/null || true)
  case "$phase" in
    "") ;;
    Terminating)
      echo "Namespace $n is still being deleted by an earlier run. Wait for it with:" >&2
      echo "  kubectl ${context:+--context $context }wait --for=delete namespace/$n --timeout=300s" >&2
      exit 1 ;;
    *)
      echo "Namespace $n already exists, perhaps from an earlier --keep run. Remove it first with:" >&2
      echo "  helm ${context:+--kube-context $context }-n $ns uninstall $release; kubectl ${context:+--context $context }delete namespace $ns $sandbox_ns" >&2
      echo "or pass another --namespace." >&2
      exit 1 ;;
  esac
done

work=$(mktemp -d)

cleanup() {
  status=$?
  trap - EXIT
  if [ "$keep" = 1 ]; then
    echo
    echo "Still installed (--keep). Remove it with:"
    echo "  helm ${context:+--kube-context $context }-n $ns uninstall $release; kubectl ${context:+--context $context }delete namespace $ns $sandbox_ns"
  else
    echo "==> Removing the install"
    h uninstall "$release" --wait >/dev/null 2>&1 || true
    kubectl ${context:+--context "$context"} delete namespace "$ns" "$sandbox_ns" --wait=false >/dev/null 2>&1 || true
  fi
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT

echo "==> Verifying the bundle"
if command -v sha256sum >/dev/null 2>&1; then (cd "$bundle" && sha256sum -c --quiet SHA256SUMS); else (cd "$bundle" && shasum -a 256 -c --quiet SHA256SUMS); fi
if [ "$push" = 1 ]; then "$bundle/gustwork" images push --registry "$registry"; fi

echo "==> Writing the install's settings"
app_id=4242
openssl genrsa -out "$work/app.pem" 2048 2>/dev/null
openssl rsa -in "$work/app.pem" -pubout -out "$work/app.pub" 2>/dev/null
token="gustwork_$(openssl rand -hex 24)"
model_key="sk-stub-$(openssl rand -hex 16)"
kubectl ${context:+--context "$context"} create namespace "$ns" >/dev/null
# The chart's Secret (docs/deploy-kubernetes.md, "The Secret"). The same settings as the compose
# check's .env: a small sandbox, removed when its run ends, no warm pool and no nightly jobs.
k create secret generic gustwork-offline-e2e \
  --from-literal=GUSTWORK_SECRET_KEY="$(openssl rand -base64 32)" \
  --from-literal=GUSTWORK_ORG_NAME=Offline \
  --from-literal=GUSTWORK_OWNER_EMAIL=owner@example.test \
  --from-literal=GITHUB_URL="$stubs" \
  --from-literal=GITHUB_API_URL="$stubs/api/v3" \
  --from-literal=GITHUB_APP_ID="$app_id" \
  --from-file=GITHUB_APP_PRIVATE_KEY="$work/app.pem" \
  --from-literal=GUSTWORK_SANDBOX_LINGER_MINUTES=0 \
  --from-literal=GUSTWORK_SANDBOX_POOL=off \
  --from-literal=GUSTWORK_READINESS_CRON=off \
  --from-literal=GUSTWORK_TEST_MAP_CRON=off >/dev/null
# The driver's own: its CLI token and the model server's key (Gustwork gets that through the admin API).
k create secret generic offline-e2e-driver --from-literal=GUSTWORK_E2E_TOKEN="$token" --from-literal=STUB_MODEL_KEY="$model_key" >/dev/null
k create configmap offline-e2e-files \
  --from-file=stubs.mjs="$root/scripts/offline-e2e/stubs.mjs" \
  --from-file=app.pub="$work/app.pub" \
  --from-file=offline-e2e.ts="$root/apps/worker/scripts/offline-e2e.ts" >/dev/null

status=0
step() { # runs one step; after a failure the later ones are skipped
  [ "$status" = 0 ] || return 0
  "$@" || status=$?
}

start_stubs() {
  # A GitHub Enterprise Server and a model server (scripts/offline-e2e/stubs.mjs), in the sandbox
  # image because it has git and node.
  k apply -f - >/dev/null <<YAML
apiVersion: apps/v1
kind: Deployment
metadata: { name: stubs }
spec:
  selector: { matchLabels: { app: offline-e2e-stubs } }
  template:
    metadata: { labels: { app: offline-e2e-stubs } }
    spec:
      containers:
        - name: stubs
          image: $sandbox_image
          imagePullPolicy: IfNotPresent
          command: ["node", "/stub/stubs.mjs"]
          env:
            - { name: STUB_APP_ID, value: "$app_id" }
            - { name: STUB_ORIGIN, value: "$stubs" }
            - { name: STUB_APP_PUBLIC_KEY_FILE, value: /stub/app.pub }
            - { name: STUB_MODEL_KEY, valueFrom: { secretKeyRef: { name: offline-e2e-driver, key: STUB_MODEL_KEY } } }
          ports: [{ containerPort: 8080 }]
          readinessProbe: { httpGet: { path: /_health, port: 8080 }, periodSeconds: 2 }
          volumeMounts: [{ name: files, mountPath: /stub }]
      volumes: [{ name: files, configMap: { name: offline-e2e-files } }]
---
apiVersion: v1
kind: Service
metadata: { name: stubs }
spec:
  selector: { app: offline-e2e-stubs }
  ports: [{ port: 8080, targetPort: 8080 }]
YAML
  k rollout status deployment/stubs --timeout=600s
}

install() {
  # Workers start at 0: the driver configures the install and queues the run before one starts,
  # as in the compose check.
  h install "$release" "$chart" --wait --timeout 10m \
    --set existingSecret=gustwork-offline-e2e \
    --set host="$release-web.$ns.svc.cluster.local" --set scheme=http --set web.service.port=80 \
    --set web.image.repository="$registry/gustwork-web" \
    --set worker.image.repository="$registry/gustwork-worker" \
    --set web.replicas=1 --set worker.replicas=0 \
    --set postgresql.enabled=true --set postgresql.image.repository="$registry/postgres" \
    --set sandbox.image="$sandbox_image" --set sandbox.namespace="$sandbox_ns" \
    --set sandbox.cpus=2 --set sandbox.memory=2g --set sandbox.cpuRequest=100m --set sandbox.memoryRequest=256Mi >/dev/null
}

driver() { # one phase of apps/worker/scripts/offline-e2e.ts, as a Pod in the worker image
  local pod="offline-e2e-$1"
  k apply -f - >/dev/null <<YAML
apiVersion: v1
kind: Pod
metadata:
  name: $pod
  # The release's labels: the chart's evaluation Postgres admits only the release's own Pods.
  labels: { app.kubernetes.io/name: gustwork, app.kubernetes.io/instance: $release }
spec:
  restartPolicy: Never
  containers:
    - name: driver
      image: $worker_image
      imagePullPolicy: IfNotPresent
      workingDir: /app/apps/worker
      # Where it lives in the image, so it loads as the worker's own ES module.
      command: ["node", "--import", "tsx", "scripts/offline-e2e.ts", "$1"]
      envFrom: [{ secretRef: { name: gustwork-offline-e2e } }, { secretRef: { name: offline-e2e-driver } }]
      env:
        - { name: DATABASE_URL, valueFrom: { secretKeyRef: { name: $release-postgresql, key: DATABASE_URL } } }
        - { name: GUSTWORK_SANDBOX_IMAGE, value: "$sandbox_image" }
        - { name: GUSTWORK_E2E_WEB, value: "$web" }
        - { name: GUSTWORK_E2E_WORKER, value: "$worker" }
        - { name: GUSTWORK_E2E_STUBS_URL, value: "$stubs" }
      volumeMounts: [{ name: files, mountPath: /app/apps/worker/scripts/offline-e2e.ts, subPath: offline-e2e.ts, readOnly: true }]
  volumes: [{ name: files, configMap: { name: offline-e2e-files } }]
YAML
  local phase
  for _ in $(seq 1 900); do
    phase=$(k get pod "$pod" -o jsonpath='{.status.phase}')
    case "$phase" in Succeeded | Failed) break ;; esac
    sleep 1
  done
  k logs "$pod"
  [ "$phase" = Succeeded ]
}

start_worker() {
  k scale statefulset "$release-worker" --replicas=1 >/dev/null
  k rollout status statefulset "$release-worker" --timeout=600s
}

echo "==> Starting the stand-ins for GitHub Enterprise Server and the model server"
step start_stubs
echo "==> Installing the bundle's chart ($chart)"
step install
echo "==> Setting it up and handing off a plan"
step driver prepare
echo "==> Starting the worker"
step start_worker
echo "==> Following the run"
step driver verify

echo "==> gustwork doctor, in the worker"
if [ "$status" = 0 ]; then
  doctor=$(k exec "$release-worker-0" -c worker -- gustwork doctor 2>&1) || true
  echo "$doctor"
  # As in the compose check, a nearly full disk is about the machine, not the network.
  if echo "$doctor" | grep '^FAIL' | grep -qv '^FAIL  Disk space'; then
    echo "FAIL gustwork doctor reported a failed check"
    status=1
  elif echo "$doctor" | grep -q '^ok    Database'; then
    echo "ok   gustwork doctor found nothing broken without the internet"
  else
    echo "FAIL gustwork doctor did not run"
    status=1
  fi
fi

logs=$(for c in web worker; do k logs -l "app.kubernetes.io/component=$c" --all-containers --tail=-1 2>&1; done || true)
outbound='ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|getaddrinfo|fetch failed'
if echo "$logs" | grep -E "$outbound"; then
  echo "FAIL the web app, the worker or the migrations logged a failed outbound request (the lines above)"
  status=1
else
  echo "ok   the web app, the worker and the migrations logged no failed outbound request"
fi
if [ "$status" != 0 ]; then
  echo "==> State"
  k get pods -o wide 2>&1 || true
  kubectl ${context:+--context "$context"} -n "$sandbox_ns" get pods 2>&1 || true
  k get events --sort-by=.lastTimestamp 2>&1 | tail -30 || true
  echo "==> Logs"
  for c in web worker; do k logs -l "app.kubernetes.io/component=$c" --all-containers --tail=80 2>&1 || true; done
  k logs deployment/stubs --tail=80 2>&1 || true
fi
echo "==> $([ "$status" = 0 ] && echo Passed || echo Failed) in $(($(date +%s) - started)) seconds"
exit "$status"
