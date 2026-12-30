# Shared by the sprite-* commands on the main machine. Sourced.
# Every step checks the Sprite's state before it acts, so a command run again after a failure, a
# timeout or a Sprite restart carries on where the last run stopped.
SPRITES_HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SPRITES_CFG="$HOME/.config/sprites"
SPRITES_REGISTRY="$SPRITES_CFG/registry.tsv"
mkdir -p "$SPRITES_CFG"; chmod 700 "$SPRITES_CFG"
# Settings from fleet.json, checked. A mistake in it stops every command before it acts.
fleet_settings="$(node "$SPRITES_HERE/sprite-api.mjs" config shell)" || exit 1
eval "$fleet_settings"; unset fleet_settings
T3_BIN="${T3_BIN:-$FLEET_T3_BIN}"
T3_BASE="${T3_BASE:-$FLEET_T3_BASE}"
GOLDEN="${SPRITE_GOLDEN:-$FLEET_TEMPLATE}"
# Hooks may source this file and call sprite-api.mjs.
export SPRITES_HERE SPRITES_CFG

# Which Sprites API a Sprite is reached through: ~/.config/sprites/<name>.api names a config file
# for sprite-api.mjs (api-v2.json by convention for Sprites 2). A Sprite without one uses api.json.
# A new Sprite takes SPRITES_API_CONFIG, else api-v2.json when it exists.
use_backend() {
  local f="$SPRITES_CFG/$1.api" cfg
  if [ -s "$f" ]; then export SPRITES_API_CONFIG="$(cat "$f")"; return; fi
  [ "${2:-}" = new ] || return 0
  cfg="${SPRITES_API_CONFIG:-}"
  [ -n "$cfg" ] || { [ -s "$SPRITES_CFG/api-v2.json" ] && cfg="$SPRITES_CFG/api-v2.json"; }
  [ -n "$cfg" ] || return 0
  printf '%s\n' "$cfg" > "$f"; export SPRITES_API_CONFIG="$cfg"
}

log() { printf '%s %s\n' "$(date -u +%T)" "$*" >&2; }
die() { log "FAILED: $*"; exit 1; }
api() { node "$SPRITES_HERE/sprite-api.mjs" "$@"; }

# Retries a command a few times: exec calls time out and a waking Sprite can answer 502. Status 3
# means a person has to approve the call, so it is asked for only once.
retry() {
  local n=1 rc
  until "$@"; do
    rc=$?
    [ $rc -ne 3 ] || return 3
    [ $n -lt "${RETRIES:-5}" ] || return 1
    sleep $((n * 5)); n=$((n + 1))
  done
}

# Private integrations live in FLEET_HOOKS_DIR, never here. See README.md for each hook.
has_hook() { [ -e "$FLEET_HOOKS_DIR/$1" ]; }
run_hook() { local hook="$1"; shift; "$FLEET_HOOKS_DIR/$hook" "$@"; }

is_lease() { [[ "$1" == v2-release-* ]]; }

# Prevent a replacement from taking the same name while earlier credentials are being
# revoked. Temporary workers already hold their lease lock for the whole operation.
lock_maintenance() {
  is_lease "$1" && return 0
  exec 7>"$SPRITES_CFG/$1.maintenance.lock"
  flock -n 7 || die "$1 maintenance in progress"
}

# Runs a short command in the Sprite and prints its output without the shell's noise.
on() {
  local name="$1" out rc=0; shift
  out="$(api run "$name" "$*" "${SPRITE_RUN_SECONDS:-100}")" || rc=$?
  [ -z "$out" ] || printf '%s\n' "$out" | grep -v 'bind: warning: line editing' || true
  return $rc
}

sprite_json() { api get "$1"; }
# One value from a Sprite's record (DRIVER.md lists them), empty when it has none.
sprite_value() { sprite_json "$1" | jq -r --arg key "$2" '.[$key] // "" | tostring'; }
sprite_host() { sprite_value "$1" url | sed -E 's#^https://##; s#/+$##'; }
# Whether the platform has an optional verb, such as fork or configure.
can() { api can "$1"; }

