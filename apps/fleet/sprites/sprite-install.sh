#!/usr/bin/env bash
# Runs on a Sprite after the bundle is dropped: the bundled home files, agent CLIs, the project
# checkout, T3 settings and the helper services. Safe to run again. Private setup goes in the guest
# hooks pre-install (before the project is cloned) and post-install (before T3 restarts).
set -euo pipefail
# Node: Sprites 1 ships it under /.sprite/languages, Sprites 2 through mise.
NODE_BIN="$(ls -d /.sprite/languages/node/nvm/versions/node/*/bin 2>/dev/null | tail -1 || true)"
[ -x "$NODE_BIN/node" ] || NODE_BIN="$(dirname "$(mise which node 2>/dev/null || command -v node)")"
export PATH="$HOME/.local/bin:$NODE_BIN:$PATH"
# The front proxy: its own service on Sprites 1; on Sprites 2 the Sprite URL serves the "http" service.
FRONT=t3-front; timeout 10 sprite-env info 2>/dev/null | grep -q '"cluster_id"' && FRONT=http
step() { printf '%s %s\n' "$(date +%T)" "$*"; }
fleet="$HOME/.config/sprite-fleet"; . "$fleet/guest.env"
project="$HOME/$FLEET_PROJECT_DIR"
drop="$HOME/.drop"
hook() { if [ -e "$fleet/hooks/$1" ]; then step "$1 hook"; "$fleet/hooks/$1" "$drop/x"; fi; }
service() { # <name> <command>
  timeout 20 sprite-env services list 2>/dev/null | grep -q "\"$1\"" ||
    timeout 20 sprite-env services create "$1" --cmd "$2" --dir "$HOME" --env "HOME=$HOME,PATH=$PATH" >/dev/null 2>&1 || true
}

step "unpack"
[ -f "$drop/bundle.tgz" ] || { echo "no bundle"; exit 1; }
rm -rf -- "${drop:?}/x"; mkdir -p "$drop/x"; tar -xzf "$drop/bundle.tgz" -C "$drop/x"
cp -a "$drop/x/home/." "$HOME/"
mkdir -p "$HOME/.local/bin" "$(dirname "$project")"
hook pre-install

step "agent tools"
installed="$HOME/.local/share/sprite-fleet/agent-packages"
if [ -n "$FLEET_AGENT_PACKAGES" ] && [ "$(cat "$installed" 2>/dev/null)" != "$FLEET_AGENT_PACKAGES" ]; then
  read -ra packages <<< "$FLEET_AGENT_PACKAGES"
  npm install --global --prefix "$HOME/.local" --silent "${packages[@]}"
  mkdir -p "$(dirname "$installed")"; printf '%s\n' "$FLEET_AGENT_PACKAGES" > "$installed"
fi

step "project"
if [ -z "$FLEET_PROJECT_REPO" ]; then
  # A sandbox with no repository of its own still gets a folder T3 can open.
  [ -d "$project/.git" ] || git init --quiet --initial-branch "$FLEET_PROJECT_BRANCH" "$project"
else
  [ -d "$project/.git" ] || git clone --quiet --branch "$FLEET_PROJECT_BRANCH" -- "$FLEET_PROJECT_REPO" "$project"
  # A refresh brings the checkout current, but only when it is on its branch with nothing uncommitted.
  if [ "$(git -C "$project" rev-parse --abbrev-ref HEAD)" = "$FLEET_PROJECT_BRANCH" ] && [ -z "$(git -C "$project" status --porcelain)" ]; then
    git -C "$project" pull --quiet --ff-only origin "$FLEET_PROJECT_BRANCH" || echo "pull failed; keeping $(git -C "$project" rev-parse --short HEAD)"
  fi
fi
if [ -n "$FLEET_PROJECT_INSTALL" ]; then
  step "project install"
  install_project() { (cd "$project" && bash -c "$FLEET_PROJECT_INSTALL"); }
  # A large install can be killed while a Sprite is still growing its memory; try once more.
  install_project || { step "project install again"; install_project; }
fi
# Registering it twice is refused, which is fine.
t3 project add --base-dir "$HOME/.t3" --title "$FLEET_PROJECT_TITLE" "$project" >/dev/null 2>&1 || true

step "t3 settings"
python3 -I - "$drop/x/t3-settings.json" "$HOME/.t3/userdata/settings.json" <<'PY'
import json, os, sys
source, target = sys.argv[1:]
current = json.load(open(target)) if os.path.exists(target) else {}
new = json.load(open(source)) if os.path.exists(source) else dict(current)
# Tool servers added on this Sprite stay.
new["mcpServers"] = {**new.get("mcpServers", {}), **current.get("mcpServers", {})}
new["linkedEnvironmentsEnabled"] = True
fd = os.open(target + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w") as f:
    json.dump(new, f, indent=2)
os.replace(target + ".tmp", target)
PY

step "services"
if node --check "$drop/x/t3-front.mjs"; then install -m 644 "$drop/x/t3-front.mjs" "$HOME/t3-front.mjs"; fi
install -m 755 "$drop/x/sprite-memguard.sh" "$HOME/.local/bin/sprite-memguard"
install -m 755 "$drop/x/sprite-verify.sh" "$HOME/.local/bin/sprite-verify"
install -m 755 "$drop/x/sprite-dev-url.sh" "$HOME/.local/bin/dev-url"
install -m 755 "$drop/x/sprite-autosync.sh" "$HOME/.local/bin/sprite-autosync"
service memguard "$HOME/.local/bin/sprite-memguard"
service autosync "$HOME/.local/bin/sprite-autosync"
# Sprites 2 only: an always-on Sprite never sleeps, so a dev server nobody uses is ended.
if [ "$FRONT" = http ]; then
  install -m 755 "$drop/x/sprite-devreaper.sh" "$HOME/.local/bin/sprite-devreaper"
  service devreaper "$HOME/.local/bin/sprite-devreaper"
fi
hook post-install
rm -rf -- "${HOME:?}/.drop"

step "restart t3"
# T3 reads its settings and environment at start. The front proxy depends on T3, and a service that
# something depends on refuses to restart, so stop the proxy first. This cuts the connection that
# reports this log for a few seconds.
timeout 15 sprite-env services stop "$FRONT" >/dev/null 2>&1 || true
timeout 30 sprite-env services restart t3 >/dev/null 2>&1 || true
timeout 15 sprite-env services start "$FRONT" >/dev/null 2>&1 || true
step "done"
