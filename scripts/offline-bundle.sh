#!/usr/bin/env bash
# Builds the offline bundle of one release, for installs without internet access
# (docs/air-gapped.md): every image as one archive, the Helm chart, the compose files,
# the `gustwork` command and checksums.
#
#   scripts/offline-bundle.sh [--version X.Y.Z] [--images build|pull|local] [--platform linux/amd64]
#                             [--out dist] [--no-archive]
#
#   --images build   build the images from this checkout (the default)
#   --images pull    take the published images of that version from ghcr.io, as a release does
#   --images local   take the images this machine already has under their release names
#                    (ghcr.io/maxbenschop/gustwork-web:X.Y.Z and so on), as CI does after building them
#   --platform       which architecture to bundle (default: this machine's)
#   --no-archive     leave the directory, skip the .tar.gz
#
# Needs Docker, and Helm for the chart (without Helm the chart is left out, with a warning).
# Writes <out>/gustwork-offline-<version>-<os>-<arch>/ and the same name with .tar.gz and
# .tar.gz.sha256. The release workflow signs SHA256SUMS afterwards.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
version=$(sed -n 's/^  "version": "\(.*\)",$/\1/p' "$root/package.json" | head -n 1)
images=build
platform=
out="$root/dist"
archive=1
# Always the release names: the bundle's compose file and chart default to them.
registry=ghcr.io/maxbenschop
postgres=postgres:17
caddy=caddy:2

while [ $# -gt 0 ]; do
  case "$1" in
    --version) version=${2#v}; shift 2 ;;
    --images) images=$2; shift 2 ;;
    --platform) platform=$2; shift 2 ;;
    --out) out=$2; shift 2 ;;
    --no-archive) archive=0; shift ;;
    -h | --help) sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done
case "$images" in build | pull | local) ;; *) echo "--images takes build, pull or local" >&2; exit 1 ;; esac
[ -n "$version" ] || { echo "Could not read the version from package.json; pass --version." >&2; exit 1; }

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@"; else shasum -a 256 "$@"; fi
}

[ -n "$platform" ] || platform=$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')
name="gustwork-offline-$version-${platform//\//-}"
mkdir -p "$out"
out=$(cd "$out" && pwd)
dir="$out/$name"
rm -rf "$dir"
mkdir -p "$dir"

# The names the release's compose file and chart expect, so `docker load` alone is enough on one server.
web="$registry/gustwork-web:$version"
worker="$registry/gustwork-worker:$version"
sandbox="$registry/gustwork-sandbox:$version"

if [ "$images" = build ]; then
  echo "==> Building the images of $version for $platform"
  commit=$(git -C "$root" rev-parse HEAD 2>/dev/null || true)
  docker build --platform "$platform" -t "$web" -f "$root/apps/web/Dockerfile" --build-arg "GUSTWORK_VERSION=$version" --build-arg "GUSTWORK_COMMIT=$commit" "$root"
  docker build --platform "$platform" -t "$worker" -f "$root/apps/worker/Dockerfile" "$root"
  docker build --platform "$platform" -t "$sandbox" "$root/docker/sandbox"
elif [ "$images" = pull ]; then
  echo "==> Pulling the published images of $version for $platform"
  for image in "$web" "$worker" "$sandbox"; do docker pull --platform "$platform" "$image"; done
else
  echo "==> Using the images of $version already on this machine"
  for image in "$web" "$worker" "$sandbox"; do
    docker image inspect "$image" >/dev/null 2>&1 || { echo "$image is not on this machine; build it first, or use --images build" >&2; exit 1; }
  done
fi
docker pull --platform "$platform" "$postgres"
docker pull --platform "$platform" "$caddy"

echo "==> Saving the images"
list=("$web" "$worker" "$sandbox" "$postgres" "$caddy")
# The platform has to be named: without it Docker saves this machine's own, which is not there when the bundle is
# for the other one. Docker before 28.0 has no such option, and keeps only the platform that was pulled.
if docker save --help | grep -q -- --platform; then
  docker save --platform "$platform" -o "$dir/images.tar" "${list[@]}"
else
  docker save -o "$dir/images.tar" "${list[@]}"
fi
printf '%s\n' "${list[@]}" > "$dir/images.txt"
echo "$version" > "$dir/VERSION"

# The same pinning the release does: the file names its own version.
sed "s/\${GUSTWORK_VERSION:-latest}/\${GUSTWORK_VERSION:-${version}}/g" "$root/docker-compose.yml" > "$dir/docker-compose.yml"
grep -q "gustwork-web:\${GUSTWORK_VERSION:-${version}}" "$dir/docker-compose.yml"
cp "$root/deploy/compose.server.yml" "$dir/compose.server.yml"
cp "$root/deploy/install.sh" "$dir/gustwork"
chmod +x "$dir/gustwork"
# As the release does: without the checkout's development database password.
sed 's/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=/' "$root/.env.example" > "$dir/env.example"
grep -qx 'POSTGRES_PASSWORD=' "$dir/env.example"
cp "$root/docs/air-gapped.md" "$dir/README.md"
cp "$root/LICENSE" "$dir/LICENSE"

if command -v helm >/dev/null 2>&1; then
  helm package "$root/docker/helm/gustwork" --version "$version" --app-version "$version" --destination "$dir" >/dev/null
else
  echo "Warning: helm is not installed, so the bundle has no Helm chart." >&2
fi

(cd "$dir" && find . -type f ! -name SHA256SUMS | sed 's|^\./||' | LC_ALL=C sort | while IFS= read -r f; do sha256 "$f"; done > SHA256SUMS)

if [ "$archive" = 1 ]; then
  echo "==> Writing $name.tar.gz"
  tar -C "$out" -czf "$out/$name.tar.gz" "$name"
  (cd "$out" && sha256 "$name.tar.gz" > "$name.tar.gz.sha256")
fi
echo "Bundle: $dir"
