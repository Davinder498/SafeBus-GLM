#!/bin/sh
# Generate the Centrifugo configuration from Fly secrets at boot. The token
# key matches the gateway signing key; the API key matches the broker's.
set -eu
umask 077
url="${SAFEBUS_VALKEY_URL:?}"
case "$url" in
  redis://:*@valkey.internal:6379) ;;
  *) echo "invalid valkey address" >&2; exit 1 ;;
esac
cat > /centrifugo.json <<JSON
{
  "http_server": {"port": 8000},
  "client": {"token": {"hmac_secret_key": "${SAFEBUS_CENTRIFUGO_TOKEN_KEY:?}",
                       "issuer": "safebus-tracking-pilot",
                       "audience": "centrifugo-tracking-pilot"}, "channel_limit": 1},
  "websocket": {"disabled": true},
  "uni_http_stream": {"enabled": true},
  "health": {"enabled": true},
  "engine": {"type": "redis", "redis": {"address": "$url"}},
  "http_api": {"key": "${SAFEBUS_CENTRIFUGO_API_KEY:?}"},
  "channel": {"without_namespace": {"allow_subscribe_for_client": false,
    "allow_publish_for_client": false, "allow_publish_for_subscriber": false,
    "history_size": 0, "history_ttl": "0s"}},
  "log": {"level": "warn"}
}
JSON
exec env -u SAFEBUS_VALKEY_URL -u SAFEBUS_CENTRIFUGO_TOKEN_KEY -u SAFEBUS_CENTRIFUGO_API_KEY \
  centrifugo -c /centrifugo.json
