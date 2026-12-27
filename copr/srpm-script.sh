#!/bin/bash
# Runs inside Copr's "custom" source build. Makes an SRPM from a SmechOS recipe directory:
# clones the recipe repo, downloads the source archives from Fedora's lookaside cache and
# verifies them against the hashes in the recipe's `sources` file, then leaves the spec and sources in the result directory for Copr to turn into an SRPM.
# Variables are substituted by copr/submit.sh before upload: @REPO@ @BRANCH@ @PKG@ @LOOKASIDE_NAME@
set -euo pipefail
OUT="$PWD/out"; mkdir -p "$OUT"
W=$(mktemp -d); cd "$W"
git clone --quiet --depth 1 --branch '@BRANCH@' '@REPO@' recipes
D="$W/recipes/packages/@PKG@"; cd "$D"
if [ -f sources ]; then
  while read -r line; do
    case "$line" in
      "SHA512 ("*) f=${line#SHA512 (}; f=${f%%)*}; h=${line##*= }; algo=sha512; sum=sha512sum ;;
      "SHA256 ("*) f=${line#SHA256 (}; f=${f%%)*}; h=${line##*= }; algo=sha256; sum=sha256sum ;;
      "MD5 ("*)    f=${line#MD5 (};    f=${f%%)*}; h=${line##*= }; algo=md5;    sum=md5sum ;;
      *) h=${line%% *}; f=${line#* }; f=${f# }; algo=md5; sum=md5sum ;;
    esac
    [ -z "$f" ] && continue
    if ! curl -fsSL --retry 3 -o "$f" "https://src.fedoraproject.org/repo/pkgs/rpms/@LOOKASIDE_NAME@/$f/$algo/$h/$f"; then
      # Not in the lookaside cache: take the spec's own Source URL. The hash check below still applies.
      url=$(rpmspec -P ./*.spec | awk -v f="$f" '/^Source[0-9]*:/ && $2 ~ /^(https?|ftp):/ { n = split($2, a, "/"); if (a[n] == f && !found) { print $2; found = 1 } }')
      [ -n "$url" ] || { echo "no source URL for $f" >&2; exit 1; }
      curl -fsSL --retry 3 -o "$f" "$url"
    fi
    echo "$h  $f" | $sum -c --quiet -
  done < sources
fi
# rpmautospec builds the changelog from git history, which this repository does not carry (one commit per import).
# Without it, %autochangelog expands to a placeholder entry ("John Doe <packager@example.com> ... local build"), and a
# spec that has %autochangelog but no %changelog line (authselect, libvorbis) does not parse. Write an honest entry.
for spec in "$D"/*.spec; do
  if grep -q '^%autochangelog' "$spec"; then
    commit=$(sed -n 's/^commit: //p' "$D/FEDORA-COMMIT" 2>/dev/null | head -1)
    # the version written out, without the dist tag: rpmlint objects to macros in %changelog
    evr=$(rpmspec -q --srpm --define 'dist %{nil}' --define "_sourcedir $D" --qf '%|EPOCH?{%{EPOCH}:}:{}|%{VERSION}-%{RELEASE}' "$spec" 2>/dev/null || true)
    [ -n "$evr" ] || evr='%{?epoch:%{epoch}:}%{version}-%{release}'
    entry="* $(LC_ALL=C date -u +'%a %b %d %Y') SmechOS Rebuild <smech@smech.xyz> - $evr
- Rebuilt by SmechOS from Fedora's dist-git${commit:+ commit $commit}; rpmautospec history is not carried into this repository."
    if grep -q '^%changelog' "$spec"; then
      awk -v e="$entry" '/^%autochangelog/ {print e; next} {print}' "$spec" > "$spec.new"
    else
      awk -v e="$entry" '/^%autochangelog/ {print "%changelog"; print e; next} {print}' "$spec" > "$spec.new"
    fi
    mv "$spec.new" "$spec"
  fi
done
# %autorelease counts dist-git commits, which are not carried here, so it would say 1 and sort below Fedora's build.
# FEDORA-RELEASE (copr/pin-release.py) holds "<version> <number>" as Fedora had it at import.
if [ -f "$D/FEDORA-RELEASE" ]; then
  read -r _ number < "$D/FEDORA-RELEASE"
  case "$number" in ''|*[!0-9]*) echo "bad FEDORA-RELEASE" >&2; exit 1 ;; esac
  for spec in "$D"/*.spec; do
    if grep -qE '^Release[[:space:]]*:.*autorelease' "$spec"; then sed -i "1i %global _rpmautospec_release_number $number" "$spec"; fi
  done
fi
# A package with build flavors (smechos-release) takes the flavor from FLAVOR (set by submit.sh; the literal placeholder means none).
FLAVOR='@FLAVOR@'
case "$FLAVOR" in @*) FLAVOR="" ;; esac
if [ -n "$FLAVOR" ]; then
  for spec in "$D"/*.spec; do sed -i "1i %global flavor $FLAVOR" "$spec"; done
fi
# Copr builds the SRPM itself from a spec and its sources found in the result directory.
cp -a "$D"/. "$OUT"/
rm -rf "$OUT/.git"
ls -l "$OUT"
