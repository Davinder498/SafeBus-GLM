#!/usr/bin/env bash
# Linux/WSL Docker only. This project is disposable, never joins existing networks.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
if [[ "$(id -u)" != 0 ]]; then
  echo "Run this synthetic test with sudo to create isolated socket ownership." >&2
  exit 1
fi
if [[ ! -S /var/run/docker.sock ]]; then
  echo "Local Docker engine socket is unavailable; no remote engine will be used." >&2
  exit 1
fi
umask 077
REHEARSAL_DIR="$(mktemp -d /tmp/safebus-rehearsal.XXXXXXXX)"
export REHEARSAL_DIR
project="safebus-test-$(basename "$REHEARSAL_DIR" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9-')"
compose=(env -u DOCKER_HOST -u DOCKER_CONTEXT docker --host unix:///var/run/docker.sock compose --env-file /dev/null -p "$project" -f compose.yaml)
cleanup() {
  local status=$?
  trap - EXIT
  if ! "${compose[@]}" down --volumes --remove-orphans; then
    echo "Synthetic cleanup failed: leave $REHEARSAL_DIR intact and stop only $project." >&2
    exit 1
  fi
  rm -rf -- "$REHEARSAL_DIR"
  exit "$status"
}
trap cleanup EXIT
python3 configure.py "$REHEARSAL_DIR"
# Preflight the actual, pinned Centrifugo image and settings before starting.
"${compose[@]}" run --rm --no-deps centrifugo checkconfig --strict -c /rehearsal/centrifugo.json
"${compose[@]}" up -d --build valkey centrifugo snapshot-pilot gps-ingress-pilot
# The test runner has no Supabase keys, real data, host ports or external network.
"${compose[@]}" run --rm --no-deps rehearsal
