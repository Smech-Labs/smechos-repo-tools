# smechos-repo

Builds and publishes the SmechOS RPM repositories (`rpm.smechlabs.org`). One bash script, `smechos-repo`,
using `createrepo_c`, `gpg` and `rclone`.

```
smechos-repo add rolling-testing x86_64 *.rpm        # signed packages in, metadata regenerated and signed
smechos-repo promote rolling-testing rolling x86_64 kate plasma-desktop
smechos-repo snapshot rolling x86_64 20261218        # immutable metadata snapshot for rollback
smechos-repo list rolling x86_64
smechos-repo sync hetzner:smechos-rpm-storage          # dry run; add --apply to upload (standalone mode)
```

## Snapshot window

A Snappy snapshot is taken only when every package in `rolling-testing` has graduated to `rolling`, so it is never half-baked
with mixed versions. Rawhide never sits still, so the quiet point is made with a window:

```
smechos-repo window open <arch>      pause intake into rolling-testing (promotion into rolling continues)
smechos-repo window status <arch>    what is still in flight, and the deadline (SMECHOS_REPO_WINDOW_HOURS, default 24)
smechos-repo window close <arch>     snapshot rolling (only rolling) into snappy/<date>/ if nothing is in flight; refused otherwise
smechos-repo window abort <arch>     close the window without a snapshot
```

### The default schedule

By default a snapshot is taken **once a month, on a random day**. That whole UTC day, from 00:00 to 24:00, `rolling-testing`
takes in no packages (the window), and the snapshot is taken as soon as everything has graduated.

```
smechos-repo auto <arch>       run from a timer that fires at 00:00 UTC and then hourly
smechos-repo schedule <arch>   this month's day and whether the snapshot is taken
```

The day (1 to 26, so the two retry days stay in the same month) is drawn once at the start of the month and kept in the state directory (`SMECHOS_REPO_SNAPSHOT_DAY`
pins it). `auto` does nothing before that day, opens the window once per day, tries to close it on every run, and stops for
the month once the snapshot exists. A window that ends at midnight without a snapshot is done **again**, at most twice more: tomorrow and the day after
tomorrow, each for a whole day, for the day that was picked. After the third window there is no snapshot that month and
intake stays open, so packagers never wait forever because the schedule had problems. Example timer: `OnCalendar=*-*-* *:00:00 UTC` running `smechos-repo auto x86_64`.

A snapshot is written beside its final place and renamed at the end, so an interrupted one leaves nothing. A window that
passes its deadline takes no snapshot and intake resumes. `smechos-release` gets built per snapshot separately (flavor `snappy`).

## Layout

Object storage has no hardlinks or symlinks, so packages are stored once and every branch points at them:

```
pool/<letter>/<name>/<file>.rpm          every package, once
rolling-testing/<arch>/repodata/         metadata of a branch; locations are ../../pool/...
rolling/<arch>/repodata/
snappy/<label>/<arch>/...                immutable snapshots of rolling (only rolling), metadata only
```

A branch is a list of packages (like a Koji tag). Promotion edits lists, so `rolling` carries exactly the bytes
that `rolling-testing` carried; nothing is copied or rebuilt. The pool is immutable: a file name can never be
re-published with different contents.

## Rules it enforces

- Only signed packages are accepted; repository metadata is signed (`repomd.xml.asc`) with `SMECHOS_REPO_KEY`.
- A package's architecture must match the repository (or be `noarch`); source packages are refused.
- An older version than the one already in a branch is refused (`SMECHOS_REPO_ALLOW_DOWNGRADE=1` to override).
- Snapshots cannot be overwritten.
- `sync` uploads the pool first, metadata next and `repomd.xml` with its signature last, so a client never sees
  metadata that refers to a file that is not there yet. It never deletes anything.

## Hosting

The bucket is a Hetzner Object Storage bucket behind Cloudflare on a custom domain. The S3 keys stay on the
builder (an rclone remote), never in this repository. The tool needs no network access except `sync`.

## Test

`tests/e2e.sh <path-to-spk>` builds signed toy packages, publishes them through the branches, promotes, snapshots,
and installs from the result with spk into a throwaway root (22 checks). Needs rpm-build, rpm-sign, createrepo_c,
gnupg2 and sudo.

## Status of this tool
`smechos-repo` builds and publishes a repository by itself (pool layout, branches, snapshots). The live
`rpm.smechlabs.org` is currently served by Pulp instead (see `deploy/pulp/`), which does the same jobs as an RPM
repository manager. When the mirror network replaces Pulp for end users, this tool stays thin or goes.

## No Bodhi

SmechOS does not run Bodhi, now or later. Bodhi serves stable releases through update requests and tester karma;
SmechOS is a rolling release. Promotion from `rolling-testing` to `rolling` rests instead on:

- a holding period in `rolling-testing`, longer for critical packages such as the kernel;
- automated tests (per-package checks, install and boot, upgrade, Plasma session);
- snapshots of `rolling`, to go back when something bad gets through.

The holding period and the tests are **not automated yet**: `smechos-repo promote` moves whatever it is given.