# Holds the Sprite awake through its front proxy in the background; prints the holder's pid.
hold_start() {
  local name="$1" host="$2" minutes="${3:-60}"
  [ -s "$SPRITES_CFG/$name.hold" ] || return 0
  ( end=$(( $(date +%s) + minutes * 60 ))
    while [ "$(date +%s)" -lt "$end" ]; do
      curl -s -o /dev/null -m 620 "https://$host/__hold/$(cat "$SPRITES_CFG/$name.hold")" || sleep 5
    done ) >/dev/null 2>&1 &
  echo $!
}

# Copies the Sprite's hold key to this machine without printing it.
save_hold_key() {
  local name="$1" key
  key="$(on "$name" 'cat ~/.hold-key 2>/dev/null' | tr -dc 'a-f0-9')"
  [ ${#key} -ge 32 ] || return 1
  ( umask 077; printf '%s' "$key" > "$SPRITES_CFG/$name.hold" )
}

# The linked environment id for a host, if this machine is linked to it.
linked_env() {
  "$T3_BIN" environment list --base-dir "$T3_BASE" --json 2>/dev/null | python3 -I -c '
import json,sys
host=sys.argv[1]
for e in json.load(sys.stdin):
    if any(u.rstrip("/")=="https://"+host for u in e.get("urls",[])): print(e["environmentId"]); break' "$1"
}

# Links this machine to the Sprite with full access, replacing a link to an earlier identity.
# Passing "fast" skips redundant `t3 environment list` probes for a brand-new lease whose link
# is immediately exercised by project lookup and verified by verify_sprite.
link_sprite() {
  local name="$1" host="$2" want="$3" fast="${4:-}" have="" code line
  if [ "$fast" != fast ]; then
    have="$(linked_env "$host")"
    if [ -n "$have" ] && [ "$have" = "$want" ]; then echo "$have"; return 0; fi
    if [ -n "$have" ]; then log "unlinking stale environment $have for $host"; "$T3_BIN" environment unlink --base-dir "$T3_BASE" "$have" >/dev/null 2>&1 || true; fi
  fi
  code="$(curl -fsS -m 60 "https://$host/__pair/$(cat "$SPRITES_CFG/$name.hold")")" || return 1
  case "$code" in *[!A-Za-z0-9_-]*|"") return 1 ;; esac
  if ! line="$(printf 'https://%s %s\n' "$host" "$code" | "$T3_BIN" environment link --base-dir "$T3_BASE" --from - --access full-access 2>&1)"; then
    log "link said: $(printf '%s' "$line" | tail -1)"
    return 1
  fi
  if [ "$fast" = fast ]; then
    echo "$want"
    return 0
  fi
  have="$(linked_env "$host")"
  [ -n "$have" ] || { log "link said: $(printf '%s' "$line" | tail -1)"; return 1; }
  echo "$have"
}

# Restarts T3 in a Sprite. The front proxy depends on it, and a service that something depends on
# refuses to restart, so the proxy stops first.
restart_guest_t3() {
  on "$1" 'F=t3-front; sprite-env info 2>/dev/null | grep -q cluster_id && F=http; timeout 15 sprite-env services stop $F; timeout 30 sprite-env services restart t3; timeout 15 sprite-env services start $F' >/dev/null || true
}

# Gives the Sprite its own credential through the credential-issue hook, whose last output line is
# "current" or "changed". T3 reads credentials at start, so a change restarts it unless the caller
# passes "no-restart" (because reidentification is about to restart T3 immediately afterwards).
own_credential() {
  local result stop=0
  has_hook credential-issue || return 0
  if [ "${3:-}" = no-restart ]; then stop=1; fi
  result="$(SPRITE_STOP_T3="$stop" run_hook credential-issue "$1" "$2")" || return
  case "${result##*$'\n'}" in
    current) ;;
    changed)
      if [ "${3:-}" != no-restart ]; then
        restart_guest_t3 "$1"
        log "own credential installed; T3 restarted"
      fi
      ;;
    *) log "credential-issue must end with 'current' or 'changed'"; return 1 ;;
  esac
}

