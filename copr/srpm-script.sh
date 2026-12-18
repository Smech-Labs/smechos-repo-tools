#!/bin/bash
# Runs inside Copr's "custom" source build. Makes an SRPM from a SmechOS recipe directory:
# clones the recipe repo, downloads the source archives from Fedora's lookaside cache and
# verifies them against the hashes in the recipe's `sources` file, then leaves the spec and sources in the result directory for Copr to turn into an SRPM.
# Variables are substituted by copr/submit.sh before upload: @REPO@ @BRANCH@ @PKG@ @LOOKASIDE_NAME@
set -euo pipefail
OUT="$PWD/out"; mkdir -p "$OUT"
W=$(mktemp -d); cd "$W"
git clone --quiet --depth 1 --branch '@BRANCH@' '@REPO@' recipes
D="$W/recipes/@PKG@"; cd "$D"
if [ -f sources ]; then
  while read -r line; do
    case "$line" in
      "SHA512 ("*) f=${line#SHA512 (}; f=${f%%)*}; h=${line##*= }; algo=sha512; sum=sha512sum ;;
      "SHA256 ("*) f=${line#SHA256 (}; f=${f%%)*}; h=${line##*= }; algo=sha256; sum=sha256sum ;;
      "MD5 ("*)    f=${line#MD5 (};    f=${f%%)*}; h=${line##*= }; algo=md5;    sum=md5sum ;;
      *) h=${line%% *}; f=${line#* }; f=${f# }; algo=md5; sum=md5sum ;;
    esac
    [ -z "$f" ] && continue
    curl -fsSL --retry 3 -o "$f" "https://src.fedoraproject.org/repo/pkgs/rpms/@LOOKASIDE_NAME@/$f/$algo/$h/$f"
    echo "$h  $f" | $sum -c --quiet -
  done < sources
fi
# Copr builds the SRPM itself from a spec and its sources found in the result directory.
cp -a "$D"/. "$OUT"/
rm -rf "$OUT/.git"
ls -l "$OUT"
