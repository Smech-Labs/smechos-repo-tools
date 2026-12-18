# smechos-rpm-cache (Cloudflare Worker)

A pull-through cache for `rpm.smechlabs.org`, in its own Worker tier with its own R2 bucket (`smechos-rpm-cache`).
It does one thing: for the immutable files of the repository (packages under `/Packages/` and hashed metadata under
`/repodata/`) it keeps a copy in R2. A miss is fetched from the origin (Caddy + Pulp on the CX33), stored in R2 and
served from there; a hit is served from R2 with range support. Everything else (`repomd.xml`, its signature and key,
the public keys, the README) passes straight through, uncached.

```
client -> Cloudflare -> Worker -> R2 hit: served from the bucket
                              -> R2 miss: origin (Caddy -> Pulp), stored in R2, then served from R2
```

- Only GET and HEAD. 404s and errors from the origin are passed on and never stored. An object with no known
  length, or over 2 GiB, is served but not stored.
- The R2 key is `v1` plus the URL path, and only paths matching a strict allowlist are ever stored.
- **Withdrawing a package:** delete the object `v1/<path>` from the R2 bucket and remove it from the origin
  (delete the old Pulp publications). Nothing else keeps it.
- Why not only Cloudflare's own cache rules: the Free plan cannot invalidate on demand or hold objects for long, and
  serving large non-HTML content from the plain CDN is what its terms restrict; R2 + Workers is the sanctioned way.

## Test
`node --test` in this folder (Node 20 or newer): a mock R2 and a mock origin cover miss then hit, ranges, pass-through,
404, withdrawal, unknown length and refused methods.

## Deploy
`wrangler.toml` binds the bucket as `CACHE` and routes `rpm.smechlabs.org/*`. To roll back, remove the route: traffic
goes straight to the origin again. Costs: Workers Free allows 100,000 requests a day (a busy repository needs the
Paid plan); R2 has a free tier and no egress fees.