# Sends the guest settings and the guest hooks to a Sprite, replacing what was there. They travel
# apart from the setup bundle so a fork of an older template gets the current ones too.
push_guest() (
  local name="$1" work rc=0
  work="$(mktemp -d)" || return 1
  trap 'rm -rf -- "$work"' EXIT
  mkdir -p "$work/new/hooks"
  node "$SPRITES_HERE/sprite-api.mjs" config guest > "$work/new/guest.env" || return 1
  if [ -d "$FLEET_HOOKS_DIR/guest" ]; then cp -RL "$FLEET_HOOKS_DIR/guest/." "$work/new/hooks/" || return 1; fi
  {
    cat <<'REMOTE'
set -euo pipefail
mkdir -p "$HOME/.config"
new="$(mktemp -d "$HOME/.config/.sprite-fleet.XXXXXX")"
trap 'rm -rf -- "$new"' EXIT
base64 -d <<'ARCHIVE' | tar -xz -C "$new"
REMOTE
    tar -C "$work/new" -czf - . | base64
    cat <<'REMOTE'
ARCHIVE
rm -rf -- "$HOME/.config/sprite-fleet"
mv -T "$new" "$HOME/.config/sprite-fleet"
echo guest-ready
REMOTE
  } > "$work/push.sh" || return 1
  api script "$name" "$work/push.sh" | grep -qx guest-ready
)

# The project's id on a linked environment.
project_of() { node "$SPRITES_HERE/sprite-project.ts" "$1" 2>/dev/null | tail -1; }

# Lock just the registry update. Provisioning, tests and deployments run independently.
registry_update() (
  flock -x 9 || return 1
  local tmp
  tmp="$(mktemp "$SPRITES_REGISTRY.XXXXXX")" || return 1
  trap 'rm -f -- "$tmp"' EXIT
  if [ -f "$SPRITES_REGISTRY" ]; then
    awk -F '\t' -v name="$1" '$1 != name' "$SPRITES_REGISTRY" > "$tmp" || return 1
  fi
  if [ "$#" -eq 5 ]; then printf '%s\t%s\t%s\t%s\t%s\n' "$@" >> "$tmp" || return 1; fi
  mv "$tmp" "$SPRITES_REGISTRY"
) 9>"$SPRITES_REGISTRY.lock"

registry_set() { registry_update "$@"; }
registry_remove() { registry_update "$1"; }

# Waits until the install inside the Sprite has exited, reading its progress through the front
# proxy and holding the Sprite awake. Prints the final line ("exit N" or "gave up ...").
wait_install() {
  local name="$1" host="$2" limit="${3:-50}" last="" now holder quiet=0
  holder="$(hold_start "$name" "$host" "$limit")"
  local end=$(( $(date +%s) + limit * 60 ))
  while [ "$(date +%s)" -lt "$end" ]; do
    now="$(curl -s -m 20 "https://$host/__status/$(cat "$SPRITES_CFG/$name.hold")" | tail -1)"
    if [ -z "$now" ]; then
      quiet=$((quiet + 1))
      # The proxy restarts at the end of the install; ask the Sprite itself when it stays quiet.
      [ $quiet -ge 4 ] && now="$(on "$name" 'tail -1 ~/install.log 2>/dev/null' | tail -1)" && quiet=0
    else quiet=0; fi
    [ -n "$now" ] && [ "$now" != "$last" ] && { log "install: $now"; last="$now"; }
    case "$now" in exit*|"gave up"*) break ;; esac
    sleep 15
  done
  [ -n "$holder" ] && kill "$holder" 2>/dev/null
  printf '%s\n' "$last"
}

