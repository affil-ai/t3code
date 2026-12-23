#!/usr/bin/env bash
# First step on a new Sprite, run inside it. Holds no secrets. Installs the nightly T3 server and
# starts it behind the front proxy (t3-front.mjs, beside this script), with an install service that
# waits for the setup bundle.
#   PUBLIC_HOST=<name>-<suffix>.sprites.app [LABEL=<name shown in T3>] bash sprite-base.sh
set -euo pipefail
: "${PUBLIC_HOST:?the public host name of the Sprite}"
[ -s "$HOME/t3-front.mjs" ] || { echo "t3-front.mjs is missing"; exit 1; }
T3_VERSION="nightly"
# Node: Sprites 1 ships it under /.sprite/languages, Sprites 2 through mise.
NODE_BIN="$(ls -d /.sprite/languages/node/nvm/versions/node/*/bin 2>/dev/null | tail -1 || true)"
[ -x "$NODE_BIN/node" ] || NODE_BIN="$(dirname "$(mise which node 2>/dev/null || command -v node)")"
# The front proxy: its own service on Sprites 1; on Sprites 2 the Sprite URL serves the "http" service.
FRONT=t3-front; timeout 10 sprite-env info 2>/dev/null | grep -q '"cluster_id"' && FRONT=http
SERVICE_PATH="$HOME/.local/bin:$NODE_BIN:/.sprite/bin:/usr/local/bin:/usr/bin:/bin"
export PATH="$SERVICE_PATH"

npm install --global --prefer-online --silent "t3@$T3_VERSION"
t3 --version >/dev/null

mkdir -p "$HOME/.t3/userdata" "$HOME/work"
[ -z "${LABEL:-}" ] || printf '%s\n' "$LABEL" > "$HOME/.t3-label"
[ -s "$HOME/.t3/userdata/settings.json" ] || echo '{ "linkedEnvironmentsEnabled": true }' > "$HOME/.t3/userdata/settings.json"

cat > "$HOME/t3-serve.sh" <<SH
#!/bin/bash
export PATH="$SERVICE_PATH"
# The name this machine shows under in T3. A Sprite's own name cannot be changed after it is
# created, so the readable name lives in ~/.t3-label.
if [ -s "\$HOME/.t3-label" ]; then export T3CODE_ENVIRONMENT_LABEL="\$(cat "\$HOME/.t3-label")"; fi
# Extra environment for T3 and its agents, such as tokens read from their files at start. They are
# never in the service definition.
if [ -s "\$HOME/.config/sprite-fleet/hooks/serve-env" ]; then . "\$HOME/.config/sprite-fleet/hooks/serve-env"; fi
exec t3 serve --host 127.0.0.1 --port 8081 --base-dir "\$HOME/.t3"
SH
chmod 700 "$HOME/t3-serve.sh"

cat > "$HOME/run-install.sh" <<'SH'
#!/bin/bash
# A Sprite service. Waits for the setup bundle, then runs the install until it has succeeded.
# A Sprite can restart itself under the package install's load; the service starts again with
# it and the install carries on from what is already on disk. It gives up after six starts.
cd "$HOME" || exit 1
while true; do
  if grep -q '^exit 0' install.log 2>/dev/null || grep -q '^gave up' install.log 2>/dev/null; then exec sleep infinity; fi
  [ -f .drop/bundle.tgz ] && break
  sleep 3
done
tries="$(cat .install-tries 2>/dev/null || echo 0)"
if [ "$tries" -ge 6 ]; then echo "gave up after $tries starts" >> install.log; exec sleep infinity; fi
echo $((tries + 1)) > .install-tries
tar -xzf .drop/bundle.tgz -C .drop ./sprite-install.sh
echo "$(date +%T) start $((tries + 1))" >> install.log
bash .drop/sprite-install.sh >> install.log 2>&1; echo "exit $?" >> install.log
exec sleep infinity
SH
chmod 700 "$HOME/run-install.sh"

(umask 077; openssl rand -hex 24 > "$HOME/.oneshot-nonce"; [ -s "$HOME/.hold-key" ] || openssl rand -hex 24 > "$HOME/.hold-key")
sprite-env services delete install >/dev/null 2>&1 || true
[ "$FRONT" = http ] || sprite-env services delete t3-front >/dev/null 2>&1 || true
sprite-env services delete t3 >/dev/null 2>&1 || true
timeout 20 sprite-env services create t3 --cmd "$HOME/t3-serve.sh" --dir "$HOME" \
  --env "HOME=$HOME,PATH=$SERVICE_PATH" >/dev/null 2>&1 || true
timeout 20 sprite-env services create "$FRONT" --cmd "$NODE_BIN/node" --args "$HOME/t3-front.mjs" --dir "$HOME" \
  --needs t3 --http-port 8080 --env "HOME=$HOME,PATH=$SERVICE_PATH,PUBLIC_HOST=$PUBLIC_HOST,TARGET_PORT=8081" >/dev/null 2>&1 || true
timeout 20 sprite-env services create install --cmd "$HOME/run-install.sh" --dir "$HOME" \
  --env "HOME=$HOME,PATH=$SERVICE_PATH" >/dev/null 2>&1 || true
for _ in $(seq 1 30); do
  [ "$(curl -s -o /dev/null -w '%{http_code}' -m 3 http://127.0.0.1:8080/health)" = 200 ] && break
  sleep 1
done
