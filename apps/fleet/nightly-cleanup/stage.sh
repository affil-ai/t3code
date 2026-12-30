#!/usr/bin/env bash
# Sent to each named host by deploy.py. Never restart T3 or another service.
# Each file is HASH:OWNER/REPO@REVISION:PATH and must match its hash.
set -euo pipefail
umask 077
label=$1 identity=$2 revision=$3 mode=$4 first=$5 fleet=$6
shift 6
export PATH="$HOME/.local/bin:/.sprite/bin:/usr/local/bin:/usr/bin:/bin"
[[ "$label" =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]]
[[ "$revision" =~ ^[a-f0-9]{40}$ && "$identity" =~ ^[a-f0-9-]{36}$ && "$first" =~ ^[0-9]{10}$ ]]
[[ "$mode" == dry-run || "$mode" == live ]]
[[ "$fleet" =~ ^[A-Za-z0-9+/]+=*$ ]]
[[ "$(<"$HOME/.t3/userdata/environment-id")" == "$identity" ]]
root="$HOME/.local/state/nightly-cleanup"
mkdir -p "$root/releases"
cd "$root"
exec 7>deploy.lock
flock -n 7
exec 8>tick.lock
flock -n 8
exec 9>collect.lock
flock -n 9
stage=$(mktemp -d "$root/releases/$revision.XXXXXXXX")
cd "$stage"
for spec in "$@"; do
  [[ "$spec" =~ ^([a-f0-9]{64}):([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)@([a-f0-9]{40}):([.A-Za-z0-9_/-]+)$ ]]
  hash=${BASH_REMATCH[1]} repository=${BASH_REMATCH[2]} commit=${BASH_REMATCH[3]} file=${BASH_REMATCH[4]}
  name=${file##*/}
  [[ ! -e "$name" && "$name" != manifest && "$name" != config.json && "$name" != fleet.json ]]
  timeout 60 gh api "repos/$repository/contents/$file?ref=$commit" \
    -H 'Accept: application/vnd.github.raw' > "$name"
  printf '%s  %s\n' "$hash" "$name" >> manifest
done
printf '{"label":"%s","identity":"%s","sha":"%s","mode":"%s","first":%s}\n' \
  "$label" "$identity" "$revision" "$mode" "$first" > config.json
base64 --decode <<< "$fleet" > fleet.json
sha256sum config.json fleet.json >> manifest
sha256sum --check --status manifest
node --no-warnings -e 'require("node:sqlite")'
chmod 700 supervisor.py
# Bad cleanup settings must stop here, not in the first pass.
env -u CLEANUP_SETTINGS node --input-type=module -e 'import { loadSettings } from "./settings.mjs"; loadSettings()'
# Identity, host name, configured files and conflicting services, before anything is active.
python3 -I supervisor.py preflight
# The service launcher stays put. Each iteration resolves the active release.
launcher() {
  local action=$1 interval=$2
  cat > "$root/$action.sh.new" <<SCRIPT
#!/bin/bash
umask 077
export PATH="\$HOME/.local/bin:/.sprite/bin:/usr/local/bin:/usr/bin:/bin"
while true; do
  python3 -I "\$HOME/.local/state/nightly-cleanup/current/supervisor.py" $action
  sleep $interval
done
SCRIPT
  chmod 700 "$root/$action.sh.new"
  mv -T "$root/$action.sh.new" "$root/$action.sh"
}
launcher tick 60
if [[ "$(python3 -I -c 'import json; print(json.load(open("fleet.json"))["collector"])')" == "$label" ]]; then
  launcher collect 240
fi
ln -s "$stage" "$stage/active"
mv -Tf "$stage/active" "$root/current"
# A service started here must not inherit this rollout's locks.
python3 -I supervisor.py install 7>&- 8>&- 9>&-
printf 'installed %s %s %s\n' "$label" "$revision" "$mode"
