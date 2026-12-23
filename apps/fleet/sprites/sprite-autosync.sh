#!/bin/bash
# Keeps this machine's primary project checkout on the tip of its branch: every 15 minutes it
# fetches and fast-forwards, and nothing else. It never discards anything: a checkout that is on
# another branch, has uncommitted changes or has local commits is left alone, with the reason in
# ~/autosync.log. Chats work in their own worktrees; this is for whatever reads the primary checkout.
#
# The guest hook autosync runs as `autosync start` once, before the first pass, and as
# `autosync pass` after each pass, with the checkout as its second argument.
fleet="$HOME/.config/sprite-fleet"; log="$HOME/autosync.log"
say() { last="$(tail -1 "$log" 2>/dev/null | cut -d' ' -f2-)"; [ "$last" = "$*" ] || echo "$(date -u +%FT%TZ) $*" >> "$log"; }
hook() { [ ! -e "$fleet/hooks/autosync" ] || "$fleet/hooks/autosync" "$1" "$repo" >> "$log" 2>&1 || say "autosync hook failed on $1"; }
settings() { . "$fleet/guest.env" 2>/dev/null && repo="$HOME/$FLEET_PROJECT_DIR" branch="$FLEET_PROJECT_BRANCH"; }
sync_checkout() {
  [ -d "$repo/.git" ] && [ -n "$FLEET_PROJECT_REPO" ] || return 0
  if [ "$(git -C "$repo" rev-parse --abbrev-ref HEAD 2>/dev/null)" != "$branch" ]; then say "skip: not on $branch"
  elif [ -n "$(git -C "$repo" status --porcelain --untracked-files=no 2>/dev/null)" ]; then say "skip: uncommitted changes"
  elif ! timeout 120 git -C "$repo" fetch -q origin "$branch" 2>/dev/null; then say "skip: fetch failed"
  elif [ "$(git -C "$repo" rev-list --count "origin/$branch..HEAD")" != 0 ]; then say "skip: local commits not on origin/$branch"
  elif [ "$(git -C "$repo" rev-parse HEAD)" != "$(git -C "$repo" rev-parse "origin/$branch")" ]; then
    if git -C "$repo" merge -q --ff-only "origin/$branch" 2>/dev/null; then say "ok: at $(git -C "$repo" rev-parse --short HEAD)"; else say "skip: fast-forward failed"; fi
  fi
}
settings && hook start
while true; do
  # Read again each time: the settings can be replaced while this runs.
  if settings; then sync_checkout; hook pass; else say "skip: no guest settings"; fi
  [ -f "$log" ] && [ "$(wc -l < "$log")" -gt 2000 ] && tail -500 "$log" > "$log.tmp" && mv "$log.tmp" "$log"
  sleep "${AUTOSYNC_SECONDS:-900}"
done
