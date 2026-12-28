#!/usr/bin/env bash
# Proves that Gustwork makes no runtime calls to the internet when no external integration is
# configured (docs/air-gapped.md). It installs Gustwork from its offline bundle on a Docker
# network with no route out and drives one full run end to end (sandbox, clone through the git
# gateway, agent, local checks, push, draft pull request, CI status, AI review) against a local
# GitHub Enterprise Server stand-in and a local model server. CI runs this on every change.
#
#   scripts/offline-e2e.sh [--bundle dist/gustwork-offline-<version>-<os>-<arch>] [--keep] [--env KEY=VALUE]...
#
#   --bundle  an unpacked offline bundle. Without it, one is built first with
#             scripts/offline-bundle.sh --no-archive (that needs the internet; the test does not)
#   --keep    leave the install running afterwards, for a look around
#   --env     one more line for the install's .env. For checking the test itself: with
#             --env GITHUB_API_URL=https://api.github.com it must fail
#
# Needs Docker with Compose 2.24 or newer, and openssl. Publishes no ports, uses a Compose
# project and sandbox network of its own for each run (gustwork-offline-e2e-<pid>*), so two runs
# on one Docker host leave each other alone, and removes everything it started.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
bundle=
keep=0
extra_env=()
while [ $# -gt 0 ]; do
  case "$1" in
    --bundle) bundle=$2; shift 2 ;;
    --keep) keep=1; shift ;;
    --env) extra_env+=("$2"); shift 2 ;;
    -h | --help) sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done

sha256check() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum -c --quiet "$@"; else shasum -a 256 -c --quiet "$@"; fi
}

if [ -z "$bundle" ]; then
  # The last line it prints names the directory it wrote.
  built=$(mktemp)
  "$root/scripts/offline-bundle.sh" --no-archive --out "$root/dist" | tee "$built"
  bundle=$(sed -n 's/^Bundle: //p' "$built")
  rm -f "$built"
fi
[ -f "$bundle/images.txt" ] || { echo "$bundle is not an unpacked offline bundle (no images.txt in it)" >&2; exit 1; }
bundle=$(cd "$bundle" && pwd)
started=$(date +%s)

# Named for this run: a second run on the same Docker host (a shared CI runner, a developer's
# machine) must not take down this one's stack or share its sandbox network.
project=gustwork-offline-e2e-$$
sandbox_network=$project-sandbox
work=$(mktemp -d)
loaded=()
compose=()

