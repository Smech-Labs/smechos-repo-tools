#!/bin/bash
# Submit one SmechOS recipe to Copr as a build from source.
# usage: submit.sh <package> [overlay|upstream] [copr-project] [flavor]
set -euo pipefail
PKG=$1; WHICH=${2:-upstream}; PROJECT=${3:-smech/smechos-rolling-testing}; FLAVOR=${4:-}
case "$WHICH" in
  upstream) REPO=https://github.com/Smech-Labs/smechos-rpm-recipes-upstream-rebuild.git ;;
  overlay)  REPO=https://github.com/Smech-Labs/smechos-rpm-recipes.git ;;
  *) echo "unknown repo: $WHICH" >&2; exit 2 ;;
esac
# The Fedora lookaside cache is addressed by Fedora's package name.
case "$PKG" in smech-linux) LA=kernel ;; smech-linux-firmware) LA=linux-firmware ;; *) LA=$PKG ;; esac
T=$(mktemp); trap 'rm -f "$T"' EXIT
sed -e "s|@REPO@|$REPO|g" -e "s|@BRANCH@|rolling-testing|g" -e "s|@PKG@|$PKG|g" -e "s|@LOOKASIDE_NAME@|$LA|g" -e "s|@FLAVOR@|$FLAVOR|g" \
  "$(dirname "$0")/srpm-script.sh" > "$T"
copr-cli buildcustom --nowait ${TIMEOUT:+--timeout "$TIMEOUT"} \
  --script "$T" --script-chroot fedora-latest-x86_64 \
  --script-builddeps "git curl rpm-build coreutils" --script-resultdir out \
  "$PROJECT"
