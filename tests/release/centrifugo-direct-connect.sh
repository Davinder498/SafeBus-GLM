#!/usr/bin/env bash
# Actual pinned Centrifugo transport test. All credentials/data are synthetic.
# The existing deployment config is intentionally unchanged until durable
# authorization epochs and broker revocation fencing are integrated.
set -euo pipefail
scope="safebus-direct-connect-$$"
network="$scope-net"
proxy="$scope-proxy"
node="$scope-node"
fixture_dir=$(mktemp -d)
cleanup() {
  local status=$?
  if (( status != 0 )); then
    for container in "$node" "$proxy"; do
      docker inspect --format '{{json .State}}' "$container" || true
      docker logs "$container" || true
    done
  fi
  docker rm -f "$node" "$proxy" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  rm -f "$fixture_dir/config.json"
  rmdir "$fixture_dir"
  exit "$status"
}
trap cleanup EXIT

# Direct mode has no JWT verifier key or public admin/API endpoint. The static
# backend credential is never in either forwarded-header allowlist.
cat > "$fixture_dir/config.json" <<'JSON'
{
  "http_server": {"port": 8000, "internal_port": "9001"},
  "client": {
    "allowed_origins": ["https://safebus.kids"],
    "channel_limit": 1,
    "proxy": {
      "connect": {
        "enabled": true,
        "endpoint": "http://control.internal:9000/centrifugo/connect",
        "timeout": "3s",
        "http_headers": ["Authorization"],
        "http": {"static_headers": {"X-SafeBus-Proxy-Key": "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"}}
      }
    }
  },
  "websocket": {"disabled": true},
  "uni_http_stream": {"enabled": true, "max_request_body_size": 8192},
  "http_api": {"key": "fixture-only-not-a-production-api-key"},
  "channel": {"without_namespace": {
    "allow_subscribe_for_client": false,
    "allow_publish_for_client": false,
    "allow_publish_for_subscriber": false,
    "allow_history_for_client": false,
    "allow_history_for_subscriber": false,
    "allow_recovery": false,
    "history_size": 0
  }},
  "log": {"level": "warn"}
}
JSON
chmod 644 "$fixture_dir/config.json"
image=$(awk '/^FROM centrifugo\/centrifugo:/ {print $2; exit}' apps/tracking-plane/centrifugo/Dockerfile)
test "$image" = centrifugo/centrifugo:v6.10.6

# Exercise the same module on the Node 24 runtime used by the gateway.
docker run --rm --network none \
  --mount "type=bind,src=$PWD/apps/tracking-plane/gateway/src,dst=/app,readonly" \
  node:24-slim node --test /app/direct-connect.test.mjs

docker network create "$network" >/dev/null
docker run -d --name "$proxy" --network "$network" --network-alias control.internal \
  --publish 127.0.0.1:0:9000 \
  --mount "type=bind,src=$PWD/apps/tracking-plane/gateway/src/direct-connect.mjs,dst=/fixture/direct-connect.mjs,readonly" \
  --mount "type=bind,src=$PWD/tests/release/direct-connect-fixture.mjs,dst=/fixture/direct-connect-fixture.mjs,readonly" \
  node:24-slim node /fixture/direct-connect-fixture.mjs >/dev/null
docker run -d --name "$node" --network "$network" \
  --publish 127.0.0.1:0:8000 --publish 127.0.0.1:0:9001 \
  --mount "type=bind,src=$fixture_dir/config.json,dst=/fixture-config.json,readonly" \
  --entrypoint centrifugo "$image" -c /fixture-config.json >/dev/null

external=$(docker port "$node" 8000/tcp)
internal=$(docker port "$node" 9001/tcp)
control=$(docker port "$proxy" 9000/tcp)
EXTERNAL="http://$external" INTERNAL="http://$internal" CONTROL="http://$control" python3 - <<'PY'
import base64
import hashlib
import hmac
import json
import os
import time
import urllib.request
from urllib.error import HTTPError, URLError

