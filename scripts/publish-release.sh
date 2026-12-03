#!/usr/bin/env bash
# Publishes release/* as the GitHub release of tag $1, once: the release is
# created as a draft, every asset is uploaded to it, and only then is it
# published. The repository has immutable releases on, so once published its
# tag cannot move and its assets cannot change (GitHub attests them; DevHub
# refuses a release that is not immutable, or an asset its attestation does
# not name). A published release for the tag is never touched: that version
# is out, and a fix is a new tag. A draft left by a failed run is deleted and
# made again. The notes are the tag's message. Needs GH_TOKEN and
# GITHUB_REPOSITORY, as in Actions.
set -euo pipefail

tag=${1:?usage: publish-release.sh <tag>}
repo=${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is not set}
shopt -s nullglob
assets=(release/*)
if [ ${#assets[@]} -eq 0 ]; then
	echo "::error::release/ holds no assets for $tag" >&2
	exit 1
fi

git fetch --force origin "refs/tags/$tag:refs/tags/$tag"
git for-each-ref --format='%(contents)' "refs/tags/$tag" > notes.md
if [ -z "$(tr -d '[:space:]' < notes.md)" ]; then echo "Release $tag" > notes.md; fi

err=$(mktemp)
if draft=$(gh release view "$tag" -R "$repo" --json isDraft --jq .isDraft 2> "$err"); then
	if [ "$draft" != true ]; then
		echo "::error::$repo already has a published release $tag. Published releases are immutable: it is left as it is. Release a new version with a new tag." >&2
		exit 1
	fi
	echo "A draft release $tag is left from an earlier run; deleting it to make it again."
	gh release delete "$tag" -R "$repo" --yes
elif ! grep -q "release not found" "$err"; then
	cat "$err" >&2
	echo "::error::could not tell whether $repo has a release $tag" >&2
	exit 1
fi

gh release create "$tag" -R "$repo" --verify-tag --draft --title "$tag" --notes-file notes.md "${assets[@]}"
gh release edit "$tag" -R "$repo" --draft=false

immutable=$(gh api "repos/$repo/releases/tags/$tag" --jq .immutable)
if [ "$immutable" != true ]; then
	echo "::error::$repo $tag is published but not immutable: turn on release immutability in the repository's settings (Settings > General > Releases). DevHub refuses to install this release; publish a new version once it is on." >&2
	exit 1
fi
echo "Published $repo $tag as an immutable release with ${#assets[@]} assets."
