#!/usr/bin/env bash
# Runs inside a Sprite forked from the template. A fork starts with a copy of the template's
# disk, so it would answer as the template's T3 environment, trust its pairings and use its
# hold key and public host. This gives it its own:
#   - T3 identity: environment id, server secrets, auth database, pairings and links, thread
#     history and worktrees are removed; T3 makes new ones when it starts.
#   - hold key (front proxy, file sharing and pairing all check it) and one-time drop nonce.
#   - label (the name it shows under in T3) and PUBLIC_HOST in the front proxy service.
#   - the T3 project, registered again in the new database.
# Kept: installed tools, the project checkout and its dependencies, bundled home files, caches and
# the install log. The name is written last, so an interrupted run is done again from the start.
#   sprite-reidentify.sh <name> <public host> <label>
set -euo pipefail
name="$1"; host="$2"; label="$3"; lease_ram="${4:-}"; lease_cpus="${5:-}"
. "$HOME/.config/sprite-fleet/guest.env"
project="$HOME/$FLEET_PROJECT_DIR"
# Node: Sprites 1 ships it under /.sprite/languages, Sprites 2 through mise.
NODE_BIN="$(ls -d /.sprite/languages/node/nvm/versions/node/*/bin 2>/dev/null | tail -1 || true)"
[ -x "$NODE_BIN/node" ] || NODE_BIN="$(dirname "$(mise which node 2>/dev/null || command -v node)")"
# The front proxy: its own service on Sprites 1; on Sprites 2 the Sprite URL serves the "http" service.
FRONT=t3-front; timeout 10 sprite-env info 2>/dev/null | grep -q '"cluster_id"' && FRONT=http
SERVICE_PATH="$HOME/.local/bin:$NODE_BIN:/.sprite/bin:/usr/local/bin:/usr/bin:/bin"
export PATH="$SERVICE_PATH"

u="$HOME/.t3/userdata"
old_pid="$(jq -r '.pid // empty' "$u/server-runtime.json" 2>/dev/null || true)"
timeout 15 sprite-env services stop "$FRONT" >/dev/null 2>&1 || true
timeout 30 sprite-env services stop t3 >/dev/null 2>&1 || true
pkill -f "t3 serve --host 127.0.0.1 --port 8081" 2>/dev/null || true
if [[ "$old_pid" =~ ^[0-9]+$ ]]; then
  for _ in $(seq 1 25); do
    kill -0 "$old_pid" 2>/dev/null || break
    sleep 0.2
  done
fi

rm -rf "$u/environment-id" "$u/secrets" "$u"/server-owner.sqlite* "$u"/statev2.sqlite* "$u/relay-clients" \
  "$u/anonymous-id" "$u/server-runtime.json" "$u/attachments" "$u/provider-processes" "$u"/compacted-at* "$u/logs" \
  "$HOME/.t3/usage-host-id" "$HOME/.t3/worktrees"
git -C "$project" worktree prune 2>/dev/null || true
rm -f "$HOME/memguard.log"

(umask 077; openssl rand -hex 24 > "$HOME/.hold-key"; openssl rand -hex 24 > "$HOME/.oneshot-nonce")
printf '%s\n' "$label" > "$HOME/.t3-label"
if [ -n "$lease_cpus" ]; then
  [ "$(nproc)" = "$lease_cpus" ] || { echo "unexpected cpu count $(nproc), want $lease_cpus"; exit 1; }
fi

# The front proxy service carries the public host; recreate it with this Sprite's.
[ "$FRONT" = http ] || timeout 20 sprite-env services delete t3-front >/dev/null 2>&1 || true
timeout 30 sprite-env services start t3 >/dev/null 2>&1 || true
for _ in $(seq 1 240); do
  [ "$(curl -s -o /dev/null -w '%{http_code}' -m 3 http://127.0.0.1:8081/health)" = 200 ] && break
  sleep 0.25
done
timeout 20 sprite-env services create "$FRONT" --cmd "$NODE_BIN/node" --args "$HOME/t3-front.mjs" --dir "$HOME" \
  --needs t3 --http-port 8080 --env "HOME=$HOME,PATH=$SERVICE_PATH,PUBLIC_HOST=$host,TARGET_PORT=8081" >/dev/null 2>&1 || true
t3 project add --base-dir "$HOME/.t3" --title "$FLEET_PROJECT_TITLE" "$project" >/dev/null 2>&1 || true
for _ in $(seq 1 120); do
  [ "$(curl -s -o /dev/null -w '%{http_code}' -m 3 http://127.0.0.1:8080/health)" = 200 ] && break
  sleep 0.25
done
[ -s "$u/environment-id" ] || { echo "T3 made no environment id"; exit 1; }
printf '%s\n' "$name" > "$HOME/.sprite-name"
# The guard reads the lease name and capacity only at startup.
if [ -n "$lease_ram" ]; then
  # A fork can inherit the template's cold proxy. A worker only serves loopback.
  if timeout 20 sprite-env services list | grep -q '"dev-proxy"'; then
    timeout 20 sprite-env services delete dev-proxy >/dev/null
  fi
  printf '%s\n' "$lease_ram" > "$HOME/.lease-ram-gb"
  timeout 25 sprite-env services restart memguard >/dev/null 2>&1 || { echo "memory guard restart failed"; exit 1; }
fi
live_t3="$(jq -r '.serverVersion // empty' "$u/server-runtime.json" 2>/dev/null || true)"
cli_t3="$(t3 --version 2>/dev/null | sed -n 's/^t3 v//p' || true)"
if [ -n "$live_t3" ] && [ "$live_t3" = "$cli_t3" ]; then echo "t3version $live_t3"; fi
echo "environment $(cat "$u/environment-id")"
