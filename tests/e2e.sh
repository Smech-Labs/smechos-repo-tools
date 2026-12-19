#!/bin/bash
# End-to-end test of smechos-repo with spk: builds signed toy RPMs, publishes them through branches, promotes,
# snapshots, and installs from the result with spk into a throwaway root.
# Needs: rpm-build, rpm-sign, createrepo_c, gnupg2, sudo (rpm --root chroots). Usage: tests/e2e.sh <path-to-spk>
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
REPO="$HERE/smechos-repo"
SPK=$(readlink -f "${1:?usage: tests/e2e.sh <path-to-spk>}")
W=$(mktemp -d /tmp/smechos-repo-e2e.XXXXXX)
trap 'sudo -n rm -rf "$W"' EXIT
export GNUPGHOME=$W/gnupg; mkdir -p "$GNUPGHOME"; chmod 700 "$GNUPGHOME"
PASS=0; FAIL=0
check() { local what=$1; shift; local o; if o=$("$@" 2>&1); then PASS=$((PASS+1)); echo "  ok   $what"; else FAIL=$((FAIL+1)); echo "  FAIL $what"; echo "$o" | tail -4 | sed 's/^/         /'; fi; }
refuse() { local what=$1; shift; if "$@" >/dev/null 2>&1; then FAIL=$((FAIL+1)); echo "  FAIL $what (it was allowed)"; else PASS=$((PASS+1)); echo "  ok   $what"; fi; }
ARCH=$(uname -m)

echo "== keys and packages"
gpg --batch --pinentry-mode loopback --passphrase '' --quick-generate-key "SmechOS Repo Test <test@example.invalid>" rsa2048 sign never >/dev/null 2>&1 || { echo "cannot make a test key"; exit 2; }
KEYID=$(gpg --list-keys --with-colons | awk -F: '/^fpr/ {print $10; exit}')
gpg --armor --export > "$W/key.asc"
mkrpm() { # name version
  local top=$W/rb; mkdir -p "$top"/{SPECS,BUILD,RPMS,SRPMS,SOURCES}
  cat > "$top/SPECS/$1.spec" <<SPEC
Name: $1
Version: $2
Release: 1.smech1
Summary: Test package $1
License: MIT
BuildArch: noarch
${3:+Requires: $3}
%description
Test package.
%install
mkdir -p %{buildroot}/usr/share/$1
echo "$1 $2" > %{buildroot}/usr/share/$1/version
%files
/usr/share/$1/version
SPEC
  rpmbuild --define "_topdir $top" -bb "$top/SPECS/$1.spec" >/dev/null 2>&1 || { echo "rpmbuild failed"; exit 2; }
  cp "$top"/RPMS/noarch/$1-$2-1.smech1.noarch.rpm "$W/"
}
mkrpm libfoo 1.0; mkrpm libfoo 1.1; mkrpm app 1.0 "libfoo >= 1.0"; mkrpm unsigned-pkg 1.0; mkrpm libbar 1.0; mkrpm libbaz 1.0; mkrpm libqux 1.0
rpmsign --define "_gpg_name $KEYID" --define "_gpg_path $GNUPGHOME" --addsign "$W"/libfoo-1.0-*.rpm "$W"/libfoo-1.1-*.rpm "$W"/app-1.0-*.rpm "$W"/libbar-1.0-*.rpm "$W"/libbaz-1.0-*.rpm "$W"/libqux-1.0-*.rpm >/dev/null 2>&1 || { echo "cannot sign"; exit 2; }

export SMECHOS_REPO_SITE=$W/site SMECHOS_REPO_STATE=$W/state SMECHOS_REPO_KEY=$KEYID

