#!/usr/bin/env bash
# Sent from the main machine with sprite-api script. Only manage the npm launcher installed by sprite-base.
set -euo pipefail
mode=$1 name=$2 want=$3 identity=$4
cd "$HOME"
u=$HOME/.t3/userdata
[[ "$want" =~ ^[0-9]+\.[0-9]+\.[0-9]+-nightly\.[0-9]{8}\.[0-9]+$ ]]
[[ "$(<.sprite-name)" == "$name" && "$(<"$u/environment-id")" == "$identity" ]]
exec 8> "$HOME/.t3/sprite-update.lock"
flock -n 8 || exit 75
runtime="$u/server-runtime.json"
cli() { t3 --version | sed -n 's/^t3 v//p'; }
live() {
  local pid version
  pid=$(jq -er 'select(.port==8081) | .pid' "$runtime") || return 1
  version=$(jq -er '.serverVersion' "$runtime") || return 1
  [[ "$(readlink "/proc/$pid/exe")" == "$HOME/.t3/runtime/versions/$version/t3" ]] || return 1
  ss -H -ltnp 'sport = :8081' | grep -Fq "pid=$pid," || return 1
  curl -fsS -o /dev/null -m 5 http://127.0.0.1:8081/health || return 1
  printf '%s\n' "$version"
}
idle() {
  # Fail closed on unfamiliar schemas, unfinished turns (including queued/approval),
  # workflows, terminal jobs and other subprocesses. Repeat behind the closed front before restarting.
  local count
  count=$(sqlite3 -readonly -bail -cmd '.timeout 3000' "$u/statev2.sqlite" '
    select exists(select 1 from orchestration_v2_projection_runs where completed_at is null)
       or exists(select 1 from orchestration_v2_projection_runtime_requests where resolved_at is null)
       or exists(select 1 from workflow_runs where ended_at is null);') || return 1
  [[ "$count" == 0 ]] || return 1
  python3 -I - "$(jq -er .pid "$runtime")" <<'PY'
import pathlib, sys
children = {}
for path in pathlib.Path('/proc').glob('[0-9]*/stat'):
    try:
        fields = path.read_text().rsplit(')', 1)[1].split()
    except (FileNotFoundError, ProcessLookupError):
        continue
    children.setdefault(fields[1], []).append((path.parent.name, fields[4]))
root = pathlib.Path('/proc', sys.argv[1], 'exe').resolve(strict=True).parent
todo = [sys.argv[1]]
while todo:
    for child, tty in children.get(todo.pop(), []):
        if tty != '0':
            sys.exit(1)
        try:
            exe = pathlib.Path('/proc', child, 'exe').resolve(strict=True)
        except (FileNotFoundError, ProcessLookupError):
            continue
        # Only the runtime's own helpers may go down with it. Independent
        # build services outside this process tree are never restarted.
        if not exe.is_relative_to(root) or exe.name not in ('t3', 't3-resource-monitor'):
            sys.exit(1)
        todo.append(child)
PY
}
verify() {
  [[ "$(live)" == "$want" && "$(cli)" == "$want" && "$(<"$u/environment-id")" == "$identity" ]] &&
    curl -fsS -o /dev/null -m 5 http://127.0.0.1:8080/health
}
if [[ "$mode" == verify ]]; then
  verify
  echo "verified $name $want"
  exit
fi
current=$(live)
installed=$(cli)
if [[ "$current" == "$want" && "$installed" == "$want" ]]; then
  echo current
  exit
fi
[[ "$mode" == stage || "$mode" == apply ]]
idle || { echo busy; exit 75; }
[[ "$(readlink -f "$(command -v t3)")" == "$(realpath "$(npm root -g)/t3/bin/t3.mjs")" ]] ||
  { echo 'Unmanaged T3 launcher, leaving it alone' >&2; exit 1; }
if [[ "$mode" == stage ]]; then
  # Download and verify the runtime before changing anything on PATH.
  scratch=$(mktemp -d)
  trap 'rm -rf -- "$scratch"' EXIT
  npm install -g --prefix "$scratch" --silent --ignore-scripts --no-audit --no-fund "t3@$want"
  [[ "$("$scratch/bin/t3" --version)" == "t3 v$want" ]]
  echo staged
  exit
fi
[[ -x "$HOME/.t3/runtime/versions/$want/t3" ]]
if [[ "$installed" != "$want" ]]; then
  npm install -g --offline --silent --ignore-scripts --no-audit --no-fund "t3@$want"
  [[ "$(cli)" == "$want" ]]
fi
# Preserve any local changes to the installer, replacing only our former default.
if [[ -f sprite-base.sh ]]; then
  sed -i -E 's/^T3_VERSION="\$\{T3_VERSION:-[0-9.]+-nightly\.[0-9.]+\}"$/T3_VERSION="nightly"/' sprite-base.sh
fi
if [[ "$current" != "$want" ]]; then
  front=t3-front
  info=$(timeout 10 sprite-env info)
  [[ "$info" != *cluster_id* ]] || front=http
  restore() { timeout 25 sprite-env services start "$front" >/dev/null; }
  trap restore EXIT
  timeout 20 sprite-env services stop "$front" >/dev/null
  [[ "$(live)" == "$current" ]] && idle || { echo busy; exit 75; }
  timeout 45 sprite-env services restart t3 >/dev/null
  restore
  trap - EXIT
fi
echo applied
