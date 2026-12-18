# smechos-rpm-cache (Cloudflare Worker): fills the R2 mirror

R2 serves the repository; this Worker only fills it. Clients read the bucket directly through its custom domain
(`rpm.smechlabs.org`), so neither the Worker nor the origin is in the read path. The Worker runs every minute and, for
each repository, copies what is new from the origin (`rpm-origin.smechlabs.org`: Caddy + Pulp on the CX33) into R2.

```
client ------------------------------> Cloudflare -> R2 bucket (custom domain rpm.smechlabs.org)
origin (Caddy + Pulp) <-- Worker (cron) -- copies new metadata and packages --> R2 bucket
```

## What a run does, per repository
1. Fetch `repodata/repomd.xml` from the origin. If R2 already has the same file, stop (one request).
2. Copy every metadata file it lists, then every package listed in the primary metadata, that R2 does not have.
   Each file is checked against the sha256 in the metadata (R2 refuses a file that does not match) and its size.
3. Only then write `repomd.xml.asc`, `repomd.xml.key` and finally `repomd.xml`. A client therefore never sees
   metadata that points at a file the bucket lacks. A run that cannot finish (the per-run request limit, an error)
   leaves the previous `repomd.xml` and the next run continues.

## Rules and limits
- The Worker never deletes. Withdrawing a package means deleting its object from the bucket (and the old Pulp
  publications at the origin); garbage collection of unreferenced packages is a separate, later job.
- (Name note: the origin is one label deep because Cloudflare's free edge certificate covers only `*.smechlabs.org`,
  not two-level names.)
- Primary metadata must be gzip (the Worker cannot read zstd): set `compression_type` to `gz` on the Pulp repositories.
- Free plan: 50 subrequests per run, so a large first fill needs the Paid plan (1000) or a one-off bulk copy with
  rclone through R2's S3 API; every later run only copies what changed.
- The origin only answers requests that carry the shared secret (`X-Origin-Token`), set as the Worker secret
  `ORIGIN_TOKEN` with `wrangler secret put ORIGIN_TOKEN` (the value lives in `/srv/smechos-repo/origin.env` on the CX33).
- No HTTP entry point and no routes. Settings are in `wrangler.toml` (`ORIGIN`, `REPOS`, the `MIRROR` binding).

## Test
`node --test` in this folder (Node 20 or newer): a mock origin with gzip metadata and a mock R2 that verifies
checksums cover the first sync, write order, an unchanged repository, incremental syncs, a corrupt package, resuming
after a partial run, non-gzip metadata, a missing repomd, and several repositories.

## Cutover (in this order, so nothing breaks)
1. Origin hostname `rpm-origin.smechlabs.org` (proxied, same address), Caddy virtual host and an Origin certificate
   that covers it. 2. R2 bucket `smechos-rpm-cache`, Worker deployed, first fill done and checked against the origin.
3. Static files (README, keys) uploaded to the bucket. 4. Only then move `rpm.smechlabs.org` from the origin to the
   bucket's custom domain. Rollback: point the record at the origin again.
