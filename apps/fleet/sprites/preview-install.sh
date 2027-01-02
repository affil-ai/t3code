#!/usr/bin/env bash
# Guest side of both bundle installation and the in-place upgrade. No T3 restart.
set -euo pipefail
export PATH="$HOME/.local/bin:/.sprite/bin:$PATH"
bin="$HOME/.local/bin"
mode="${1:?check or install}"
preserve="${3:-}"
port=3401
services() { timeout 20 sprite-env services list | jq -e '.services | select(type == "object")'; }
state="$(services)"
has() { jq -e --arg name "$1" 'has($name)' <<<"$state" >/dev/null; }
check_idle() {
  local slot
  for slot in dev dev2 dev3; do
    if has "$slot"; then
      # An operator may explicitly retain legacy standalone Node scratch servers. Never
      # re-create them, modify their command, inspect their files or reuse their ports.
      if [[ "$preserve" = --preserve-scratch ]] && jq -e --arg slot "$slot" '
        .[$slot] as $s | ($s.process.cwd // $s.cwd) as $dir |
        ($dir | test("/[.]scratch/[a-zA-Z0-9_-]+$")) and
        ($s.process.argv[:2] == ["/bin/sh", "-lc"]) and
        ($s.process.argv[2] | test("^export PORT=340[123]; exec node [a-zA-Z0-9_./-]+[.]([cm]?js)$"))
      ' <<<"$state" >/dev/null; then
        [[ "$slot" != dev ]] || port=3411
        echo "preserving $slot" >&2
        continue
      fi
      echo "held: drain $slot with its owner first" >&2
      exit 1
    fi
  done
  if has dev-proxy; then
    node "$bin/dev-proxy.mjs" status | jq -e '.running == false and .dir == null' >/dev/null ||
      { echo "held: proxy selected or unavailable" >&2; exit 1; }
  fi
  if has devreaper; then
    jq -e --arg exe "$bin/sprite-devreaper" '.devreaper.process.argv[0] == $exe' <<<"$state" >/dev/null ||
      { echo "held: unknown devreaper" >&2; exit 1; }
  fi
}
# A routine bundle refresh can rotate tools and credentials while a previously
# migrated machine still has a selection or retained scratch services. Never stop them.
if [ "$mode" = bundle ]; then
  if has dev-proxy && ! (check_idle); then
    echo "keeping existing preview services; update separately once drained"
    exit 0
  fi
  mode=install
fi
check_idle
[ "$mode" != check ] || { echo "ready: no conflicting preview"; exit 0; }
[ "$mode" = install ]
src="${2:?source directory}"
node --check "$src/dev-proxy.mjs"
bash -n "$src/sprite-memguard.sh"
python3 -I "$src/app-preview" --help >/dev/null
mkdir -p "$bin"
for pair in app-preview:app-preview dev-proxy.mjs:dev-proxy.mjs sprite-memguard.sh:sprite-memguard; do
  dest="$bin/${pair#*:}"
  install -m 755 "$src/${pair%:*}" "$dest.new"
  mv -T "$dest.new" "$dest"
done
# Retire the old entry point before the final drain check. Never delete a dev service.
if [ -f "$bin/dev-url" ] && grep -q 'SLOTS=(dev dev2 dev3)' "$bin/dev-url"; then
  mv -T "$bin/dev-url" "$bin/dev-url.retired"
fi
state="$(services)"
check_idle
if has devreaper; then timeout 20 sprite-env services delete devreaper >/dev/null; fi
if has dev-proxy; then
  timeout 25 sprite-env services restart dev-proxy >/dev/null
else
  timeout 25 sprite-env services create dev-proxy --http-port "$port" --dir "$HOME" \
    --env "HOME=$HOME,PATH=$PATH,DEV_PROXY_PORT=$port" -- "$(command -v node)" "$bin/dev-proxy.mjs" serve >/dev/null
fi
if has memguard; then timeout 25 sprite-env services restart memguard >/dev/null; fi
