#!/bin/bash
# Keeps T3 answering when a build eats the Sprite's memory. When memory is short it ends every
# TypeScript compiler and the Turbo run that started them, at once and without asking: a polite
# stop is ignored by a process that is already starved. That fails one chat's typecheck instead
# of freezing every chat and restarting the Sprite.
#
# "Short" is under 3 GB available. On Sprites 2 it also needs processes to hold all but 6 GB of
# the machine, because there the platform takes idle memory back and an idle Sprite reads under
# 1 GB available with almost nothing running. Sprites 1 keeps the single sign: its file cache
# can hold several GB that are not given back, so process memory alone understates the load.
#
# It also keeps a memory log, so a restart can be explained afterwards: one line a minute in
# ~/memlog/<UTC day>.tsv (today and yesterday only, about 200 KB a day) with available memory,
# what holds the rest (process memory, file cache, unwritten file data) and the three largest
# processes. The log only reads /proc; it never ends anything.
log_dir="$HOME/memlog"
mkdir -p "$log_dir"
sample() {
  local day file top parts
  day=$(date -u +%F); file="$log_dir/$day.tsv"
  if [ ! -e "$file" ]; then
    printf 'utc_time\tavailable_mb\tanon_mb\tcached_mb\tdirty_mb\ttop3_rss_mb\n' > "$file"
    find "$log_dir" -name '*.tsv' -type f -mtime +1 -delete
  fi
  top=$(ps -eo rss,pid,comm --no-headers --sort=-rss | head -3 | awk '{printf "%s%s:%s=%d", (NR>1?" ":""), $3, $2, $1/1024}')
  parts=$(awk '/^AnonPages:/{a=$2} /^Cached:/{c=$2} /^Dirty:/{d=$2} END{printf "%d\t%d\t%d", a/1024, c/1024, d/1024}' /proc/meminfo)
  printf '%s\t%s\t%s\t%s\n' "$(date -u +%T)" "$1" "$parts" "$top" >> "$file"
}
v2=0; timeout 10 sprite-env info 2>/dev/null | grep -q cluster_id && v2=1
# Sprites 2 can balloon memory down. Use the configured ceiling for leased hosts.
lease_mb=0
if [[ "$(cat "$HOME/.sprite-name" 2>/dev/null)" == v2-release-* ]]; then
  ram="$(cat "$HOME/.lease-ram-gb" 2>/dev/null)"
  [[ "$ram" =~ ^[0-9]+$ ]] && lease_mb=$((ram * 1024))
fi
# Only reap detached leftovers. A browser still parented by T3 or Playwright can own a live
# session. Pin the PID before checking identity so PID reuse cannot redirect the signal.
reap_orphans() {
  python3 -I - <<'PY'
import os, pathlib, re, signal

home = pathlib.Path.home()
tools = home / ".t3/tools/chrome-headless-shell/linux64"
profiles = home / ".t3/userdata/server-browser/profiles"
try:
    owner = (home / ".local/state/dev-proxy/owner").read_text()
except OSError:
    owner = ""

def orphan(proc):
    fields = (proc / "stat").read_text().rsplit(")", 1)[1].split()
    if fields[1] != "1" or fields[4] != "0" or proc.stat().st_uid != os.getuid():
        return False
    exe = (proc / "exe").resolve(strict=True)
    if exe.name == "node" and re.fullmatch("[a-f0-9-]{36}", owner):
        # A service name, working directory or matching command alone is not proof of ownership.
        tag = b"SPRITE_DEV_OWNER=" + owner.encode()
        return tag in (proc / "environ").read_bytes().split(b"\0")
    if exe.name != "chrome-headless-shell" or exe.parent.parent != tools:
        return False
    args = (proc / "cmdline").read_bytes().decode().split("\0")
    dirs = [pathlib.Path(a.split("=", 1)[1]) for a in args if a.startswith("--user-data-dir=")]
    if len(dirs) != 1 or "--headless" not in args or "--remote-debugging-pipe" not in args:
        return False
    if any(a.startswith(("--type=", "--remote-debugging-port")) for a in args):
        return False
    profile = dirs[0].resolve()
    return profile.parent == profiles or re.fullmatch(r"/tmp/playwright_chromiumdev_profile-[a-zA-Z0-9]{6}", str(profile))

if hasattr(os, "pidfd_open") and hasattr(signal, "pidfd_send_signal"):
    for proc in pathlib.Path("/proc").glob("[0-9]*"):
        try:
            fd = os.pidfd_open(int(proc.name))
            try:
                if orphan(proc):
                    signal.pidfd_send_signal(fd, signal.SIGKILL)
            finally:
                os.close(fd)
        except (OSError, ValueError, IndexError):
            continue
PY
}

last=0
pressure=0
while sleep 3; do
  read -r avail procs total < <(awk '/^MemAvailable:/{a=$2} /^AnonPages:/{p+=$2} /^Shmem:/{p+=$2} /^MemTotal:/{t=$2} END{print int(a/1024), int(p/1024), int(t/1024)}' /proc/meminfo)
  short=0
  if [ "$avail" -lt 3000 ]; then
    if (( lease_mb > 0 )); then
      (( procs > lease_mb * 9 / 10 )) && short=1
    elif [ "$v2" = 1 ]; then [ "$procs" -gt $((total - 6000)) ] && short=1; else short=1; fi
  fi
  now=$(date +%s)
  # Every minute, and every pass while memory is short, so the last seconds before a freeze are on disk.
  if [ $((now - last)) -ge 60 ] || [ "$short" = 1 ]; then sample "$avail"; last=$now; fi
  if [ "$short" != 1 ]; then pressure=0; continue; fi
  pids=$(ps -eo pid,comm --no-headers | awk '$2=="tsc"||$2=="turbo"{print $1}')
  if [ -n "$pids" ]; then
    echo "$(date -u +%FT%TZ) available ${avail} MB, processes ${procs} of ${total} MB: ending $(echo $pids | wc -w) compiler processes" >> "$HOME/memguard.log"
    kill -9 $pids 2>/dev/null
  fi
  # Give compiler cleanup one sample to work. Never wait indefinitely for new compilers to stop.
  if (( pressure == 0 )); then
    pressure=$now
    [ -z "$pids" ] || sleep 5
    continue
  fi
  if (( now >= pressure )); then
    pressure=$((now + 15))
    echo "$(date -u +%FT%TZ) available ${avail} MB: evicting preview and checking orphans" >> "$HOME/memguard.log"
    if [ -S "$HOME/.local/state/dev-proxy/control.sock" ]; then
      timeout 6 node "$HOME/.local/bin/dev-proxy.mjs" evict >/dev/null 2>&1
    fi
    reap_orphans
  fi
done
