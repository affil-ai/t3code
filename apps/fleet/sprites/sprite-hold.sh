#!/usr/bin/env bash
# Keeps a Sprite awake by holding a request open: sprite-hold.sh <name> <public host> <minutes>
name="$1"; host="$2"; end=$(( $(date +%s) + ${3:-20} * 60 ))
while [ "$(date +%s)" -lt "$end" ]; do
  curl -s -o /dev/null -m 620 "https://$host/__hold/$(cat "$HOME/.config/sprites/$name.hold")" || sleep 5
done
