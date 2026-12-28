#!/usr/bin/env bash
# A one-node kind cluster on Docker with no route to the internet, and a registry next to it, for
# scripts/offline-e2e-k8s.sh. Images go in through the registry: push to localhost:5001 from this
# machine, and the node pulls the same names from the registry over the cluster's own network.
#
#   scripts/offline-e2e/kind-airgap.sh [up|down]
#
# Then:
#   scripts/offline-e2e-k8s.sh --bundle <dir> --registry localhost:5001/gustwork --context kind-gustwork-airgap --push
#
# How the node is cut off: kind cannot start on a Docker network without a gateway (`--internal`),
# so the cluster starts on an ordinary one, and then the node loses its default route and drops
# every packet, its own and its Pods', to an address outside the private ranges. Nothing resolves
# outside names any more either: Docker's DNS server is off the node's network. Pods still reach
# each other, Services, and the registry. Needs Docker and kind (https://kind.sigs.k8s.io) 0.24 or
# newer, for NetworkPolicy.
set -euo pipefail

name=gustwork-airgap
network=gustwork-airgap
registry=gustwork-airgap-registry
node=$name-control-plane
node_image=${KIND_NODE_IMAGE:-kindest/node:v1.32.0}

down() {
  kind delete cluster --name "$name" >/dev/null 2>&1 || true
  docker rm -f "$registry" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
}

up() {
  docker network inspect "$network" >/dev/null 2>&1 || docker network create --subnet 172.30.0.0/16 "$network" >/dev/null
  if ! docker inspect "$registry" >/dev/null 2>&1; then
    docker run -d --name "$registry" -p 127.0.0.1:5001:5000 registry:2 >/dev/null
    docker network connect --alias registry.internal "$network" "$registry"
  fi
  config=$(mktemp)
  cat > "$config" <<'YAML'
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
containerdConfigPatches:
  - |-
    [plugins."io.containerd.grpc.v1.cri".registry]
      config_path = "/etc/containerd/certs.d"
YAML
  # Every step of `up` can be run again: an existing cluster is kept, and the node setup below
  # only adds what is missing. `down` first for a fresh cluster.
  if kind get clusters 2>/dev/null | grep -qx "$name"; then
    echo "kind cluster $name already exists; keeping it (run '$0 down' first for a fresh one)."
  else
    KIND_EXPERIMENTAL_DOCKER_NETWORK=$network kind create cluster --name "$name" --image "$node_image" --config "$config"
  fi
  rm -f "$config"

  ip=$(docker inspect -f "{{(index .NetworkSettings.Networks \"$network\").IPAddress}}" "$registry")
  docker exec -i "$node" sh -s "$ip" <<'SH'
set -e
# localhost:5001/... is pulled from the registry over the cluster's network, so one image name
# works for pushing from this machine and pulling on the node.
mkdir -p /etc/containerd/certs.d/localhost:5001
printf '[host."http://registry.internal:5000"]\n' > /etc/containerd/certs.d/localhost:5001/hosts.toml
grep -q ' registry.internal$' /etc/hosts || echo "$1 registry.internal" >> /etc/hosts
# No way out. Skipped where an earlier `up` already did it.
if ip route show default | grep -q .; then ip route del default; fi
for chain in OUTPUT FORWARD; do
  iptables -C "$chain" -j DROP 2>/dev/null && continue
  iptables -I "$chain" 1 -j DROP
  for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 127.0.0.0/8; do iptables -I "$chain" 1 -d "$net" -j ACCEPT; done
done
if curl -sS -m 5 -o /dev/null https://github.com 2>/dev/null; then echo "The node still reaches github.com" >&2; exit 1; fi
SH
  kubectl --context "kind-$name" wait --for=condition=Ready node --all --timeout=180s >/dev/null
  echo "kind-$name is up with no route to the internet; its registry is localhost:5001."
}

case "${1:-up}" in
  up) up ;;
  down) down ;;
  *) echo "Usage: $0 [up|down]" >&2; exit 1 ;;
esac