cleanup() {
  status=$?
  trap - EXIT
  if [ "$keep" = 1 ] && [ ${#compose[@]} -gt 0 ]; then
    echo
    echo "The install is still running (--keep). Its files are in $work. Remove it with:"
    echo "  docker compose -p $project --profile driver down -v --remove-orphans; docker network rm $sandbox_network; rm -rf $work"
    exit "$status"
  fi
  echo "==> Removing the install"
  if [ ${#compose[@]} -gt 0 ]; then "${compose[@]}" --profile driver down -v --remove-orphans >/dev/null 2>&1 || true; fi
  # Sandboxes are plain containers the worker started on its own network, outside the Compose project.
  left=$(docker ps -aq --filter "network=$sandbox_network" 2>/dev/null || true)
  [ -z "$left" ] || docker rm -f $left >/dev/null 2>&1 || true
  docker network rm "$sandbox_network" >/dev/null 2>&1 || true
  # Only the images this run brought onto the machine: tags that were here before stay.
  for image in ${loaded[@]+"${loaded[@]}"}; do docker image rm "$image" >/dev/null 2>&1 || true; done
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT

echo "==> Verifying and loading the bundle"
(cd "$bundle" && sha256check SHA256SUMS)
while IFS= read -r image; do
  [ -z "$image" ] || docker image inspect "$image" >/dev/null 2>&1 || loaded+=("$image")
done < "$bundle/images.txt"
"$bundle/gustwork" images load
version=$(cat "$bundle/VERSION")
# The registry the bundle's images are named for ("ghcr.io/maxbenschop/gustwork-worker:1.4.2").
worker_image=$(grep '/gustwork-worker:' "$bundle/images.txt")
registry=${worker_image%/gustwork-worker:*}
postgres_image=$(grep -E '(^|/)postgres:' "$bundle/images.txt")

echo "==> Writing the install's settings"
# What an air-gapped install has in its network: a GitHub Enterprise Server with Gustwork's own
# GitHub App on it (a throwaway key made here), and a model server with an API key.
app_id=4242
openssl genrsa -out "$work/app.pem" 2048 2>/dev/null
openssl rsa -in "$work/app.pem" -pubout -out "$work/app.pub" 2>/dev/null
chmod 644 "$work/app.pub"
cp "$bundle/docker-compose.yml" "$work/docker-compose.yml"
cat > "$work/.env" <<ENV
GUSTWORK_VERSION=$version
GUSTWORK_REGISTRY=$registry
GUSTWORK_POSTGRES_IMAGE=$postgres_image
GUSTWORK_SECRET_KEY=$(openssl rand -base64 32)
POSTGRES_PASSWORD=$(openssl rand -hex 24)
GUSTWORK_URL=http://web:3000
GUSTWORK_ORG_NAME=Offline
GUSTWORK_OWNER_EMAIL=owner@example.test
GITHUB_URL=http://stubs:8080
GITHUB_API_URL=http://stubs:8080/api/v3
GITHUB_APP_ID=$app_id
GITHUB_APP_PRIVATE_KEY=$(awk 'BEGIN { ORS = "\\n" } { print }' "$work/app.pem")
GUSTWORK_SANDBOX_NETWORK=$sandbox_network
GUSTWORK_SANDBOX_MEMORY=2g
GUSTWORK_SANDBOX_LINGER_MINUTES=0
GUSTWORK_SANDBOX_POOL=off
GUSTWORK_READINESS_CRON=off
GUSTWORK_TEST_MAP_CRON=off
ENV
# Why these: sandboxes go on a network of this test's own, with memory that fits a CI runner, and are
# removed when their run ends instead of kept for attaching; no warm pool, whose snapshot images
# would outlive the test; and no nightly job that would start a run of its own at 03:00 or 06:00.
# Not GUSTWORK_SANDBOX_CPUS: its default has to fit a runner with 2 CPUs by itself (gustwork#369).
for line in ${extra_env[@]+"${extra_env[@]}"}; do
  grep -v "^${line%%=*}=" "$work/.env" > "$work/.env.new" || true
  mv "$work/.env.new" "$work/.env"
  echo "$line" >> "$work/.env"
  echo "    $line"
done
chmod 600 "$work/.env" "$work/app.pem"

# For the override file only: the test's own files, the model server's API key (Gustwork gets it
# through the admin API, never from its environment) and the driver's CLI token.
export GUSTWORK_E2E_SOURCE="$root"
export GUSTWORK_E2E_APP_PUBLIC_KEY="$work/app.pub"
export GUSTWORK_E2E_TOKEN="gustwork_$(openssl rand -hex 24)"
export STUB_MODEL_KEY="sk-stub-$(openssl rand -hex 16)"
# Settings of a developer's own install must not leak into this one through the shell.
unset GUSTWORK_VERSION GUSTWORK_REGISTRY GUSTWORK_POSTGRES_IMAGE GUSTWORK_SANDBOX_IMAGE POSTGRES_PORT POSTGRES_PASSWORD GUSTWORK_BIND GITHUB_APP_ID
compose=(docker compose --progress quiet -p "$project" --project-directory "$work" -f "$work/docker-compose.yml" -f "$root/scripts/offline-e2e/compose.override.yml")

status=0
step() { # runs one step; after a failure the later ones are skipped
  [ "$status" = 0 ] || return 0
  "$@" || status=$?
}

echo "==> Starting Gustwork on a network with no route out"
# --pull never: every image must come from the bundle.
step "${compose[@]}" up -d --pull never --wait --wait-timeout 300 postgres stubs web

echo "==> Setting it up and handing off a plan"
step "${compose[@]}" run --rm -T --pull never driver prepare

echo "==> Starting the worker"
step "${compose[@]}" up -d --pull never --wait --wait-timeout 300 worker

echo "==> Following the run"
step "${compose[@]}" run --rm -T --pull never driver verify

echo "==> gustwork doctor, in the worker"
if [ "$status" = 0 ]; then
  doctor=$("${compose[@]}" exec -T worker gustwork doctor 2>&1) || status=$?
  echo "$doctor"
  # Warnings are fine (this install has no HTTPS). A failed check is not, except the one that is
  # about this machine and not about the network: a nearly full disk. doctor exits 1 for it too.
  if echo "$doctor" | grep '^FAIL' | grep -qv '^FAIL  Disk space'; then
    echo "FAIL gustwork doctor reported a failed check"
    status=1
  elif echo "$doctor" | grep -q '^ok    Database'; then
    echo "ok   gustwork doctor found nothing broken without the internet"
    status=0
  else
    echo "FAIL gustwork doctor did not run"
    status=1
  fi
fi

logs=$("${compose[@]}" logs --no-color --no-log-prefix migrate web worker 2>&1 || true)
# Anything Gustwork itself tried to reach outside the network shows up as a failed name lookup or
# connection: Node's error codes, and what fetch says when it wraps them.
outbound='ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|getaddrinfo|fetch failed'
if echo "$logs" | grep -E "$outbound"; then
  echo "FAIL the web app, the worker or the migration logged a failed outbound request (the lines above)"
  status=1
else
  echo "ok   the web app, the worker and the migration logged no failed outbound request"
fi
if [ "$status" != 0 ]; then
  echo "==> Logs"
  "${compose[@]}" logs --no-color --tail 80 migrate stubs web worker 2>&1 || true
fi
echo "==> $([ "$status" = 0 ] && echo Passed || echo Failed) in $(($(date +%s) - started)) seconds"
exit "$status"
