#!/usr/bin/env bash
# Keeper service on the main machine. Check the npm tag even if a previous deployment was interrupted.
set -u
while true; do
  "$HOME/ops/sprites/sprite-nightly" --all || echo "$(date -u +%FT%TZ) incomplete nightly pass, retrying in 15 minutes" >&2
  sleep 900
done
