#!/bin/bash
# The only service on a blank preview machine. No checkout, login or fleet bootstrap.
set -euo pipefail
umask 077
cd "$HOME"
if [[ "$1" == init ]]; then
  shift
  digest=$1
  shift
  cat preview-part-* | base64 -d > preview.tar.gz
  echo "$digest  preview.tar.gz" | sha256sum -c - >/dev/null
  mkdir source
  tar --no-same-owner -xzf preview.tar.gz -C source
  rm preview-part-* preview.tar.gz
  node_dir=$(dirname "$(mise which node 2>/dev/null || command -v node)")
  printf '%s\n' "$@" > preview-settings
  timeout 20 sprite-env services create http --cmd "$HOME/preview-service.sh" --args serve \
    --http-port 8080 --dir "$HOME" --env "HOME=$HOME,PATH=$HOME/.local/bin:$node_dir:/.sprite/bin:/usr/local/bin:/usr/bin:/bin"
  echo started
  exit
fi

[[ "$1" == serve ]]
mapfile -t settings < preview-settings
app=${settings[0]}
cd source
if [[ -e ../failed ]]; then exit 1; fi
if [[ ! -e ../installed ]]; then
  trap 'touch "$HOME/failed"' ERR
  pnpm_version=$(node -p 'require("./package.json").packageManager')
  [[ "$pnpm_version" =~ ^pnpm@[0-9]+\.[0-9]+\.[0-9]+$ ]]
  npm install --prefix "$HOME/tools" --no-audit --no-fund --ignore-scripts "$pnpm_version"
  CI=true "$HOME/tools/node_modules/.bin/pnpm" --filter "{./$app}..." install \
    --frozen-lockfile --ignore-scripts --child-concurrency=2 --network-concurrency=12
  touch ../installed
  trap - ERR
fi
cd "$app"
exec env -i HOME="$HOME" PATH="$PATH" NODE_ENV=development NEXT_TELEMETRY_DISABLED=1 \
  SKIP_ENV_VALIDATION=1 "${settings[@]:1}" \
  ./node_modules/.bin/next dev --turbopack --hostname 0.0.0.0 --port 8080
