#!/bin/sh
# Materialize Fly secrets into a private credential directory, then drop the
# secret environment variables before the service starts.
set -eu
dir="${SAFEBUS_CREDENTIALS_DIR:-/run/secrets}"
umask 077
mkdir -p "$dir"
printf '%s' "${SAFEBUS_GATEWAY_DSN:?}" > "$dir/tracking-dsn"
printf '%s' "${SAFEBUS_GATEWAY_SIGNING_KEY:?}" > "$dir/signing-key"
printf '%s' "${SAFEBUS_GATEWAY_DATABASE_CA_PEM:?}" > "$dir/database-ca.pem"
export CREDENTIALS_DIRECTORY="$dir"
exec env -u SAFEBUS_GATEWAY_DSN -u SAFEBUS_GATEWAY_SIGNING_KEY -u SAFEBUS_GATEWAY_DATABASE_CA_PEM \
  node src/index.mjs
