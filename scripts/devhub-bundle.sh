#!/bin/sh
# Bundles DevHub's extension's parts (devhub/dist/) with esbuild alone, the
# version devhub/package.json names. `@devhub/api` and its `std` modules stay
# external (the host provides them at run time), so the bundle needs neither
# that package nor a token: the build runs in a scratch copy with only esbuild
# installed. `tsc` and the tests, which need the real @devhub/api, run
# locally in devhub/ (pnpm install; devhub/README.md).
set -eu
cd "$(dirname "$0")/../devhub"
esbuild=$(sed -n 's/.*"esbuild": *"\([^"]*\)".*/\1/p' package.json)
test -n "$esbuild" || { echo "devhub-bundle: no esbuild in devhub/package.json" >&2; exit 1; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -R build.mjs src "$work/"
(cd "$work" && npm install --no-save --no-package-lock --silent "esbuild@$esbuild" && node build.mjs)
rm -rf dist
cp -R "$work/dist" dist
