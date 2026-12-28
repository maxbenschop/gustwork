#!/usr/bin/env bash
# A kind cluster with a local image registry, for the Kubernetes sandbox
# conformance suite (docs/deploy-kubernetes.md). Needs docker, kind and kubectl.
#
#   packages/sandbox-k8s/scripts/kind-up.sh        # create
#   packages/sandbox-k8s/scripts/kind-up.sh down   # delete
#
# The registry is localhost:5001 from this machine and from the cluster's nodes.
set -euo pipefail

cluster="${GUSTWORK_KIND_CLUSTER:-gustwork}"
registry="${GUSTWORK_KIND_REGISTRY:-gustwork-kind-registry}"
port="${GUSTWORK_KIND_REGISTRY_PORT:-5001}"

if [ "${1:-up}" = "down" ]; then
  kind delete cluster --name "$cluster"
  docker rm -f "$registry" >/dev/null 2>&1 || true
  exit 0
fi

if [ "$(docker inspect -f '{{.State.Running}}' "$registry" 2>/dev/null || true)" != "true" ]; then
  docker rm -f "$registry" >/dev/null 2>&1 || true
  # REGISTRY_STORAGE_DELETE_ENABLED: removing old snapshots needs it.
  docker run -d --restart=always -p "127.0.0.1:${port}:5000" -e REGISTRY_STORAGE_DELETE_ENABLED=true --name "$registry" registry:2 >/dev/null
fi

if ! kind get clusters | grep -qx "$cluster"; then
  # kind's default CNI (kindnet) enforces NetworkPolicy since kind v0.24.
  cat <<CONFIG | kind create cluster --name "$cluster" --wait 120s --config=-
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
containerdConfigPatches:
  - |-
    [plugins."io.containerd.grpc.v1.cri".registry]
      config_path = "/etc/containerd/certs.d"
CONFIG
fi

for node in $(kind get nodes --name "$cluster"); do
  docker exec "$node" mkdir -p "/etc/containerd/certs.d/localhost:${port}"
  docker exec -i "$node" sh -c "cat > /etc/containerd/certs.d/localhost:${port}/hosts.toml" <<HOSTS
[host."http://${registry}:5000"]
HOSTS
done
docker network connect kind "$registry" >/dev/null 2>&1 || true

echo "cluster kind-${cluster} is up; registry at localhost:${port}"