external, internal, control = (os.environ[x] for x in ("EXTERNAL", "INTERNAL", "CONTROL"))
topic = "safebus:bus:" + "a" * 64
other = "safebus:bus:" + "b" * 64
channel = "safebus-guardian-" + "a" * 64 + "-" + "c" * 32
api_key = "fixture-only-not-a-production-api-key"

def post(base, path, body, headers=None):
    return urllib.request.urlopen(urllib.request.Request(
        base + path, json.dumps(body).encode(),
        {"Content-Type": "application/json", **(headers or {})}
    ), timeout=5)

def api(base, method, body):
    with post(base, "/api/" + method, body, {"X-API-Key": api_key}) as response:
        payload = json.load(response)
    assert not payload.get("error"), payload
    return payload["result"]

# Wait for both containers to be ready without making any authorization checks.
for attempt in range(60):
    try:
        api(internal, "info", {})
        try:
            with post(control, "/centrifugo/connect", {}):
                raise AssertionError("private endpoint should reject no service key")
        except HTTPError as error:
            assert error.code == 403, error
        break
    except (URLError, ConnectionError, TimeoutError):
        if attempt == 59:
            raise
        time.sleep(0.5)

def connect(body=None, bearer="Bearer fixture.jwt.signature", origin="https://safebus.kids", extras=None):
    headers = {"Origin": origin, **(extras or {})}
    if bearer is not None:
        headers["Authorization"] = bearer
    with post(external, "/connection/uni_http_stream",
              body if body is not None else {"data": {"topic": topic}}, headers) as response:
        line = response.readline()
        assert line, "connection ended without a protocol frame"
        return json.loads(line)

def denied(**kwargs):
    try:
        frame = connect(**kwargs)
    except HTTPError as error:
        assert error.code in (400, 401, 403), error
        return
    assert "connect" not in frame and "disconnect" in frame, frame

# A direct tokenless client gets only the scope assigned by the real adapter.
frame = connect()
assert set(frame["connect"]["subs"]) == {channel}, frame
denied(bearer=None)
denied(bearer="Bearer invalid.jwt.signature")
denied(body={"data": {"topic": other}})
denied(origin="https://untrusted.invalid")

# Client-requested recovery/subscription data cannot expand the authorized set.
try:
    frame = connect(body={"data": {"topic": topic}, "subs": {"unauthorized": {"recover": True}}})
    if "connect" in frame:
        assert set(frame["connect"]["subs"]) == {channel}, frame
    else:
        assert "disconnect" in frame, frame
except HTTPError as error:
    assert error.code in (400, 401, 403), error

# A formerly valid legacy JWT must not bypass the tokenless proxy.
def b64(value):
    return base64.urlsafe_b64encode(value).decode().rstrip("=")
header = b64(b'{"alg":"HS256","typ":"JWT"}')
payload = b64(json.dumps({"sub":"legacy", "iss":"safebus-tracking-pilot",
                         "aud":"centrifugo-tracking-pilot","exp":int(time.time())+300,
                         "channels":[channel]}).encode())
signature = b64(hmac.new(b"fixture-only-not-a-production-signing-key",
                         (header+"."+payload).encode(), hashlib.sha256).digest())
denied(body={"token": header+"."+payload+"."+signature, "data":{"topic":topic}})

# Public HTTP API is absent even when a caller supplies the private test key.
try:
    api(external, "info", {})
    raise AssertionError("admin API exposed on client port")
except HTTPError as error:
    assert error.code == 404, error

# Deliberately try to override the service credential using client headers.
# The trusted static header is authoritative because it is not forwarded.
frame = connect(extras={"X-SafeBus-Proxy-Key":"f"*64})
assert set(frame["connect"]["subs"]) == {channel}, frame
with post(control, "/fixture/revoke", {}) as response:
    assert response.status == 204
denied()
print("Pinned Centrifugo direct connect, origin, token bypass, private API, and fresh reconnect denial passed.")
PY
