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
smechos-repo window status <arch>    what is still in flight, and the deadline (SMECHOS_REPO_WINDOW_HOURS, default 12)
smechos-repo window close <arch>     snapshot rolling (only rolling) into snappy/<date>/ if nothing is in flight; refused otherwise
smechos-repo window abort <arch>     close the window without a snapshot
```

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
`rpm.smechlabs.org` is currently served by Pulp instead (see `deploy/pulp/`), which does the same jobs as an
RPM repository manager. When Bodhi and the mirror network replace Pulp for end users, this tool stays thin or goes.

## Status of this tool
`smechos-repo` builds and publishes a repository by itself (pool layout, branches, snapshots). The live
`rpm.smechlabs.org` is currently served by Pulp instead (see `deploy/pulp/`), which does the same jobs as an RPM
repository manager. When Bodhi and the mirror network replace Pulp for end users, this tool stays thin or goes.
