#!/bin/sh
# Packs DevHub's extension (devhub/) into FILE (default:
# devhub-extension.tgz): its manifest, its built parts (devhub/dist/, from
# its own build, with pnpm: @devhub/api comes from statiolake/devhub at a
# commit, a git dependency with a path npm cannot take) and the core
# prebuilt for darwin and linux, amd64 and arm64 (bin/<os>-<arch>/review-relay, scripts/build-bins.sh), so
# a host needs no Go. DevHub pins the release's asset by its sha256.
set -eu
cd "$(dirname "$0")/.."
file=$(cd "$(dirname "${1:-devhub-extension.tgz}")" && pwd)/$(basename "${1:-devhub-extension.tgz}")
targets="darwin-amd64 darwin-arm64 linux-amd64 linux-arm64"
test -f devhub/manifest.json || { echo "devhub-extension: no devhub/manifest.json" >&2; exit 1; }
(cd devhub && pnpm install --frozen-lockfile && pnpm run build)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
cp devhub/manifest.json "$stage/"
cp -R devhub/dist "$stage/dist"
for target in $targets; do
  test -x "bin/$target/review-relay" || scripts/build-bins.sh
  mkdir -p "$stage/bin/$target"
  cp "bin/$target/review-relay" "$stage/bin/$target/"
done
# A reproducible archive: fixed order, owner and times.
tar --sort=name --owner=0 --group=0 --numeric-owner --mtime=@0 -C "$stage" -cf - . | gzip -n > "$file"
echo "$file"
