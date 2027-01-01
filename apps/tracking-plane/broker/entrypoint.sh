#!/bin/sh
# Materialize the reviewed pipeline configuration from Fly secrets, then drop
# the secret environment variables before the broker starts.
set -eu
umask 077
mkdir -p /run/secrets
printf '{"valkey_address":"%s","centrifugo_api_key":"%s","centrifugo_address":"%s"}' \
  "${SAFEBUS_VALKEY_URL:?}" "${SAFEBUS_CENTRIFUGO_API_KEY:?}" \
  "${SAFEBUS_CENTRIFUGO_ADDRESS:-http://centrifugo.internal:8000/api/publish}" \
  > /run/secrets/pipeline.json
chmod 400 /run/secrets/pipeline.json
exec env -u SAFEBUS_VALKEY_URL -u SAFEBUS_CENTRIFUGO_API_KEY -u SAFEBUS_CENTRIFUGO_ADDRESS /broker
