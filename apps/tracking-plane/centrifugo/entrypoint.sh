#!/bin/sh
# Generate the Centrifugo configuration from Fly secrets at boot. The token
# key matches the gateway signing key; the API key matches the broker's.
# Keep one private history entry to enable server-side publication version
# suppression. Do not enable recovery or client history access in this legacy
# token-based mode; direct connection authorization is a separate change.
set -eu
umask 077
url="${SAFEBUS_VALKEY_URL:?}"
case "$url" in
  redis://:*@valkey.internal:6379) ;;
  *) echo "invalid valkey address" >&2; exit 1 ;;
esac
# Centrifugo selects its config parser from the filename extension.
config_dir=$(mktemp -d /tmp/safebus-centrifugo.XXXXXX)
config="$config_dir/config.json"
cat > "$config" <<JSON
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
    "allow_history_for_client": false, "allow_history_for_subscriber": false,
    "allow_recovery": false, "force_recovery": false, "auto_cache_recover": false,
    "history_size": 1, "history_ttl": "120s", "history_meta_ttl": "600s"}},
  "log": {"level": "warn"}
}
JSON
exec env -u SAFEBUS_VALKEY_URL -u SAFEBUS_CENTRIFUGO_TOKEN_KEY -u SAFEBUS_CENTRIFUGO_API_KEY \
  centrifugo -c "$config"
