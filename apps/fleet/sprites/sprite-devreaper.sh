#!/bin/bash
# Stops a Next.js dev server that nothing has used for a while. An always-on Sprite never sleeps,
# so a forgotten `next dev` would hold several GB of billed memory until someone noticed.
# "Used" is CPU time: a dev server compiles and renders when a page is asked for and is silent
# otherwise. Measured on a Sprite with real servers: an idle `next dev` used 0 s of CPU in 30
# minutes, and one cached page fetched once a minute cost about 1 s each, so 2 s per STEP.
# A server that used under MIN_CPU seconds of CPU in every STEP for IDLE_MIN minutes is ended
# (TERM, then KILL after ten seconds) and a line goes to ~/devreaper.log.
# Agents often start the server as a Sprite service (`sprite-env services create`, restart
# always) because a detached process ends with their command session. Killing the process alone
# would only make the service start it again, so the service that owns the server is deleted
# first. The chat that wants it again starts it again; nothing else is touched.
IDLE_MIN="${DEVREAPER_IDLE_MIN:-30}"
STEP="${DEVREAPER_STEP_SEC:-300}"
MIN_CPU="${DEVREAPER_MIN_CPU_SEC:-2}"
MATCH="${DEVREAPER_MATCH:-next-server}"
LOG="${DEVREAPER_LOG:-$HOME/devreaper.log}"
# Services the Sprite itself needs; never deleted.
KEEP="${DEVREAPER_KEEP_SERVICES:-t3 http t3-front install memguard devreaper autosync}"
PATH="/.sprite/bin:$PATH"

# The first process of the tree a pid belongs to: a service's own process has parent 0.
top_of() {
  local pid="$1" parent
  while parent="$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')" && [ -n "$parent" ] && [ "$parent" -gt 1 ]; do pid="$parent"; done
  echo "$pid"
}

# The name of the service whose command starts in the same folder or is the same command line as
# the tree's first process; nothing when the server was not started by a service.
service_of() {
  local top="$1" cwd cmd
  cwd="$(readlink "/proc/$top/cwd" 2>/dev/null)"
  cmd="$(tr '\0' ' ' < "/proc/$top/cmdline" 2>/dev/null | sed 's/ *$//')"
  command -v sprite-env >/dev/null 2>&1 || return 0
  timeout 20 sprite-env services list 2>/dev/null | KEEP="$KEEP" python3 -I -c '
import json, os, sys
cwd, cmd = sys.argv[1], sys.argv[2]
keep = set(os.environ.get("KEEP", "").split())
try:
    data = json.load(sys.stdin)
except Exception:
    sys.exit(0)
for name, service in (data.get("services") or data).items():
    if name in keep or not isinstance(service, dict):
        continue
    text = " ".join((service.get("process") or {}).get("argv") or [])
    home = os.path.expanduser("~")
    if (cwd and cwd not in ("/", home) and cwd in text) or (len(cmd) > 8 and cmd in text):
        print(name)
        break
' "$cwd" "$cmd" 2>/dev/null
}

declare -A cpu_at quiet_since
while true; do
  now=$(date +%s)
  declare -A seen=()
  while read -r pid cpu comm; do
    case "$comm" in "$MATCH"*) ;; *) continue ;; esac
    seen[$pid]=1
    if [ -z "${cpu_at[$pid]:-}" ] || [ $((cpu - cpu_at[$pid])) -ge "$MIN_CPU" ]; then quiet_since[$pid]=$now; fi
    cpu_at[$pid]=$cpu
    if [ $((now - quiet_since[$pid])) -ge $((IDLE_MIN * 60)) ]; then
      rss=$(awk '/^VmRSS:/{print int($2/1024)}' "/proc/$pid/status" 2>/dev/null)
      where="$(readlink "/proc/$pid/cwd" 2>/dev/null)"
      service="$(service_of "$(top_of "$pid")")"
      if [ -n "$service" ]; then
        echo "$(date -u +%FT%TZ) deleting service $service, which runs $comm pid $pid in $where: no use for $IDLE_MIN min, ${rss:-?} MB" >> "$LOG"
        timeout 40 sprite-env services delete "$service" >/dev/null 2>&1 || echo "$(date -u +%FT%TZ) deleting service $service failed; ending the process only" >> "$LOG"
      else
        echo "$(date -u +%FT%TZ) ending $comm pid $pid in $where: no use for $IDLE_MIN min, ${rss:-?} MB" >> "$LOG"
      fi
      if kill -0 "$pid" 2>/dev/null; then kill -TERM "$pid" 2>/dev/null; sleep 10; kill -KILL "$pid" 2>/dev/null; fi
      unset "cpu_at[$pid]" "quiet_since[$pid]"
    fi
  done < <(ps -eo pid=,cputimes=,comm=)
  for pid in "${!cpu_at[@]}"; do [ -n "${seen[$pid]:-}" ] || unset "cpu_at[$pid]" "quiet_since[$pid]"; done
  sleep "$STEP"
done