echo "== publishing"
refuse "an unsigned package is refused" "$REPO" add rolling-testing "$ARCH" "$W"/unsigned-pkg-1.0-*.rpm
refuse "an unknown branch is refused" "$REPO" add stable "$ARCH" "$W"/libfoo-1.0-*.rpm
check "add libfoo 1.0 and app 1.0 to rolling-testing" "$REPO" add rolling-testing "$ARCH" "$W"/libfoo-1.0-*.rpm "$W"/app-1.0-*.rpm
check "the metadata is signed" test -f "$SMECHOS_REPO_SITE/rolling-testing/$ARCH/repodata/repomd.xml.asc"
check "promote both to rolling" "$REPO" promote rolling-testing rolling "$ARCH" libfoo app
check "rolling lists both packages" bash -c "[ \$('$REPO' list rolling '$ARCH' | wc -l) -eq 2 ]"
check "the pool holds each file once although two branches list it" bash -c "[ \$(find '$SMECHOS_REPO_SITE/pool' -name '*.rpm' | wc -l) -eq 2 ]"
check "locations point into the shared pool" bash -c "python3 -c \"import glob; from compression import zstd; d=zstd.decompress(open(glob.glob('$SMECHOS_REPO_SITE/rolling/$ARCH/repodata/*primary.xml.zst')[0],'rb').read()).decode(); assert 'href=\\\"../../pool/l/libfoo/' in d\""
check "snapshot 20261218 of rolling" "$REPO" snapshot rolling "$ARCH" 20261218
refuse "a snapshot cannot be overwritten" "$REPO" snapshot rolling "$ARCH" 20261218
CP=$W/libfoo-copy.rpm; cp "$W"/libfoo-1.0-*.rpm "$CP"
# Same file name, different bytes: the pool must refuse it.
mkdir -p "$W/tamper"; cp "$W"/libfoo-1.0-*.rpm "$W/tamper/"; printf 'x' >> "$W"/tamper/libfoo-1.0-*.rpm
refuse "a different file with the same name is refused (immutable pool)" "$REPO" add rolling-testing "$ARCH" "$W"/tamper/libfoo-1.0-*.rpm

echo "== installing with spk"
cat > "$W/spk-wrap" <<WRAP
#!/bin/bash
exec sudo -n env SPK_REPO_DIR="\$SPK_REPO_DIR" SPK_ROOT="\$SPK_ROOT" SPK_CACHE_DIR="\$SPK_CACHE_DIR" $SPK "\$@"
WRAP
chmod +x "$W/spk-wrap"
# spk reads standard .repo files from a directory
conf() { mkdir -p "$2"; printf '[rolling]\nname=test\nbaseurl=file://%s\nenabled=1\ngpgcheck=1\nrepo_gpgcheck=1\ngpgkey=file://%s\n' "$1" "$W/key.asc" > "$2/test.repo"; }
conf "$SMECHOS_REPO_SITE/rolling/\$basearch" "$W/repos"
export SPK_REPO_DIR=$W/repos SPK_ROOT=$W/root SPK_CACHE_DIR=$W/cache
mkdir -p "$SPK_ROOT"; rpm --root "$SPK_ROOT" --initdb 2>/dev/null
check "spk installs app (and libfoo) from the pool" "$W/spk-wrap" -y install app
check "libfoo 1.0 is installed" rpm --root "$SPK_ROOT" -q libfoo-1.0
refuse "an older version is refused" "$REPO" add rolling-testing "$ARCH" "$W"/libfoo-1.1-*.rpm "$W"/libfoo-1.0-*.rpm
check "libfoo 1.1 goes to rolling-testing" "$REPO" add rolling-testing "$ARCH" "$W"/libfoo-1.1-*.rpm
check "libfoo 1.1 is promoted to rolling" "$REPO" promote rolling-testing rolling "$ARCH" libfoo
check "spk upgrade picks up 1.1" "$W/spk-wrap" -y upgrade
check "libfoo is now 1.1" rpm --root "$SPK_ROOT" -q libfoo-1.1

echo "== snapshot (rollback)"
conf "$SMECHOS_REPO_SITE/snappy/20261218/\$basearch" "$W/repos-snap"
mkdir -p "$W/root2"; rpm --root "$W/root2" --initdb 2>/dev/null
check "installing from the snapshot gives the old libfoo" env SPK_REPO_DIR="$W/repos-snap" SPK_ROOT="$W/root2" SPK_CACHE_DIR="$W/cache2" "$W/spk-wrap" -y install app
check "the snapshot's libfoo is 1.0" rpm --root "$W/root2" -q libfoo-1.0

