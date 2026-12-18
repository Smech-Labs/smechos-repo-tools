# Repo container

Serves the bucket `smechos-rpm-storage` read-only, for Cloudflare. See `docker-compose.yml`.

Design: the bucket is reachable only through this container (which holds the S3 key), and the container is
reachable only through Cloudflare. Cloudflare settings for `rpm.smechlabs.org`:

- DNS: AAAA `rpm` to the CX33's IPv6 address, proxied (orange cloud).
- Origin Rule: rewrite the destination port to 8443.
- Configuration Rule: SSL mode Full (strict) for this hostname (the container uses a Cloudflare Origin CA
  certificate).
- Cache Rules: bypass the cache for `repomd.xml` and `repomd.xml.asc` (the only mutable files); cache `pool/`
  and the hashed `repodata/` files for a long time (they never change).
- Firewall: accept 8443 only from Cloudflare's published address ranges.
