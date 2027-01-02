#!/usr/bin/env bash
# Keep preview expiry independent of worker reaping and agent sessions.
set -u
umask 077
while true; do
  "$HOME/.local/bin/preview-sprite" reap || echo "Preview cleanup pending" >&2
  sleep 60
done
