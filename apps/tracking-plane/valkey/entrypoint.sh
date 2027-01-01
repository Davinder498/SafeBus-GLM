#!/bin/sh
# Ephemeral cache: no persistence, bounded memory, evictions rejected.
set -eu
umask 077
password="${SAFEBUS_VALKEY_PASSWORD:?}"
[ "${#password}" -ge 64 ] || { echo "weak valkey password" >&2; exit 1; }
cat > /valkey.conf <<CONF
bind 0.0.0.0
protected-mode yes
port 6379
requirepass $password
save ""
appendonly no
maxmemory 384mb
maxmemory-policy noeviction
CONF
exec env -u SAFEBUS_VALKEY_PASSWORD valkey-server /valkey.conf