echo "== snapshot window"
check "libbar goes to rolling-testing (it is in flight)" "$REPO" add rolling-testing "$ARCH" "$W"/libbar-1.0-*.rpm
check "window status lists it as not graduated" bash -c "'$REPO' window status '$ARCH' | grep -q libbar"
check "open a snapshot window" "$REPO" window open "$ARCH"
refuse "a second window cannot be opened" "$REPO" window open "$ARCH"
refuse "intake into rolling-testing is paused during the window" "$REPO" add rolling-testing "$ARCH" "$W"/libbaz-1.0-*.rpm
refuse "the window cannot close while a package is in flight" "$REPO" window close "$ARCH"
refuse "so no snapshot exists yet" test -e "$SMECHOS_REPO_SITE/snappy/20261219"
check "libbar graduates to rolling (promotion continues in the window)" "$REPO" promote rolling-testing rolling "$ARCH" libbar
check "nothing is in flight now" bash -c "'$REPO' window status '$ARCH' | grep -q 'nothing, a snapshot can be taken'"
check "the window closes with a snapshot" env SMECHOS_REPO_SNAPSHOT_LABEL=20261219 "$REPO" window close "$ARCH"
check "the snapshot of rolling exists, signed" test -f "$SMECHOS_REPO_SITE/snappy/20261219/$ARCH/repodata/repomd.xml.asc"
refuse "rolling-testing is never snapshotted" bash -c "ls -d '$SMECHOS_REPO_SITE'/snappy/*/rolling-testing"
refuse "the snapshot command refuses rolling-testing" "$REPO" snapshot rolling-testing "$ARCH" 20261221
refuse "no partial snapshot is left behind" bash -c "ls -d '$SMECHOS_REPO_SITE'/snappy/*.partial '$SMECHOS_REPO_SITE'/snappy/*/*.partial"
refuse "there is no window to close any more" "$REPO" window close "$ARCH"
check "intake resumes after the window" "$REPO" add rolling-testing "$ARCH" "$W"/libbaz-1.0-*.rpm
check "an expired window takes no snapshot" bash -c "SMECHOS_REPO_WINDOW_HOURS=0 '$REPO' window open '$ARCH' >/dev/null; ! SMECHOS_REPO_SNAPSHOT_LABEL=20261220 '$REPO' window close '$ARCH'"
refuse "and there is no snapshot for it" test -e "$SMECHOS_REPO_SITE/snappy/20261220"
check "intake works after the expired window" "$REPO" add rolling-testing "$ARCH" "$W"/libbaz-1.0-*.rpm
check "an aborted window takes no snapshot either" bash -c "'$REPO' window open '$ARCH' >/dev/null && '$REPO' window abort '$ARCH' >/dev/null"

echo "== the default schedule: a random day once a month, the whole UTC day"
AUTO() { env SMECHOS_REPO_TODAY=$1 SMECHOS_REPO_SNAPSHOT_DAY=15 "$REPO" auto "$ARCH"; }
check "before the day, auto only says when the window is" bash -c "$(declare -f AUTO); REPO='$REPO'; ARCH='$ARCH'; AUTO 20991210 | grep -q 'day 15 of 209912'"
check "and takes no intake away" "$REPO" add rolling-testing "$ARCH" "$W"/libbaz-1.0-*.rpm
check "on the day auto opens the window, but libbaz is in flight" bash -c "$(declare -f AUTO); REPO='$REPO'; ARCH='$ARCH'; AUTO 20991215 | grep -q 'stays open'"
check "the window ends at the next midnight UTC" bash -c "'$REPO' window status '$ARCH' | grep -q 'deadline 2099-12-16 00:00 UTC'"
refuse "intake is paused for the day" "$REPO" add rolling-testing "$ARCH" "$W"/libbaz-1.0-*.rpm
refuse "no snapshot while libbaz is in flight" test -e "$SMECHOS_REPO_SITE/snappy/20991215"
check "libbaz graduates" "$REPO" promote rolling-testing rolling "$ARCH" libbaz
check "the next auto run takes the snapshot" bash -c "$(declare -f AUTO); REPO='$REPO'; ARCH='$ARCH'; AUTO 20991215 | grep -q 'complete'"
check "the snapshot is dated that day" test -f "$SMECHOS_REPO_SITE/snappy/20991215/$ARCH/repodata/repomd.xml.asc"
check "intake resumes" "$REPO" add rolling-testing "$ARCH" "$W"/libbaz-1.0-*.rpm
check "one snapshot a month: auto does nothing more" bash -c "$(declare -f AUTO); REPO='$REPO'; ARCH='$ARCH'; AUTO 20991220 | grep -q 'already taken'"
check "schedule shows the day and that it is taken" bash -c "env SMECHOS_REPO_TODAY=20991220 SMECHOS_REPO_SNAPSHOT_DAY=15 '$REPO' schedule '$ARCH' | grep -q 'day 15.*snapshot taken'"
check "without a pinned day the day is drawn once, 1 to 26, and kept" bash -c "a=\$(env SMECHOS_REPO_TODAY=20990110 '$REPO' schedule '$ARCH'); b=\$(env SMECHOS_REPO_TODAY=20990120 '$REPO' schedule '$ARCH'); [ \"\$a\" = \"\$b\" ] && echo \"\$a\" | grep -E -q 'window on day ([1-9]|1[0-9]|2[0-6]) [(]retries'"

