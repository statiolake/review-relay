#!/bin/sh
# Builds the core, review-relay without cgo (no window: --no-window, attach,
# serve and the agent CLI), into bin/<os>-<arch>/ for every platform a
# front-end ships: the VSIX and the Neovim plugin (darwin, linux, windows;
# amd64, arm64), DevHub's extension (darwin and linux of those).
#
#   scripts/build-bins.sh                 every target, into bin/
#   scripts/build-bins.sh host            this machine's target only
#   scripts/build-bins.sh --out DIR [...] into DIR (relative to the repository)
#   scripts/build-bins.sh --check         build twice, apart, and fail unless
#                                         the two are byte for byte the same
#
# The build is reproducible: pure Go without cgo, -trimpath, no VCS stamp,
# stripped, and one Go release (GOTOOLCHAIN, below; Go fetches it if the
# installed one differs), so the same source gives the same bytes anywhere.
# bin/ is not committed: the release workflow builds it from the tag.
set -eu
cd "$(dirname "$0")/.."
name=review-relay
targets="darwin-arm64 darwin-amd64 linux-amd64 linux-arm64 windows-amd64 windows-arm64"
export GOTOOLCHAIN="${GOTOOLCHAIN_BINS:-go1.27.1}"
export CGO_ENABLED=0 GOFLAGS=

out=bin check= only=
while [ $# -gt 0 ]; do
  case $1 in
    --out) out=$2; shift 2 ;;
    --check) check=1; shift ;;
    host)
      host="$(go env GOHOSTOS)-$(go env GOHOSTARCH)"
      case " $targets " in
        *" $host "*) only=$host ;;
        *) echo "build-bins: $host is not a supported target ($targets)" >&2; exit 1 ;;
      esac
      shift ;;
    *) echo "usage: $0 [host] [--out DIR] [--check]" >&2; exit 2 ;;
  esac
done
if [ -n "$only" ]; then targets=$only; fi

if [ -n "$check" ]; then
  scratch=$(mktemp -d)
  trap 'chmod -R u+w "$scratch" 2>/dev/null; rm -rf "$scratch"' EXIT
  # The second build has a cache and a module cache of its own, so nothing
  # of the first is reused.
  "$0" --out "$scratch/one" ${only:+host}
  GOCACHE="$scratch/cache" GOMODCACHE="$scratch/mod" "$0" --out "$scratch/two" ${only:+host}
  if diff -r "$scratch/one" "$scratch/two" > /dev/null; then
    (cd "$scratch/one" && find . -type f | sort | xargs sha256sum)
    echo "the build is reproducible ($(go version | cut -d' ' -f3))"
    exit 0
  fi
  echo "the build is not reproducible: two builds of the same source differ" >&2
  exit 1
fi

for target in $targets; do
  goos=${target%-*} goarch=${target#*-}
  exe=$name
  if [ "$goos" = windows ]; then exe=$name.exe; fi
  rm -rf "$out/$target"
  mkdir -p "$out/$target"
  GOOS=$goos GOARCH=$goarch go build -trimpath -buildvcs=false -ldflags='-s -w -buildid=' \
    -o "$out/$target/$exe" .
  chmod 755 "$out/$target/$exe"
done
