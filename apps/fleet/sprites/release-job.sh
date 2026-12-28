#!/usr/bin/env bash
# Service jobs survive the exec transport disconnecting. Only structured results leave the fork.
set -euo pipefail
umask 077
action=$1 name=$2 id=$3
shift 3
[[ "$name" =~ ^v2-release-[a-f0-9]{16}$ && "$name" = "$(cat ~/.sprite-name)" && "$id" =~ ^[a-f0-9]{16}$ ]]
dir="$HOME/release-jobs/$id"
service="check-$id"
if [[ "$action" == read ]]; then
  if [[ -f "$dir/result" ]]; then
    timeout 20 sprite-env services delete "$service" >/dev/null 2>&1 || true
    cat "$dir/result"
  elif [[ -e "$dir/started" ]]; then
    if [[ ! -s "$dir/pid" && $(($(date +%s)-$(stat -c %Y "$dir/started"))) -lt 15 ]]; then echo running
    elif [[ -s "$dir/pid" ]] && kill -0 "$(cat "$dir/pid")" 2>/dev/null; then echo running
    else echo 'interrupted 125 0 0 0 0'; fi
  else
    services=$(timeout 20 sprite-env services list)
    if grep -Fq "\"$service\"" <<< "$services"; then echo running
    else echo 'startup 125 0 0 0 0'; fi
  fi
  exit
fi
[[ "$action" == start && "$1" =~ ^[a-f0-9]{40}$ && "$#" -gt 1 ]]
mkdir -p "$HOME/release-jobs"
# Replaying the exact submission may never execute it twice.
mkdir "$dir" 2>/dev/null || { test -x "$dir/run"; exit; }
{
  echo '#!/bin/bash'
  printf 'set --'; printf ' %q' "$@"; echo
  printf 'export PATH=%q\n' "$HOME/.local/bin:$PATH"
  cat <<'JOB'
set -euo pipefail
umask 077
dir="$(dirname "$0")"
mkdir "$dir/started" 2>/dev/null || exec sleep infinity
echo $$ > "$dir/pid"
exec >"$dir/log" 2>&1
stage=fetch
start=$SECONDS install=0 elapsed=0
# Sprites 2 reclaims idle pages. Sample anonymous + shared pages across the
# entire private worker, including T3, rather than treating page cache as use.
(
  while kill -0 "$$" 2>/dev/null; do
    awk '/^(AnonPages|Shmem):/{s+=$2} END{print int(s/1024)}' /proc/meminfo
    sleep 1
  done
) > "$dir/mb" &
sampler=$!
finish() {
  rc=$?
  kill "$sampler" 2>/dev/null || true
  peak=$(awk '($1>p){p=$1} END{print p+0}' "$dir/mb")
  printf '%s %d %d %d %d %d\n' "$stage" "$rc" "$((SECONDS-start))" "$install" "$elapsed" "$peak" > "$dir/result.tmp"
  mv "$dir/result.tmp" "$dir/result"
  exec sleep infinity
}
trap finish EXIT
# One job at a time on each worker. Check space for the largest profile
# again before paying for the install or running an arbitrary build.
admit() {
  stage=capacity
  local used avail pct inodes
  read -r used avail pct inodes < <(df -B1 --output=used,avail,pcent,ipcent "$HOME" | tail -1) || exit 75
  [[ $used =~ ^[0-9]+$ && $avail =~ ^[0-9]+$ && $pct =~ ^[0-9]+%$ && $inodes =~ ^[0-9]+%$ ]] || exit 75
  (( ${pct%?} < 75 && ${inodes%?} < 75 && (used + 12 * 1024**3) * 100 <= 79 * (used + avail) )) || exit 75
}
admit
stage=fetch
sha=$1
shift
fleet="$HOME/.config/sprite-fleet"
. "$fleet/guest.env"
cd "$HOME/$FLEET_PROJECT_DIR"
timeout 120 git fetch -q origin "$FLEET_PROJECT_BRANCH"
timeout 120 git fetch -q origin "$sha"
[[ "$(git rev-parse FETCH_HEAD)" == "$sha" ]]
stage=checkout
git worktree add -q --detach "$dir/src" "$sha"
cd "$dir/src"
admit
stage=dependencies
before=$SECONDS
[[ -z "$FLEET_PROJECT_INSTALL" ]] || timeout -k 15 600 bash -c "$FLEET_PROJECT_INSTALL"
install=$((SECONDS-before))
verify() {
  local head changes
  head=$(git rev-parse HEAD)
  changes=$(git status --porcelain)
  [[ "$head" == "$sha" && -z "$changes" ]]
}
stage=verify
verify
# Service commands do not source a login profile, so the deployment's build settings come from here.
if [[ -e "$fleet/hooks/job-env" ]]; then . "$fleet/hooks/job-env"; fi
admit
stage=command
before=$SECONDS
rc=0
timeout -k 30 2700 "$@" || rc=$?
elapsed=$((SECONDS-before))
((rc==0)) || exit "$rc"
stage=verify
verify
stage=complete
JOB
} > "$dir/run"
chmod 700 "$dir/run"
timeout 30 sprite-env services create "$service" --cmd "$dir/run" --dir "$dir" --env "HOME=$HOME" >/dev/null
