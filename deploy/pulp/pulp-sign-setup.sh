#!/bin/bash
# Runs on the CX33 as root. Reads the secret key from stdin (gpg --export-secret-keys output), imports it into the
# Pulp container's keyring and registers the metadata signing service. Usage: pulp-sign-setup.sh <fingerprint>
set -eu
FPR=$1
U=$(docker exec smechos-pulp bash -c 'id -un pulp 2>/dev/null || echo root')
H=/var/lib/pulp/.gnupg
docker exec -u "$U" smechos-pulp bash -c "mkdir -p $H && chmod 700 $H"
docker exec -i -u "$U" smechos-pulp gpg --homedir $H --batch --import 2>&1 | grep -E "secret keys (imported|unchanged)|imported:" | head -2
docker exec -i -u "$U" smechos-pulp bash -c "cat > /var/lib/pulp/sign-metadata.sh && chmod 755 /var/lib/pulp/sign-metadata.sh" <<SCRIPT
#!/usr/bin/env bash
FILE_PATH=\$1
SIGNATURE_PATH="\$1.asc"
gpg --quiet --batch --yes --homedir $H --detach-sign --armor --default-key $FPR --output "\$SIGNATURE_PATH" "\$FILE_PATH"
echo "{\"file\": \"\$FILE_PATH\", \"signature\": \"\$SIGNATURE_PATH\"}"
SCRIPT
docker exec -u "$U" smechos-pulp pulpcore-manager add-signing-service smechos-metadata /var/lib/pulp/sign-metadata.sh "$FPR" --class core:AsciiArmoredDetachedSigningService --gnupghome $H 2>&1 | grep -viE "sequoia|add_sysuser" | tail -3
echo "signing user in the container: $U"
