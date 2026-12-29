#!/usr/bin/env bash
# Dell-only protected integration. No automated production activation.
set -euo pipefail
umask 077
fail(){ echo "Dell QA halted: $*" >&2; exit 1; }
[[ $(id -u) == 0 && -n ${SUDO_USER:-} && "$SUDO_USER" != root ]] || fail "Run from your Ubuntu account using sudo."
[[ $# -ge 2 ]] || fail "Usage: host.sh prepare SHA | host.sh run SHA /absolute/private-credentials"
mode=$1 sha=$2
[[ $sha =~ ^[a-f0-9]{40}$ ]] || fail "Exact reviewed commit required."
[[ -S /var/run/docker.sock ]] || fail "Local Docker engine unavailable."
root=$(realpath "$(dirname "${BASH_SOURCE[0]}")/../../..")
dest="/opt/safebus-dell-qa-$sha"
config="$dest/apps/tracking-pipeline/dell-integration"
project=safebus-dell-real-qa
docker=(env -u DOCKER_HOST -u DOCKER_CONTEXT docker --host unix:///var/run/docker.sock)
codegroup=safebus-qa-code
linkgroup=safebus-qa-link
brokergrp=safebus-qa-broker
ingressgrp=safebus-qa-ingress
gateway=safebus-qa-gateway
relay=safebus-qa-relay
writer=safebus-qa-writer
# One QA run at a time; existing production and synthetic containers are untouched.
exec 9>/run/lock/safebus-dell-qa.lock
flock -n 9 || fail "Another Dell QA operation is running."
[[ -z $("${docker[@]}" ps -aq --filter "label=com.docker.compose.project=$project") ]] || fail "Existing QA containers; inspect before proceeding."
for dir in /run/safebus-pipeline /run/safebus-ingress /run/safebus-tracking-8092; do
  [[ ! -e $dir && ! -L $dir ]] || fail "Existing socket directory: $dir"
done
for unit in "$gateway" "$relay" "$writer"; do
  [[ $(systemctl show -p LoadState --value "$unit.service") == not-found ]] || fail "Existing service $unit"
done
ensure_group(){
  if getent group "$1" >/dev/null; then
    [[ $# == 1 || $(getent group "$1" | cut -d: -f3) == "$2" ]] || fail "Unexpected group ID for $1"
  elif [[ $# == 2 ]]; then
    ! getent group "$2" >/dev/null && ! getent passwd "$2" >/dev/null || fail "Reserved QA ID $2 is in use"
    groupadd --gid "$2" "$1"
  else groupadd --system "$1"; fi
}
ensure_user(){
  if getent passwd "$1" >/dev/null; then
    [[ $(id -gn "$1") == "$2" && $(id -u "$1") -lt 1000 && $(getent passwd "$1" | cut -d: -f7) == /usr/sbin/nologin ]] || fail "Unexpected service account $1"
  else useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin --gid "$2" "$1"; fi
}
common=(--quiet --collect -p NoNewPrivileges=yes -p ProtectSystem=strict -p ProtectHome=yes
  -p PrivateTmp=yes -p ProtectProc=invisible -p ProtectKernelTunables=yes -p ProtectKernelModules=yes
  -p ProtectControlGroups=yes -p 'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6'
  -p IPAddressDeny=any -p RuntimeMaxSec=1200 -p TimeoutStopSec=10 -p UMask=0077
  -p MemoryMax=512M -p TasksMax=128 -p LimitNOFILE=4096)
if [[ $mode == prepare && $# == 2 ]]; then
  [[ $root == /home/"$SUDO_USER"/* && ! -e $dest && ! -L $dest ]] || fail "Use a clean reviewed archive on the Ubuntu filesystem (not /mnt); destination must be new."
  [[ -d $root/node_modules && -f $root/pnpm-lock.yaml ]] || fail "Install reviewed dependencies as your normal user first."
  /usr/local/bin/node "$root/apps/tracking-pipeline/dell-integration/network-check.mjs"
  ensure_group "$codegroup"; ensure_group "$linkgroup"; ensure_group "$brokergrp" 10001; ensure_group "$ingressgrp" 10002
  ensure_user "$gateway" "$linkgroup"; ensure_user "$relay" "$linkgroup"; ensure_user "$writer" "$ingressgrp"
  # A fresh archive is required: no Git credentials, env files or customer data.
  [[ ! -e $root/.git && ! -e $root/.env && ! -e $root/.env.local ]] || fail "Use clean release archive only."
  mkdir -m 0700 "$dest"
  cp -a "$root/." "$dest/"
  chown -hR root:"$codegroup" "$dest"
  chmod -R g-w,o-rwx "$dest"
  chmod -R g+rX "$dest"
  printf '%s\n' "$sha" > "$dest/.dell-release-sha"
  chmod 0440 "$dest/.dell-release-sha"
  export QA_RUNTIME=$(mktemp -d /run/safebus-dell-build.XXXXXXXX)
  c=("${docker[@]}" compose --env-file /dev/null -p "$project" -f "$config/compose.yaml")
  probe_writer="safebus-qa-writer-check-$$"
  probe_gateway="safebus-qa-gateway-check-$$"
  prepare_cleanup(){
    status=$?
    trap - EXIT
    systemctl stop "$probe_writer.service" "$probe_gateway.service" 2>/dev/null || true
    if "${c[@]}" down; then
      rm -rf -- "$QA_RUNTIME" /run/safebus-pipeline /run/safebus-ingress /run/safebus-tracking-8092
    else status=1; fi
    exit "$status"
  }
  trap prepare_cleanup EXIT
  python3 "$config/configure.py" "$QA_RUNTIME"
  install -d -m 2750 -o 10001 -g "$brokergrp" /run/safebus-pipeline
  install -d -m 0750 -o "$writer" -g "$ingressgrp" /run/safebus-ingress
  # Reproduce systemd's actual per-unit credential mount and ACL before any
  # cloud activation. The fixture below is synthetic; IP networking is denied.
  install -d -m 0750 -o "$gateway" -g "$linkgroup" /run/safebus-tracking-8092
  /usr/local/bin/node --input-type=module -e '
    import {randomUUID} from "node:crypto";
    console.log(JSON.stringify({
      runId:randomUUID(),tenantId:randomUUID(),driverId:randomUUID(),
      guardianIds:[randomUUID()],topic:"safebus:bus:"+"a".repeat(64),
      trackingTokenSha256:"b".repeat(64),deviceCredentialSha256:"c".repeat(64),
      expiresAt:Math.floor(Date.now()/1000)+600
    }));
  ' > "$QA_RUNTIME/dummy-scope"
  chmod 0400 "$QA_RUNTIME/dummy-scope"
  scope_credential="LoadCredential=production-integration-scope.json:$QA_RUNTIME/dummy-scope"
  systemd-run "${common[@]}" --unit="$probe_gateway" \
    --uid="$gateway" --gid="$linkgroup" -p "SupplementaryGroups=$codegroup $brokergrp" \
    -p SocketBindDeny=any -p "$scope_credential" -p ReadWritePaths=/run/safebus-tracking-8092 \
    /usr/local/bin/node --input-type=module -e '
      const {loadIntegrationScope}=await import(process.argv[1]+"/services/tracking-integration/scope.mjs");
      const {privatePath}=await import(process.argv[1]+"/apps/tracking-fanout/private-link.mjs");
      await loadIntegrationScope(process.env.CREDENTIALS_DIRECTORY);
      await privatePath(8092,process.getuid());
      const {writeFile}=await import("node:fs/promises");
      await writeFile("/run/safebus-tracking-8092/probe-ready","ready",{flag:"wx",mode:0o600});
      setInterval(()=>{},1000);
    ' "$dest"
  gateway_ready=0
  for i in {1..20}; do
    systemctl is-active --quiet "$probe_gateway.service" || fail "Dummy gateway credential check failed; inspect its journal"
    if [[ -f /run/safebus-tracking-8092/probe-ready ]]; then gateway_ready=1; break; fi
    sleep 1
  done
  [[ $gateway_ready == 1 ]] || fail "Dummy gateway credential check did not finish"
  for other in "$writer" "$relay"; do
    if runuser -u "$other" -- test -r "/run/credentials/$probe_gateway.service/production-integration-scope.json"; then
      fail "Another QA identity can read gateway credential"
    fi
  done
  systemctl stop "$probe_gateway.service"
  rm -- /run/safebus-tracking-8092/probe-ready
  echo "Private gateway credential and socket directory: PASS"
  # Start the actual scoped writer with a dummy key and credential under the
  # same account and sandbox, with no permitted IP addresses or Docker peers.
  systemd-run "${common[@]}" --unit="$probe_writer" --uid="$writer" --gid="$ingressgrp" \
    -p "SupplementaryGroups=$codegroup" -p SocketBindDeny=any -p "$scope_credential" \
    -p ReadWritePaths=/run/safebus-ingress \
    --setenv=SAFEBUS_RECEIVER_TARGET=production --setenv=SAFEBUS_RECEIVER_API_INTEGRATION=1 \
    --setenv=SAFEBUS_RECEIVER_SUPABASE_URL=https://ckrkfylsyihwouvesypm.supabase.co \
    --setenv=SAFEBUS_RECEIVER_PUBLISHABLE_KEY=sb_publishable_dummy_no_cloud \
    /usr/local/bin/node "$dest/apps/tracking-receiver/production-integration.mjs"
  writer_ready=0
  for i in {1..20}; do
    systemctl is-active --quiet "$probe_writer.service" || fail "Dummy writer startup failed; inspect its journal"
    if [[ -S /run/safebus-ingress/writer.sock ]]; then writer_ready=1; break; fi
    sleep 1
  done
  [[ $writer_ready == 1 ]] || fail "Dummy writer socket unavailable"
  # The credential may have an ACL mask with group-read bits. Verify actual
  # access is denied to the other QA identities, not just a chmod assumption.
  # The mount may be private
  # to the unit; an absent path outside its namespace is also inaccessible.
  for other in "$gateway" "$relay"; do
    if runuser -u "$other" -- test -r "/run/credentials/$probe_writer.service/production-integration-scope.json"; then
      fail "Another QA identity can read writer credential"
    fi
  done
  systemctl stop "$probe_writer.service"
  [[ ! -e /run/safebus-ingress/writer.sock ]] || fail "Dummy writer socket did not close"
  echo "Scoped GPS writer credential and startup: PASS (cloud network denied)"
  "${c[@]}" run --rm --no-deps centrifugo checkconfig --strict -c /qa/centrifugo.json
  "${c[@]}" build snapshot-pilot gps-ingress-pilot
  "${c[@]}" up -d --no-build
  # Host-to-private-Docker bridge reachability, with no cloud writer/gateway
  # started and no production credentials anywhere in this stack.
  cent=$("${docker[@]}" inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$("${c[@]}" ps -q centrifugo)")
  ingress=$("${docker[@]}" inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$("${c[@]}" ps -q gps-ingress-pilot)")
  ready=0
  for i in {1..30}; do
    if [[ -S /run/safebus-pipeline/gateway.sock ]] && /usr/local/bin/node -e '
      Promise.all([fetch("http://"+process.argv[1]+":8000/health",{signal:AbortSignal.timeout(1000)}),
        fetch("http://"+process.argv[2]+":8088/",{signal:AbortSignal.timeout(1000)})])
        .then(([a,b])=>process.exit(a.ok&&b.status===404?0:1)).catch(()=>process.exit(1));
    ' "$cent" "$ingress"; then ready=1; break; fi
    sleep 1
  done
  [[ $ready == 1 ]] || fail "Private Docker endpoints cannot be reached from WSL; no cloud activation."
  "${c[@]}" down
  printf '%s\n' "$sha" > "$dest/.dell-ready"
  chmod 0440 "$dest/.dell-ready"
  echo "Dell host prepared. Dummy credential and writer startup checks passed; no production credentials loaded or cloud traffic sent."
  exit 0
fi
[[ $mode == run && $# == 3 && $root == "$dest" && -f $dest/.dell-release-sha && $(cat "$dest/.dell-release-sha") == "$sha" && -f $dest/.dell-ready && $(cat "$dest/.dell-ready") == "$sha" ]] || fail "Use the root-owned prepared release."
credentials=$(realpath "$3")
[[ $credentials == /home/"$SUDO_USER"/* && $(stat -c '%U %a' "$credentials") == "$SUDO_USER 700" ]] || fail "Require owner-only credentials on Ubuntu filesystem."
for file in release-sha tracking-dsn database-ca.pem publishable-key client-fixture.json production-integration-scope.json; do
  [[ -f $credentials/$file && ! -L $credentials/$file && $(stat -c '%U %a' "$credentials/$file") == "$SUDO_USER 400" ]] || fail "Invalid credential file $file"
done
[[ $(cat "$credentials/release-sha") == "$sha" ]] || fail "Activation artifact is for another SHA."
/usr/local/bin/node "$config/network-check.mjs"
# Derive the strict egress allow-list from the reviewed project and encrypted
# DSN. Only IPs returned for those hosts and this machine's DNS are allowed.
url=https://ckrkfylsyihwouvesypm.supabase.co
readarray -t allowed < <(python3 - "$credentials/tracking-dsn" <<'PY'
import ipaddress, socket, sys, urllib.parse
u=urllib.parse.urlsplit(open(sys.argv[1]).read().strip())
if not (u.hostname=='db.ckrkfylsyihwouvesypm.supabase.co' or u.hostname.endswith('.pooler.supabase.com')):
    raise SystemExit(1)
for host in ('ckrkfylsyihwouvesypm.supabase.co',u.hostname):
    for info in socket.getaddrinfo(host, None, type=socket.SOCK_STREAM):
        print(ipaddress.ip_address(info[4][0]))
for line in open('/etc/resolv.conf'):
    if line.startswith('nameserver '):
        print(ipaddress.ip_address(line.split()[1]))
print('READY')
PY
)
[[ ${allowed[-1]:-} == READY && ${#allowed[@]} -gt 2 ]] || fail "Cannot resolve cloud endpoints"
unset 'allowed[-1]'
allowlist="${allowed[*]}"
export QA_RUNTIME=$(mktemp -d /run/safebus-dell-run.XXXXXXXX)
resultdir=$(runuser -u "$SUDO_USER" -- mktemp -d /tmp/safebus-dell-client.XXXXXXXX)
c=("${docker[@]}" compose --env-file /dev/null -p "$project" -f "$config/compose.yaml")
child=''
cleanup(){
  status=$?
  trap - EXIT INT TERM
  if [[ -n $child ]]; then kill "$child" 2>/dev/null || true; wait "$child" 2>/dev/null || true; fi
  systemctl stop "$relay.service" "$gateway.service" "$writer.service" 2>/dev/null || true
  if "${c[@]}" down; then
    rm -rf -- "$QA_RUNTIME" /run/safebus-pipeline /run/safebus-ingress /run/safebus-tracking-8092 "$resultdir"
  else
    echo "QA container cleanup failed; do not remove unrelated resources." >&2
    status=1
  fi
  echo "Run protected retirement for the exact activation UUID now, even on failure."
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
python3 "$config/configure.py" "$QA_RUNTIME"
install -d -m 0750 -o "$gateway" -g "$linkgroup" /run/safebus-tracking-8092
install -d -m 2750 -o 10001 -g "$brokergrp" /run/safebus-pipeline
install -d -m 0750 -o "$writer" -g "$ingressgrp" /run/safebus-ingress
"${c[@]}" up -d --no-build

fenv=(--setenv=SAFEBUS_FANOUT_TARGET=production --setenv=SAFEBUS_FANOUT_CENTRIFUGO_PILOT=production-integration
  "--setenv=SAFEBUS_FANOUT_SUPABASE_URL=$url" --setenv=SAFEBUS_FANOUT_PORT=8092
  --setenv=SAFEBUS_FANOUT_MAX_CONNECTIONS=50)
key=$(cat "$credentials/publishable-key")
[[ $key == sb_publishable_* ]] || fail "Incorrect publishable key"
systemd-run "${common[@]}" --unit="$writer" --uid="$writer" --gid="$ingressgrp" \
  -p "SupplementaryGroups=$codegroup" -p "IPAddressAllow=$allowlist" -p SocketBindDeny=any \
  -p ReadWritePaths=/run/safebus-ingress -p "LoadCredential=production-integration-scope.json:$credentials/production-integration-scope.json" \
  --setenv=SAFEBUS_RECEIVER_TARGET=production --setenv=SAFEBUS_RECEIVER_API_INTEGRATION=1 \
  "--setenv=SAFEBUS_RECEIVER_SUPABASE_URL=$url" "--setenv=SAFEBUS_RECEIVER_PUBLISHABLE_KEY=$key" \
  /usr/local/bin/node "$dest/apps/tracking-receiver/production-integration.mjs"
systemd-run "${common[@]}" --unit="$gateway" --uid="$gateway" --gid="$linkgroup" \
  -p "SupplementaryGroups=$codegroup $brokergrp" -p "IPAddressAllow=$allowlist" -p SocketBindDeny=any \
  -p ReadWritePaths=/run/safebus-tracking-8092 \
  -p "LoadCredential=tracking-dsn:$credentials/tracking-dsn" -p "LoadCredential=database-ca.pem:$credentials/database-ca.pem" \
  -p "LoadCredential=production-integration-scope.json:$credentials/production-integration-scope.json" \
  -p "LoadCredential=centrifugo-signing-key:$QA_RUNTIME/signing-key" \
  "${fenv[@]}" --setenv=SAFEBUS_FANOUT_POOL_SIZE=2 "--setenv=SAFEBUS_FANOUT_PUBLISHABLE_KEY=$key" \
  "--setenv=SAFEBUS_FANOUT_DATABASE_CA=/run/credentials/$gateway.service/database-ca.pem" \
  /usr/local/bin/node "$dest/apps/tracking-fanout/index.mjs"
systemd-run "${common[@]}" --unit="$relay" --uid="$relay" --gid="$linkgroup" \
  -p "SupplementaryGroups=$codegroup" -p IPAddressAllow=127.0.0.1 -p SocketBindDeny=any -p SocketBindAllow=ipv4:tcp:8092 \
  "${fenv[@]}" "--setenv=SAFEBUS_FANOUT_GATEWAY_UID=$(id -u "$gateway")" \
  /usr/local/bin/node "$dest/apps/tracking-fanout/relay.mjs"
# Do not sign in any QA account if service launch has failed. Journals report
# fixed startup stages only, never the underlying provider/credential values.
services_ready=0
for i in {1..20}; do
  for unit in "$writer" "$gateway" "$relay"; do
    systemctl is-active --quiet "$unit.service" || fail "Startup failed: $unit (inspect its journal)"
  done
  if [[ -S /run/safebus-ingress/writer.sock && -S /run/safebus-tracking-8092/gateway.sock ]]; then
    services_ready=1; break
  fi
  sleep 1
done
[[ $services_ready == 1 ]] || fail "Private services did not become ready"
# Only the normal account gets the fixture; not Docker or any service user.
ip(){
  local id
  id=$("${c[@]}" ps -q "$1")
  [[ -n $id ]] || fail "Missing private container"
  "${docker[@]}" inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$id"
}
cent=$(ip centrifugo); ingress=$(ip gps-ingress-pilot)
# Root supervisor does not read the fixture or log credentials.
timeout --signal=TERM 900 runuser -u "$SUDO_USER" -g "$codegroup" -- \
  /usr/local/bin/node "$config/host.mjs" "$credentials/client-fixture.json" "http://$cent:8000" "http://$ingress:8088" "$resultdir/stop-gateway" &
child=$!
while kill -0 "$child" 2>/dev/null; do
  if [[ -f $resultdir/stop-gateway ]]; then systemctl stop "$gateway.service"; break; fi
  sleep 1
done
wait "$child"; child=''