echo "== a window that runs out is done again: tomorrow and the day after, then no snapshot that month"
AUTO2() { env SMECHOS_REPO_TODAY=$1 SMECHOS_REPO_SNAPSHOT_DAY=15 "$REPO" auto "$ARCH"; }
DECL="$(declare -f AUTO2); REPO='$REPO'; ARCH='$ARCH'"
check "libqux enters rolling-testing and stays in flight" "$REPO" add rolling-testing "$ARCH" "$W"/libqux-1.0-*.rpm
check "day 15: the window opens (first try)" bash -c "$DECL; AUTO2 20991115 | grep -q 'stays open'"
check "it ends at the next midnight" bash -c "'$REPO' window status '$ARCH' | grep -q 'deadline 2099-11-16 00:00 UTC'"
check "midnight passes without a snapshot (the window is gone)" "$REPO" window abort "$ARCH"
check "day 16: the window is done again (retry 1), a whole day" bash -c "$DECL; AUTO2 20991116 | grep -q 'stays open' && '$REPO' window status '$ARCH' | grep -q 'deadline 2099-11-17 00:00 UTC'"
check "midnight passes again" "$REPO" window abort "$ARCH"
check "day 17: and once more (retry 2)" bash -c "$DECL; AUTO2 20991117 | grep -q 'stays open' && '$REPO' window status '$ARCH' | grep -q 'deadline 2099-11-18 00:00 UTC'"
check "midnight passes a third time" "$REPO" window abort "$ARCH"
check "day 18: no fourth window, no snapshot this month" bash -c "$DECL; AUTO2 20991118 | grep -q 'no snapshot this month'"
check "intake stays open for the packagers" "$REPO" add rolling-testing "$ARCH" "$W"/libqux-1.0-*.rpm
check "no window is open" bash -c "'$REPO' window status '$ARCH' | grep -q 'window: closed'"
refuse "and no snapshot of that month exists" bash -c "ls -d '$SMECHOS_REPO_SITE'/snappy/209911*"
check "auto does not try again that month" bash -c "$DECL; AUTO2 20991125 | grep -q 'no snapshot this month'"
check "schedule says the window ran out" bash -c "env SMECHOS_REPO_TODAY=20991125 SMECHOS_REPO_SNAPSHOT_DAY=15 '$REPO' schedule '$ARCH' | grep -q 'no snapshot this month'"

echo "== trust"
cp -r "$SMECHOS_REPO_SITE" "$W/site-tampered"; sed -i 's/<revision>/<revision>9/' "$W/site-tampered/rolling/$ARCH/repodata/repomd.xml"
conf "$W/site-tampered/rolling/\$basearch" "$W/repos-tampered"
refuse "tampered metadata is refused by spk" env SPK_REPO_DIR="$W/repos-tampered" SPK_CACHE_DIR="$W/cache3" "$W/spk-wrap" update
if command -v rclone >/dev/null; then
  check "sync dry run works" "$REPO" sync "$W/remote-test"
else
  echo "  skip sync (rclone is not installed)"
fi

echo; echo "passed: $PASS, failed: $FAIL"
[ "$FAIL" -eq 0 ]
