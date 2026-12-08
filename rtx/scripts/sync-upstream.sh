#!/usr/bin/env bash
# Open a pull request that merges one upstream pi release into `realtimex`.
#
# Usage: rtx/scripts/sync-upstream.sh v1.8.0
#
# Run it from a clean worktree of this repository, with `gh` signed in to an account that can push
# here. It never rebases and never force pushes. See rtx/README.md, "Taking an upstream release".
set -euo pipefail

REPO="therealtimex/rtx"
UPSTREAM_URL="https://github.com/earendil-works/pi.git"
TAG="${1:-}"

if [[ ! "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
	echo "Usage: $0 v<major>.<minor>.<patch>   (an upstream pi release tag)" >&2
	exit 2
fi
if [[ -n "$(git status --porcelain)" ]]; then
	echo "The worktree has uncommitted changes. Commit or stash them first." >&2
	exit 1
fi

BRANCH="sync/pi-$TAG"

git fetch "$UPSTREAM_URL" "refs/tags/$TAG:refs/tags/$TAG"
git fetch origin realtimex
if git merge-base --is-ancestor "$TAG" origin/realtimex; then
	echo "realtimex already contains $TAG. Nothing to do."
	exit 0
fi

# The release workflow of upstream is switched off here, so pushing its tag starts nothing.
git push origin "refs/tags/$TAG"
git switch -c "$BRANCH" origin/realtimex
if ! git merge --no-ff "$TAG" -m "Merge upstream pi $TAG into realtimex"; then
	echo
	echo "The merge has conflicts. Resolve them (each one should match a row in rtx/CUSTOMIZATIONS.md)," >&2
	echo "commit, then run:" >&2
	echo "  git push -u origin $BRANCH" >&2
	echo "  gh pr create --repo $REPO --base realtimex --head $BRANCH --title \"Sync upstream pi $TAG\"" >&2
	exit 1
fi

git push -u origin "$BRANCH"
gh pr create --repo "$REPO" --base realtimex --head "$BRANCH" \
	--title "Sync upstream pi $TAG" \
	--body "Merges upstream pi $TAG into \`realtimex\`. Merge with a merge commit, never squash. Checklist: rtx/README.md, \"Taking an upstream release\"."

echo
echo "Next: follow \"After an upstream sync\" in rtx/CUSTOMIZATIONS.md (checks every customization)."
echo
echo "Workflows that are active and not ours (switch each off with: gh workflow disable <name> --repo $REPO):"
gh workflow list --repo "$REPO" --json name,path,state \
	--jq '.[] | select(.state == "active") | select(.path | test("/rtx-") | not) | "  \(.path)"' || true
