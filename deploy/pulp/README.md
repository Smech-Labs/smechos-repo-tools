# Pulp deployment (rpm.smechlabs.org)

Pulp (`pulp_rpm`) is the RPM repository manager behind `rpm.smechlabs.org`, with Caddy in front and Cloudflare
(proxied) in front of that. This is the interim home of the repositories; the mirror network replaces it for
end users later, and Pulp then stays only as Copr's storage. There is no Bodhi (see the top-level README).

```
client -> Cloudflare (orange cloud, caches) -> Caddy (TLS; only /<branch>/<arch>/... and /keys are public) -> Pulp
                                                                       Pulp -> Hetzner Object Storage bucket (S3, prefix pulp/)
```

- Only Caddy is published, on the CX33's own IPv6 address for this service (`2a01:4f8:c014:a120::6`, unit
  `smech-repo-ipv6.service`, port 443). Pulp has no published ports; its API and admin answer only inside the
  container network and from the server itself (`/pulp/*` is a 404 at the front).
- Pulp is the only reader and writer of the bucket (its S3 storage backend, `REDIRECT_TO_OBJECT_STORAGE = False`, so
  clients never touch the bucket). The bucket can be private.
- Repositories: `rolling-x86_64` and `rolling-testing-x86_64` (no nonfree repositories), each autopublished and served at `/<branch>/x86_64/`. Metadata is signed by the
  signing service `smechos-metadata` (dev key for now). Promotion is `modify` with `add_content_units`: the same
  content unit, so `rolling` carries the bytes that `rolling-testing` carried.

## Secrets (never in git)
`pulp/settings/settings.py` (S3 key, Django secret), `pulp-admin-password`, `certs/origin.key`, and the signing key in
the container's keyring. They exist only on the server; `settings.py.template` shows the shape.

## Cloudflare settings
DNS: AAAA `rpm` to the address above, proxied. Cache Rules, in this order:
1. hostname `rpm.smechlabs.org` and path contains `repomd.xml`: bypass cache (the only mutable files);
2. hostname `rpm.smechlabs.org` and path contains `/Packages/` or `/repodata/` and not `repomd.xml`: eligible for
   cache, edge TTL 30 days (the files are immutable; the Free plan cannot go below 2 hours, hence the bypass in 1).

TLS: a Cloudflare Origin CA certificate for `rpm.smechlabs.org` only (key made on the server, never exported).

## Things learned the hard way
- **DNS inside containers.** On the CX33, Docker's resolver tries the host's IPv6 nameservers first and cannot reach
  them from an IPv4-only network, so every external name fails with SERVFAIL. Both services set
  `dns: [185.12.64.2, 185.12.64.1]`.
- **Old publications keep serving their files.** Removing a package from a repository does not make its URL
  disappear: Pulp keeps serving exact file paths from older retained publications (and Cloudflare keeps cached copies
  for up to 30 days). To really withdraw a package, delete the old publications (`pulp-delete-publication.py`) and
  purge the Cloudflare cache for the URL. Repository versions stay, so rollback is not affected.
- Caddy runs without capabilities, so root inside it cannot read files owned by another uid: the certificate files
  belong to root.

## Scripts
Inside the Pulp container, password on stdin: `pulp-init.py` creates repositories and distributions; `pulp-test.py`
attaches the signing service, uploads and promotes a package; `pulp-status.py` and `pulp-inspect.py` show state;
`pulp-clear.py` empties repositories; `pulp-delete-publication.py` removes old publications. On the host:
`pulp-admin-init.sh` (admin password and repositories) and `pulp-sign-setup.sh` (signing key and service).
