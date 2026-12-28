#!/bin/sh
# Measures what a Gustwork clone downloads from a monorepo (gustwork#206): a full shallow clone,
# a blobless one, and a blobless one of a single service's directories. Builds a fixture
# repository of SERVICES services with FILES files of KB kilobytes each and COMMITS commits that
# each rewrite a tenth of one service, then clones it three times the way `cloneScript` does.
#
#   scripts/measure-monorepo-clone.sh            # 12 services x 40 files x 256 KB, 30 commits
#   SERVICES=40 FILES=100 scripts/measure-monorepo-clone.sh
set -eu
SERVICES=${SERVICES:-12} FILES=${FILES:-40} KB=${KB:-256} COMMITS=${COMMITS:-30}
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
up="$dir/upstream"
git init -q -b main "$up"
git -C "$up" config uploadpack.allowFilter true
git -C "$up" config user.name fixture
git -C "$up" config user.email fixture@example.com
s=1
while [ "$s" -le "$SERVICES" ]; do
  mkdir -p "$up/services/svc-$s"
  f=1
  while [ "$f" -le "$FILES" ]; do
    head -c $((KB * 1024)) /dev/urandom > "$up/services/svc-$s/file-$f.bin"
    f=$((f + 1))
  done
  s=$((s + 1))
done
echo "# fixture" > "$up/README.md"
git -C "$up" add -A && git -C "$up" commit -q -m "fixture"
c=1
while [ "$c" -le "$COMMITS" ]; do
  s=$(((c % SERVICES) + 1))
  f=1
  while [ "$f" -le $((FILES / 10 + 1)) ]; do
    head -c $((KB * 1024)) /dev/urandom > "$up/services/svc-$s/file-$f.bin"
    f=$((f + 1))
  done
  git -C "$up" add -A && git -C "$up" commit -q -m "change $c"
  c=$((c + 1))
done

measure() {
  label=$1
  shift
  start=$(date +%s)
  "$@" 2>/dev/null
  end=$(date +%s)
  pack=$(git -C "$dir/$label" count-objects -v | sed -n 's/^size-pack: //p')
  disk=$(du -sk "$dir/$label" | cut -f1)
  printf '%-34s %8s MB downloaded %8s MB on disk %4ss\n' "$label" $((pack / 1024)) $((disk / 1024)) $((end - start))
}
url="file://$up"
echo "$SERVICES services x $FILES files x $KB KB, $COMMITS commits after the first"
measure full git clone -q --depth 50 --branch main "$url" "$dir/full"
measure blobless git clone -q --depth 50 --filter=blob:none --branch main "$url" "$dir/blobless"
measure blobless-one-service sh -c "git clone -q --depth 50 --filter=blob:none --sparse --branch main '$url' '$dir/blobless-one-service' && git -C '$dir/blobless-one-service' sparse-checkout set --cone services/svc-1 .gustwork"
