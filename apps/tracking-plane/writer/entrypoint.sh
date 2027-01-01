#!/bin/sh
# Materialize Fly secrets into a private credential directory, then drop the
# secret environment variables before the service starts. The Node process
# reads credentials only from CREDENTIALS_DIRECTORY, never from its environment.
set -eu
dir="${SAFEBUS_CREDENTIALS_DIR:-/run/secrets}"
umask 077
mkdir -p "$dir"
printf '%s' "${SAFEBUS_WRITER_DSN:?}" > "$dir/tracking-dsn"
printf '%s' "${SAFEBUS_WRITER_DATABASE_CA_PEM:?}" > "$dir/database-ca.pem"
export CREDENTIALS_DIRECTORY="$dir"
exec env -u SAFEBUS_WRITER_DSN -u SAFEBUS_WRITER_DATABASE_CA_PEM node src/index.mjs
