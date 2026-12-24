#!/usr/bin/env bash
# On a Sprite: run a dev server a person can open in their own browser, and print its link.
#
#   dev-url <folder>                      the fleet's project.dev command, in that app folder
#   dev-url <folder> -- <command...>      another server; it must listen on $PORT
#   dev-url list                          the dev servers running here and their links
#   dev-url stop <dev|dev2|dev3|all>      stop one
#
# The server runs as a Sprite service named dev, dev2 or dev3, so it outlives the turn that
# started it. Those three names were opened to the internet when the Sprite was set up (only
# something outside the Sprite can do that, and a name stays open across delete and recreate),
# so the link works without a Sprites login. Anyone with the link can open it: it serves the dev
# app with dev data. Three names is also the limit on dev servers here; an idle one is stopped
# after 30 minutes by the devreaper service, which frees its name.
set -uo pipefail
PATH="/.sprite/bin:$PATH"
SLOTS=(dev dev2 dev3)
FLEET_PROJECT_DEV=""; . "$HOME/.config/sprite-fleet/guest.env" 2>/dev/null
services() { curl -sS --unix-socket /.sprite/api.sock http://sprite.internal/services; }
field() { # <service> <key>
  services | python3 -I -c 'import json,sys
s=json.load(sys.stdin).get("services",{}).get(sys.argv[1])
print("" if s is None else (s.get(sys.argv[2]) or (s.get("process") or {}).get(sys.argv[2]) or ""))' "$1" "$2"
}
port_of() { case "$1" in dev) echo 3401 ;; dev2) echo 3402 ;; dev3) echo 3403 ;; esac; }

case "${1:-}" in
  list)
    for s in "${SLOTS[@]}"; do
      url="$(field "$s" public_url)"
      [ -n "$url" ] && echo "$s  $url  ($(field "$s" exposure))  $(field "$s" cwd)" || echo "$s  free"
    done
    exit 0 ;;
  stop)
    for s in "${SLOTS[@]}"; do
      if [ "${2:-}" = all ] || [ "${2:-}" = "$s" ]; then sprite-env services delete "$s" >/dev/null 2>&1 && echo "stopped $s"; fi
    done
    exit 0 ;;
  ""|-h|--help) sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
esac

dir="$(cd "$1" 2>/dev/null && pwd)" || { echo "dev-url: no such folder: $1" >&2; exit 2; }
shift
[ "${1:-}" = "--" ] && shift
# A server already running from this folder keeps its link.
slot=""
for s in "${SLOTS[@]}"; do [ "$(field "$s" cwd)" = "$dir" ] && slot="$s" && break; done
if [ -z "$slot" ]; then
  for s in "${SLOTS[@]}"; do [ -z "$(field "$s" public_url)" ] && slot="$s" && break; done
  [ -n "$slot" ] || { echo "dev-url: all three dev servers are in use. See 'dev-url list' and stop one with 'dev-url stop <name>'." >&2; exit 3; }
  port="$(port_of "$slot")"
  [ $# -gt 0 ] || [ -n "$FLEET_PROJECT_DEV" ] || { echo "dev-url: no default server is set; use dev-url <folder> -- <command...>" >&2; exit 2; }
  if [ $# -gt 0 ]; then cmd="export PORT=$port; exec $*"; else cmd="export PORT=$port; $FLEET_PROJECT_DEV"; fi
  sprite-env services create "$slot" --http-port "$port" --dir "$dir" -- /bin/sh -lc "$cmd" >/dev/null 2>&1 \
    || { echo "dev-url: could not start the $slot service" >&2; exit 4; }
fi
port="$(port_of "$slot")"
for _ in $(seq 1 60); do
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:$port/" 2>/dev/null)"
  [ "$code" != 000 ] && break
  sleep 3
done
url="$(field "$slot" public_url)"
exposure="$(field "$slot" exposure)"
[ "$code" = 000 ] && echo "dev-url: nothing answers on port $port yet; check 'sprite-env services logs $slot'" >&2
if [ "$exposure" != public ]; then
  echo "dev-url: $url needs a Sprites login ($exposure). Its name was not opened on this Sprite; ask the fleet operator to run sprite-dev-open for it." >&2
  exit 5
fi
echo "$url"
echo "Runs as service $slot on port $port, in $dir. Give the person this link with the page's path added. It is stopped after 30 minutes with no use; run dev-url again to bring it back at the same link."
