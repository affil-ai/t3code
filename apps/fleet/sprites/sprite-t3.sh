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
# Keep the observer outside T3 so its proof survives the front stopping for an update.
observer="$HOME/.local/bin/preview-watch"
install_observer() (
  umask 077
  mkdir -p "$HOME/.local/bin"
  tmp=$(mktemp "$observer.XXXXXX")
  trap 'rm -f "$tmp"' EXIT
  cat > "$tmp" <<'OBS'
#!/bin/bash
set -u
while true; do
  node --input-type=module - "${1:-watch}" <<'JS'
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";

const home = process.env.HOME;
const receipt = home + "/.t3/preview-watch.json";
const watch = process.argv[2] === "watch";
const fail = () => process.exit(1);
const valid = (v) => typeof v.serverEpoch === "string" && v.serverEpoch.length > 0 &&
  Number.isSafeInteger(v.revision) && v.revision >= 0;
function resume(value) {
  if (!valid(value)) return;
  const { serverEpoch, revision } = value;
  if (!revision) return { serverEpoch, revision, tabs: new Set() };
  try {
    const saved = JSON.parse(readFileSync(receipt, "utf8"));
    if (saved.serverEpoch === serverEpoch && saved.revision === revision &&
        Array.isArray(saved.tabs) && saved.tabs.every((key) => /^[a-f0-9]{64}$/.test(key))) {
      return { serverEpoch, revision, tabs: new Set(saved.tabs) };
    }
  } catch { /* No matching history. */ }
}

// Revisions cover the whole server, including tabs opened from unsent drafts.
// Only an unbroken event sequence from an empty state can certify the next empty state.
function observe(event, state) {
  if (!valid(event) || !event.tabId || !event.threadId ||
      event.serverEpoch !== state.serverEpoch || event.revision !== state.revision + 1) return false;
  const key = createHash("sha256").update(JSON.stringify([event.threadId, event.tabId])).digest("hex");
  if (event.type === "opened") {
    if (state.tabs.has(key)) return false;
    state.tabs.add(key);
  } else if (event.type === "closed") {
    if (!state.tabs.delete(key)) return false;
  } else if (!state.tabs.has(key) || !["navigated", "resized", "failed"].includes(event.type)) {
    return false;
  }
  state.revision = event.revision;
  // Resume after credential renewal without storing thread IDs, URLs or page content.
  const saved = JSON.stringify({ ...state, tabs: [...state.tabs] });
  writeFileSync(receipt + ".tmp", saved, { mode: 0o600 });
  renameSync(receipt + ".tmp", receipt);
  return true;
}

async function connect() {
  const runtime = JSON.parse(readFileSync(home + "/.t3/userdata/server-runtime.json", "utf8"));
  if (runtime.port !== 8081 || !/^[a-zA-Z0-9.-]+$/.test(runtime.serverVersion)) fail();
  const token = execFileSync(home + "/.t3/runtime/versions/" + runtime.serverVersion + "/t3",
    ["auth", "session", "issue", "--scope", "orchestration:read", "--ttl", watch ? "12h" : "90s",
     "--label", "Sprite idle check", "--token-only"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim();
  const response = await fetch("http://127.0.0.1:8081/api/auth/websocket-ticket/rpc", {
    method: "POST", headers: { authorization: "Bearer " + token }, redirect: "error",
  });
  if (!response.ok) fail();
  const { ticket } = await response.json();
  if (!ticket) fail();
  const ws = new WebSocket("ws://127.0.0.1:8081/ws?orchestrationProtocol=2&wsTicket=" + encodeURIComponent(ticket));
  let state;
  const send = (message) => ws.send(JSON.stringify(message));
  ws.onerror = ws.onclose = fail;
  ws.onopen = () => {
    if (watch) send({ _tag: "Request", id: "events", tag: "subscribePreviewEvents", payload: {}, headers: [] });
    send({ _tag: "Request", id: "list", tag: "preview.list", payload: { threadId: "fleet-idle" }, headers: [] });
  };
  ws.onmessage = ({ data }) => {
    for (const r of [JSON.parse(data)].flat()) {
      if (r._tag === "Pong") continue;
      if (r._tag === "Exit" && r.requestId === "list" && r.exit._tag === "Success") {
        const value = r.exit.value;
        if (!Array.isArray(value.sessions) || !valid(value)) fail();
        state = resume(value);
        if (!watch) {
          if (!state) console.error("Preview history incomplete. Defer until a verified idle maintenance restart.");
          else if (state.tabs.size) console.error("Preview tabs still open. Deferring update.");
          process.exit(state && !value.sessions.length && !state.tabs.size ? 0 : 1);
        }
        clearTimeout(deadline);
      } else if (watch && r._tag === "Chunk" && r.requestId === "events") {
        for (const event of r.values) if (state && !observe(event, state)) state = undefined;
        send({ _tag: "Ack", requestId: "events" });
      } else fail();
    }
  };
}
const deadline = setTimeout(fail, 12000);
connect().catch(fail);
JS
  rc=$?
  [[ "${1:-watch}" == watch ]] || exit "$rc"
  sleep 2
done
OBS
  if ! cmp -s "$tmp" "$observer"; then
    chmod 700 "$tmp"
    mv "$tmp" "$observer"
    rm -f "$observer.active"
  fi
  services=$(timeout 10 sprite-env services list)
  if ! grep -Fq '"preview-watch"' <<< "$services"; then
    timeout 15 sprite-env services create preview-watch --cmd "$observer" --dir "$HOME" \
      --env "HOME=$HOME,PATH=$PATH" >/dev/null
  elif ! cmp -s "$observer" "$observer.active"; then
    timeout 15 sprite-env services restart preview-watch >/dev/null
  else
    return 0
  fi
  cp "$observer" "$observer.active"
)
activity() {
  # Fail closed on unfamiliar schemas, unfinished turns (including queued/approval),
  # workflows, terminal jobs and other subprocesses. Repeat behind the closed front before restarting.
  local count
  count=$(sqlite3 -readonly -bail -cmd '.timeout 3000' "$u/statev2.sqlite" '
    select exists(select 1 from orchestration_v2_projection_runs where completed_at is null)
       or exists(select 1 from orchestration_v2_projection_runtime_requests where resolved_at is null)
       or exists(select 1 from workflow_runs where ended_at is null);') || return 1
  [[ "$count" == 0 ]] || return 1
  python3 -I - "$(jq -er .pid "$runtime")" <<'PY'
import pathlib, re, sys
children = {}
for path in pathlib.Path('/proc').glob('[0-9]*/stat'):
    try:
        fields = path.read_text().rsplit(')', 1)[1].split()
    except (FileNotFoundError, ProcessLookupError):
        continue
    children.setdefault(fields[1], []).append((path.parent.name, fields[4]))
root = pathlib.Path('/proc', sys.argv[1], 'exe').resolve(strict=True).parent
home = pathlib.Path.home()
tools = home / '.t3/tools/chrome-headless-shell/linux64'
profiles = home / '.t3/userdata/server-browser/profiles'
browsers = {}
todo = [sys.argv[1]]
while todo:
    parent = todo.pop()
    for child, tty in children.get(parent, []):
        if tty != '0':
            sys.exit(1)
        try:
            exe = pathlib.Path('/proc', child, 'exe').resolve(strict=True)
        except (FileNotFoundError, ProcessLookupError):
            continue
        if parent in browsers:
            if exe != browsers[parent]:
                sys.exit(1)
            browsers[child] = exe
        elif parent == sys.argv[1] and exe.parent.parent == tools and exe.name == 'chrome-headless-shell':
            args = pathlib.Path('/proc', child, 'cmdline').read_bytes().decode().split(chr(0))
            dirs = [pathlib.Path(a.split('=', 1)[1]) for a in args if a.startswith('--user-data-dir=')]
            if len(dirs) != 1:
                sys.exit(1)
            directory = dirs[0].resolve()
            temporary = re.fullmatch(r'/tmp/playwright_chromiumdev_profile-[a-zA-Z0-9]{6}', str(directory))
            if ((directory.parent != profiles and not temporary) or
                    '--headless' not in args or '--remote-debugging-pipe' not in args):
                sys.exit(1)
            browsers[child] = exe
        elif not exe.is_relative_to(root) or exe.name not in ('t3', 't3-resource-monitor'):
            sys.exit(1)
        todo.append(child)
print(','.join(sorted(browsers)) or 'none')
PY
}
idle() {
  local before after
  before=$(activity) || return 1
  [[ "$before" != none ]] || return 0
  [[ -n "$before" && -x "$observer" ]] && timeout 15 "$observer" check || return 1
  # Scheduled tasks can start during the preview check even with the front closed.
  after=$(activity) || return 1
  [[ "$before" == "$after" ]]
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
if [[ "$mode" == stage && "${5:-}" == permanent ]]; then
  install_observer
fi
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
