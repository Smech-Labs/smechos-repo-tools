# Repo container

Serves the bucket `smechos-rpm-storage` read-only, for Cloudflare. See `docker-compose.yml`.

Design: the bucket is reachable only through this container (which holds the S3 key), and the container is
reachable only through Cloudflare. Cloudflare settings for `rpm.smechlabs.org`:

- DNS: AAAA `rpm` to `2a01:4f8:c014:a120::6`, the container's own address, proxied (orange cloud). No Origin Rule:
  the container answers on the normal port 443.
- Configuration Rule: SSL mode Full (strict) for this hostname (the container uses a Cloudflare Origin CA
  certificate).
- Cache Rules: bypass the cache for `repomd.xml` and `repomd.xml.asc` (the only mutable files); cache `pool/`
  and the hashed `repodata/` files for a long time (they never change).
- Firewall: accept 443 on that address only from Cloudflare's published address ranges.

## The address
Every service on the CX33 has its own IPv6 address, added by a small systemd unit. This one is
`smech-repo-ipv6.service` (see `smech-repo-ipv6.service` here), which must start before Docker:

    ip -6 addr replace 2a01:4f8:c014:a120::6/64 dev eth0 nodad
