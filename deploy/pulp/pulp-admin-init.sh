#!/bin/bash
# Runs on the CX33 (as root). Sets the Pulp admin password (generated here, stored mode 600, never printed) and
# creates the repositories. Usage: sudo bash pulp-admin-init.sh /path/to/pulp-init.py
set -eu
R=/srv/smechos-repo; PWF=$R/pulp-admin-password
[ -f $PWF ] || { umask 077; openssl rand -base64 24 | tr -d '/+=\n' > $PWF; }
chmod 600 $PWF
docker exec -i smechos-pulp pulpcore-manager shell -c "import sys; from django.contrib.auth import get_user_model as g; U,_=g().objects.get_or_create(username='admin', defaults={'is_superuser': True, 'is_staff': True}); U.is_superuser=True; U.is_staff=True; U.set_password(sys.stdin.readline().strip()); U.save(); print('admin user ready, password set')" < $PWF
docker cp "$1" smechos-pulp:/tmp/pulp-init.py
docker exec -i smechos-pulp python3 /tmp/pulp-init.py < $PWF
docker exec smechos-pulp rm -f /tmp/pulp-init.py
