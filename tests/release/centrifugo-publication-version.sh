#!/usr/bin/env bash
# Credential-free protocol test against the pinned tracking-plane image.
# No cloud service, real GPS, guardian or production credentials.
set -euo pipefail

scope="safebus-ordering-$$"
image="$scope:local"
network="$scope-net"
cache="$scope-cache"
first="$scope-first"
second="$scope-second"

cleanup() {
  local status=$?
  if (( status != 0 )); then
    for node in "$first" "$second" "$cache"; do
      docker inspect --format '{{json .State}}' "$node" || true
      docker logs "$node" || true
    done
  fi
  docker rm -f "$first" "$second" "$cache" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  docker image rm "$image" >/dev/null 2>&1 || true
  exit "$status"
}
trap cleanup EXIT

docker network create "$network" >/dev/null
docker run -d --name "$cache" --network "$network" --network-alias valkey.internal \
  valkey/valkey:8.1.13-alpine valkey-server --requirepass fixture-cache-only --save "" --appendonly no >/dev/null
docker build --file apps/tracking-plane/centrifugo/Dockerfile --tag "$image" .
for node in "$first" "$second"; do
  docker run -d --name "$node" --network "$network" --publish 127.0.0.1:0:8000 \
    -e SAFEBUS_VALKEY_URL=redis://:fixture-cache-only@valkey.internal:6379 \
    -e SAFEBUS_CENTRIFUGO_TOKEN_KEY=fixture-only-not-a-production-signing-key \
    -e SAFEBUS_CENTRIFUGO_API_KEY=fixture-only-not-a-production-api-key \
    "$image" >/dev/null
done

first_address=$(docker port "$first" 8000/tcp)
second_address=$(docker port "$second" 8000/tcp)
test -n "$first_address" && test -n "$second_address"
FIRST="http://$first_address" SECOND="http://$second_address" python3 - <<'PY'
import json
import os
import time
import urllib.request
from urllib.error import URLError

first, second = os.environ["FIRST"], os.environ["SECOND"]
channel = "safebus-guardian-" + "a" * 64 + "-" + "b" * 32

def api(node, method, body):
    request = urllib.request.Request(
        node + "/api/" + method, json.dumps(body).encode(),
        {"Content-Type": "application/json", "X-API-Key": "fixture-only-not-a-production-api-key"},
    )
    with urllib.request.urlopen(request, timeout=5) as response:
        payload = json.load(response)
    assert not payload.get("error"), payload
    return payload["result"]

for node in (first, second):
    for attempt in range(60):
        try:
            api(node, "info", {})
            break
        # Docker can expose its port slightly before Centrifugo listens.
        # Retry only during the bounded readiness probe, never the assertions.
        except (URLError, ConnectionError, TimeoutError):
            if attempt == 59:
                raise
            time.sleep(0.5)

def publish(node, version, state):
    return api(node, "publish", {"channel": channel, "version": version, "data": {"state": state}})

def history(node):
    result = api(node, "history", {"channel": channel, "limit": 1})
    assert len(result["publications"]) == 1, result
    return result["offset"], result["publications"][0]["data"]["state"]

# Simulate the vulnerable crossing: older stage completes at a different
# broker after newer publication has already been accepted.
publish(second, 10, "newer")
latest = history(first)
assert latest[1] == "newer", latest
publish(first, 8, "older")
assert history(second) == latest, "older publish advanced stream or history"

# Equal-version fresh retransmission must not undo a coordinate-free update.
publish(first, 11, "nonfresh")
cleared = history(second)
assert cleared[0] == latest[0] + 1 and cleared[1] == "nonfresh", cleared
publish(second, 10, "resurrected")
assert history(first) == cleared, "same-version fresh payload resurrected"

publish(second, 12, "next-fix")
assert history(first) == (cleared[0] + 1, "next-fix")
print("Two-node Centrifugo publication version and one-entry history protocol passed.")
PY
