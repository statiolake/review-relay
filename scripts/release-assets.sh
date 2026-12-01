#!/bin/sh
# Builds one release's assets into DIR (default: release/), from one tag:
#   review-relay-<os>-<arch>.tar.gz   the core for every platform (bin/)
#   review-relay-<version>.vsix       the VS Code extension, bin/ inside
#   devhub-extension.tgz              DevHub's extension (devhub/), with the
#                                     core for darwin and linux; only once
#                                     devhub/manifest.json exists
#   SHA256SUMS                        over all of them
# Needs Go, Node (npm, and pnpm for devhub/) and jq.
set -eu
cd "$(dirname "$0")/.."
out=${1:-release}
rm -rf "$out" bin
mkdir -p "$out"
scripts/build-bins.sh
for dir in bin/*/; do
  target=$(basename "$dir")
  tar -czf "$out/review-relay-$target.tar.gz" -C "$dir" "$(ls "$dir")"
done

# vscode:prepublish builds the cores into vscode/bin (the same bytes).
(cd vscode && npm ci && npx vsce package --out "../$out/")

if [ -f devhub/manifest.json ]; then
  scripts/devhub-extension.sh "$out/devhub-extension.tgz"
fi
(cd "$out" && sha256sum -- * > SHA256SUMS)
