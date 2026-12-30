#!/usr/bin/env bash
# Install the reviewed real-client deployment. No QA identities or fixtures.
set -euo pipefail
umask 077
fail(){ echo "Dell live deployment stopped: $*" >&2; exit 1; }
[[ $(id -u) == 0 && -n ${SUDO_USER:-} && "$SUDO_USER" != root ]] || fail "Run with sudo from your Ubuntu account."
[[ $# -ge 2 && $2 =~ ^[a-f0-9]{40}$ ]] || fail "Usage: host.sh prepare SHA | activate SHA /absolute/private-credentials | stop SHA"
mode=$1 sha=$2
root=$(realpath "$(dirname "${BASH_SOURCE[0]}")/../../..")
dest=/opt/safebus-dell-live
etc=/etc/safebus-dell-live
config="$dest/apps/tracking-pipeline/dell-operational"
target=safebus-dell-live.target
docker=(env -u DOCKER_HOST -u DOCKER_CONTEXT docker --host unix:///var/run/docker.sock)
exec 9>/run/lock/safebus-dell-live.lock
flock -n 9 || fail "Another live deployment is running."
[[ -S /var/run/docker.sock ]] || fail "Local Docker engine unavailable."
units=(safebus-dell-live-broker.service safebus-dell-live-gateway.service safebus-dell-live-relay.service safebus-dell-live-edge.service "$target")
group(){
  getent group "$1" >/dev/null || groupadd --system "$1"
}
user(){
  getent passwd "$1" >/dev/null || useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin --gid "$2" "$1"
  [[ $(id -gn "$1") == "$2" && $(id -u "$1") -lt 1000 && $(getent passwd "$1" | cut -d: -f7) == /usr/sbin/nologin ]] || fail "Unexpected service identity $1"
}
no_qa(){
  [[ -z $("${docker[@]}" ps -aq --filter label=com.docker.compose.project=safebus-dell-real-qa) ]] || fail "QA stack still present."
  for u in safebus-qa-gateway safebus-qa-writer safebus-qa-relay; do
    ! systemctl is-active --quiet "$u.service" || fail "QA still running."
  done
}
if [[ $mode == prepare && $# == 2 ]]; then
  [[ $root == /home/"$SUDO_USER"/* && ! -e $dest && ! -L $dest && ! -e $etc && ! -L $etc ]] || fail "Use a clean reviewed Ubuntu archive and a new destination."
  [[ -d $root/node_modules && -f $root/pnpm-lock.yaml && ! -e $root/.git && ! -e $root/.env && ! -e $root/.env.local ]] || fail "Install reviewed dependencies in the clean archive."
  no_qa
  [[ ! -e /run/safebus-pipeline && ! -e /run/safebus-tracking-8092 ]] || fail "Existing tracking sockets."
  for u in "${units[@]}"; do [[ $(systemctl show -p LoadState --value "$u") == not-found ]] || fail "Existing live unit $u"; done
  /usr/local/bin/node "$root/apps/tracking-pipeline/dell-integration/network-check.mjs"
  group safebus-live-code; group safebus-live-link
  if ! getent group safebus-qa-broker >/dev/null; then
    ! getent group 10001 >/dev/null && ! getent passwd 10001 >/dev/null || fail "Broker ID is reserved."
    groupadd --gid 10001 safebus-qa-broker
  fi
  [[ $(getent group safebus-qa-broker | cut -d: -f3) == 10001 ]] || fail "Unexpected broker group."
  user safebus-live-gateway safebus-live-link
  user safebus-live-relay safebus-live-link
  user safebus-live-edge safebus-live-code
  mkdir -m 0700 "$dest" "$etc" "$etc/broker" "$etc/credentials"
  cp -a "$root/." "$dest/"
  chown -hR root:safebus-live-code "$dest"
  chmod -R g-w,o-rwx "$dest"
  chmod -R g+rX "$dest"
  python3 "$dest/apps/tracking-pipeline/dell-integration/configure.py" "$etc/broker"
  export TRACKING_RUNTIME="$etc/broker"
  c=("${docker[@]}" compose --env-file /dev/null -p safebus-dell-live -f "$config/compose.yaml")
  "${c[@]}" run --rm --no-deps centrifugo checkconfig --strict -c /qa/centrifugo.json
  "${c[@]}" build snapshot-pilot
  "${c[@]}" down
  cat > "$etc/tracking.env" <<'ENV'
SAFEBUS_FANOUT_TARGET=production
SAFEBUS_FANOUT_CENTRIFUGO_DELIVERY=reviewed-dell
SAFEBUS_FANOUT_SUPABASE_URL=https://ckrkfylsyihwouvesypm.supabase.co
SAFEBUS_FANOUT_PORT=8092
SAFEBUS_FANOUT_MAX_CONNECTIONS=512
ENV
  printf 'SAFEBUS_FANOUT_GATEWAY_UID=%s\n' "$(id -u safebus-live-gateway)" > "$etc/relay.env"
  for u in "${units[@]}"; do install -m 0644 "$config/$u" "/etc/systemd/system/$u"; done
  systemctl daemon-reload
  printf '%s\n' "$sha" > "$etc/release-sha"
  echo "Dell live services installed and built. No cloud login loaded; services remain stopped."
  exit 0
fi
[[ $root == "$dest" && -f $etc/release-sha && $(cat "$etc/release-sha") == "$sha" ]] || fail "Use exact root-owned prepared release."
if [[ $mode == stop && $# == 2 ]]; then
  systemctl disable --now "$target"
  echo "Dell tracking stopped. Retire the matching login through the protected release."
  exit 0
fi
[[ $mode == activate && $# == 3 ]] || fail "Unknown operation."
no_qa
! systemctl is-active --quiet "$target" || fail "Stop the live target before credential replacement."
credentials=$(realpath "$3")
[[ $credentials == /home/"$SUDO_USER"/* && $(stat -c '%U %a' "$credentials") == "$SUDO_USER 700" ]] || fail "Use private Ubuntu credentials."
for file in release-sha tracking-dsn database-ca.pem publishable-key tracking-expiry; do
  [[ -f $credentials/$file && ! -L $credentials/$file && $(stat -c '%U %a' "$credentials/$file") == "$SUDO_USER 400" ]] || fail "Invalid credential file $file"
done
[[ $(cat "$credentials/release-sha") == "$sha" ]] || fail "Credentials for another release."
expiry=$(cat "$credentials/tracking-expiry")
[[ $expiry =~ ^[0-9]{10}$ && $expiry -gt $(date +%s) && $expiry -le $(($(date +%s)+2592000)) ]] || fail "Invalid login expiry."
key=$(cat "$credentials/publishable-key")
[[ $key =~ ^sb_publishable_[A-Za-z0-9_-]+$ ]] || fail "Incorrect publishable key."
# Resolve only the approved database and Auth hosts and local DNS resolver.
readarray -t allowed < <(python3 - "$credentials/tracking-dsn" <<'PY'
import ipaddress, socket, sys, urllib.parse
u=urllib.parse.urlsplit(open(sys.argv[1]).read().strip())
p='ckrkfylsyihwouvesypm'
if not ((u.hostname=='db.'+p+'.supabase.co' and u.username=='safebus_tracking_fanout')
        or (u.hostname.endswith('.pooler.supabase.com') and u.username=='safebus_tracking_fanout.'+p)):
    raise SystemExit(1)
if u.scheme not in ('postgres','postgresql') or u.port not in (None,5432) or u.path!='/postgres' or not u.password or u.query or u.fragment:
    raise SystemExit(1)
for host in (p+'.supabase.co',u.hostname):
    for info in socket.getaddrinfo(host,None,type=socket.SOCK_STREAM):
        print(ipaddress.ip_address(info[4][0]))
for line in open('/etc/resolv.conf'):
    if line.startswith('nameserver '):
        print(ipaddress.ip_address(line.split()[1]))
print('READY')
PY
)
[[ ${allowed[-1]:-} == READY && ${#allowed[@]} -gt 2 ]] || fail "Cloud DNS resolution failed."
unset 'allowed[-1]'
for file in tracking-dsn database-ca.pem tracking-expiry; do install -m 0400 "$credentials/$file" "$etc/credentials/$file"; done
printf 'SAFEBUS_FANOUT_PUBLISHABLE_KEY=%s\nSAFEBUS_FANOUT_POOL_SIZE=2\n' "$key" > "$etc/gateway.env"
drop=/etc/systemd/system/safebus-dell-live-gateway.service.d
install -d -m 0755 "$drop"
printf '[Service]\nIPAddressAllow=%s\n' "${allowed[*]}" > "$drop/egress.conf"
chmod 0644 "$drop/egress.conf"
systemctl daemon-reload
# Activate the actual services, not a temporary rehearsal.
if ! systemctl start "$target"; then systemctl stop "$target" || true; fail "Service startup failed; inspect live journal and retire the lease."; fi
for i in {1..45}; do
  if curl -fsS --max-time 3 http://127.0.0.1:8093/tracking/healthz >/dev/null; then
    systemctl enable "$target"
    echo "Dell tracking connected to live Supabase; local tracking origin is ready at 127.0.0.1:8093."
    echo "Public TLS ingress and application release must still be configured."
    exit 0
  fi
  sleep 1
done
systemctl stop "$target" || true
fail "Live origin did not become ready. Inspect the live journal and retire the exact lease."
