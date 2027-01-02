#!/usr/bin/env bash
# Runs inside a Sprite. Checks what T3 threads here need and prints one line per item: "ok <item>:
# <detail>" or "FAIL <item>: <detail>". Exits 1 when any item failed.
#   sprite-verify.sh <public host> <label> [quick|deep]
# The guest hook verify adds the deployment's own checks in the same format, with the same arguments.
host="${1:?public host}"; label="${2:?label}"; mode="${3:-quick}"
# Node: Sprites 1 ships it under /.sprite/languages, Sprites 2 through mise.
NODE_BIN="$(ls -d /.sprite/languages/node/nvm/versions/node/*/bin 2>/dev/null | tail -1 || true)"
[ -x "$NODE_BIN/node" ] || NODE_BIN="$(dirname "$(mise which node 2>/dev/null || command -v node)")"
# The front proxy: its own service on Sprites 1; on Sprites 2 the Sprite URL serves the "http" service.
FRONT=t3-front; timeout 10 sprite-env info 2>/dev/null | grep -q '"cluster_id"' && FRONT=http
export PATH="$HOME/.local/bin:$NODE_BIN:/.sprite/bin:/usr/local/bin:/usr/bin:/bin"
fleet="$HOME/.config/sprite-fleet"
failed=0
ok() { echo "ok $1: $2"; }
bad() { echo "FAIL $1: $2"; failed=1; }
check() { local item="$1" detail="$2"; shift 2; if "$@" >/dev/null 2>&1; then ok "$item" "$detail"; else bad "$item" "$detail"; fi; }
http_code() { curl -s -o /dev/null -w '%{http_code}' -m 10 "$1"; }
services="$(timeout 20 sprite-env services list 2>/dev/null)"
# One service's state, from either backend's listing: Sprites 1 reports it; Sprites 2 has only the
# definition, so a service counts as running when its process is alive.
svc() { printf '%s' "$services" | python3 -I -c '
import json,sys,subprocess
d=json.load(sys.stdin); n=sys.argv[1]
if isinstance(d,list):
    s={x["name"]:x for x in d}.get(n); print(s["state"]["status"] if s else "missing"); sys.exit()
s=d.get("services",{}).get(n)
if not s or not s.get("process"): print("missing"); sys.exit()
argv=s["process"].get("argv") or []
alive=subprocess.run(["pgrep","-f","--"," ".join(argv)[-60:]],capture_output=True).returncode==0
print("running" if alive and s.get("desired_state")=="running" else "stopped")' "$1" 2>/dev/null; }
front_host() { printf '%s' "$services" | python3 -I -c '
import json,sys
d=json.load(sys.stdin)
if isinstance(d,list): print({x["name"]:x for x in d}.get("t3-front",{}).get("env",{}).get("PUBLIC_HOST",""))
else: print(((d.get("services",{}).get("http") or {}).get("process") or {}).get("env",{}).get("PUBLIC_HOST",""))' 2>/dev/null; }

names=(t3 "$FRONT" memguard autosync)
if [ "$FRONT" = http ] && [[ "$(cat "$HOME/.sprite-name")" != v2-release-* ]]; then
  names+=(dev-proxy)
  check "app-preview" "command installed" test -x "$HOME/.local/bin/app-preview"
fi
for s in "${names[@]}"; do
  st="$(svc "$s")"
  # t3-serve.sh hands over to `t3 serve`, so on Sprites 2 its definition's argv is not the live
  # process: a defined t3 service whose server answers is running.
  if [ "$s" = t3 ] && [ "$st" = stopped ] && [ "$(http_code http://127.0.0.1:8081/health)" = 200 ]; then st=running; fi
  [ "$st" = running ] && ok "service $s" running || bad "service $s" "${st:-unknown}"
done
code="$(http_code http://127.0.0.1:8081/health)"
[ "$code" = 200 ] && ok "t3 server" "answers on 8081" || bad "t3 server" "http $code on 8081"
code="$(http_code http://127.0.0.1:8080/health)"
[ "$code" = 200 ] && ok "front proxy" "answers on 8080" || bad "front proxy" "http $code on 8080"
fh="$(front_host)"; [ "$fh" = "$host" ] && ok "front host" "$fh" || bad "front host" "PUBLIC_HOST is '$fh', want '$host'"
have="$(cat "$HOME/.t3-label" 2>/dev/null)"
[ "$have" = "$label" ] && ok label "$label" || bad label "is '$have', want '$label'"
[ -s "$HOME/.hold-key" ] && ok "hold key" present || bad "hold key" missing
env_id="$(cat "$HOME/.t3/userdata/environment-id" 2>/dev/null)"
[ -n "$env_id" ] && ok "t3 environment" "$env_id" || bad "t3 environment" "no environment id yet"
t3v="$(t3 --version 2>/dev/null)"
runtime="$HOME/.t3/userdata/server-runtime.json"
version="$(jq -er '.serverVersion' "$runtime" 2>/dev/null)"
pid="$(jq -er '.pid' "$runtime" 2>/dev/null)"
if [[ -n "$version" && "$t3v" == "t3 v$version" && "$(readlink "/proc/$pid/exe")" == "$HOME/.t3/runtime/versions/$version/t3" ]] &&
   ss -H -ltnp 'sport = :8081' | grep -Fq "pid=$pid,"; then
  ok "t3 version" "$t3v (live)"
else
  bad "t3 version" "CLI $t3v, runtime $version, check the live listener"
fi

FLEET_PROJECT_DIR=""
if . "$fleet/guest.env" 2>/dev/null && [ -n "$FLEET_PROJECT_DIR" ]; then
  project="$HOME/$FLEET_PROJECT_DIR"
  branch="$(git -C "$project" symbolic-ref --quiet --short HEAD 2>/dev/null)"
  [ "$branch" = "$FLEET_PROJECT_BRANCH" ] && ok "project checkout" "on $branch" || bad "project checkout" "branch '${branch:-none}', want '$FLEET_PROJECT_BRANCH'"
else bad "guest settings" "missing; run sprite-new again"; fi
check "memguard" "script installed" test -x "$HOME/.local/bin/sprite-memguard"
free_gb="$(df -BG --output=avail "$HOME" | tail -1 | tr -dc 0-9)"
[ "${free_gb:-0}" -ge 10 ] && ok disk "${free_gb} GB free" || bad disk "${free_gb} GB free"
ok "machine" "$(nproc) CPUs, $(awk '/MemTotal/{printf "%.1f", $2/1048576}' /proc/meminfo) GB memory"
# This script can arrive on standard input, so the hook must not read from it.
if [ -e "$fleet/hooks/verify" ]; then
  "$fleet/hooks/verify" "$host" "$label" "$mode" < /dev/null || { echo "FAIL verify hook: a deployment check failed"; failed=1; }
fi
exit $failed