# Runs the verification inside the Sprite plus the checks only this machine can make. Prints one
# line per item; returns non-zero when any failed. Independent read-only probes run in parallel
# while keeping deterministic output order.
verify_sprite() {
  local name="$1" host="$2" label="$3" mode="${4:-quick}" rc=0 env sprite_env project="" out code always ram cpus want_ram row
  local vdir p_guest p_health p_env p_hook="" p_cfg="" cfg_json=""
  vdir="$(mktemp -d)" || return 1
  ( SPRITE_RUN_SECONDS=280 api script "$name" "$SPRITES_HERE/sprite-verify.sh" "$host" "$label" "$mode" > "$vdir/guest.out" ) & p_guest=$!
  ( curl -s -o /dev/null -w '%{http_code}' -m 30 "https://$host/health" > "$vdir/health" ) & p_health=$!
  ( linked_env "$host" > "$vdir/env" ) & p_env=$!
  if has_hook verify; then
    ( run_hook verify "$name" "$host" "$label" "$mode" > "$vdir/hook.out" ) & p_hook=$!
  fi
  if can configure; then
    ( sprite_json "$name" > "$vdir/json" ) & p_cfg=$!
  fi

  wait "$p_guest" || rc=1
  out="$(cat "$vdir/guest.out" 2>/dev/null || true)"
  printf '%s\n' "$out"
  sprite_env="$(printf '%s\n' "$out" | sed -n 's/^ok t3 environment: //p')"

  # Start project lookup as soon as the guest reports its environment id, overlapping with linked_env.
  local p_proj=""
  if [ -n "$sprite_env" ]; then
    ( project_of "$sprite_env" > "$vdir/project" ) & p_proj=$!
  fi

  wait "$p_health" || true
  code="$(cat "$vdir/health" 2>/dev/null || true)"
  if [ "$code" = 200 ]; then echo "ok public url: https://$host/health"; else echo "FAIL public url: https://$host/health answered $code"; rc=1; fi

  wait "$p_env" || true
  env="$(cat "$vdir/env" 2>/dev/null || true)"
  if [ -n "$env" ] && [ "$env" = "$sprite_env" ]; then echo "ok linked from main machine: $env (full access)"
  else echo "FAIL linked from main machine: link is '${env:-none}', Sprite is '${sprite_env:-unknown}'"; rc=1; fi
  if [ -n "$env" ]; then
    if [ -n "$p_proj" ] && [ "$env" = "$sprite_env" ]; then
      wait "$p_proj" || true
      project="$(cat "$vdir/project" 2>/dev/null || true)"
    else
      [ -z "$p_proj" ] || wait "$p_proj" || true
      project="$(project_of "$env")"
    fi
    case "$project" in ""|NONE) echo "FAIL project: none on $env"; rc=1 ;; *) echo "ok project: $project" ;; esac
  elif [ -n "$p_proj" ]; then
    wait "$p_proj" || true
  fi
  if [ -n "$p_hook" ]; then
    wait "$p_hook" || rc=1
    cat "$vdir/hook.out" 2>/dev/null || true
  fi
  if [ -n "$p_cfg" ]; then
    wait "$p_cfg" || true
    cfg_json="$(cat "$vdir/json" 2>/dev/null || true)"
    always="$(jq -r '.alwaysOn // "" | tostring' <<< "$cfg_json" 2>/dev/null || true)"
    ram="$(jq -r '.ramGiB // "" | tostring' <<< "$cfg_json" 2>/dev/null || true)"
    cpus="$(jq -r '.cpus // "" | tostring' <<< "$cfg_json" 2>/dev/null || true)"
    want_ram="${SPRITE_RAM_GB:-$FLEET_RAM_GIB}"
    if [ "$name" = "$GOLDEN" ]; then echo "ok idle mode: template, ${ram:-?} GB"
    elif is_lease "$name"; then
      if [[ "$always" == true && "$ram" == "${SPRITE_RAM_GB:-}" && "$cpus" == "${SPRITE_CPUS:-}" ]]; then
        echo "ok lease size: $SPRITE_CPUS CPUs, $ram GB"
      else echo "FAIL lease size: requested capacity missing"; rc=1; fi
    elif [ "$always" = true ] && [ "${ram:-0}" -ge "$want_ram" ]; then echo "ok idle mode: always on, $ram GB"
    elif [ "$always" = true ]; then echo "FAIL size: always on but $ram GB, want $want_ram"; rc=1
    else echo "FAIL idle mode: it may sleep, want always on (run sprite-new again to set it)"; rc=1; fi
  fi
  rm -rf -- "$vdir"
  [ -s "$SPRITES_CFG/$name.hold" ] && echo "ok hold key: $SPRITES_CFG/$name.hold" || { echo "FAIL hold key: missing"; rc=1; }
  # Exactly one row, with the values verified above. Routes are made from it, so an old project fails.
  row="$(awk -F'\t' -v n="$name" '$1==n' "$SPRITES_REGISTRY" 2>/dev/null)"
  if [ -n "$env" ] && [ -n "$project" ] && [ "$project" != NONE ] && [ -n "$label" ] &&
     [ "$row" = "$(printf '%s\t%s\t%s\t%s\t%s' "$name" "$host" "$env" "$project" "$label")" ]; then echo "ok registry: row matches"
  else echo "FAIL registry: want one row for $name with $host, ${env:-?}, project ${project:-?} and label ${label:-?}"; rc=1; fi
  return $rc
}
