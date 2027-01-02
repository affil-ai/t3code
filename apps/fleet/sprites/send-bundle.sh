#!/usr/bin/env bash
# Runs on the main machine. Packs the guest scripts, and whatever the bundle hook adds, and posts
# them to the Sprite's one-time drop address, which starts the install there. The bundle may hold
# credentials: it is never printed, and it is deleted afterwards.
#   send-bundle.sh https://<sprite>.sprites.app/__oneshot/<nonce>
set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd)/sprite-lib.sh"
url="${1:?drop address}"
[[ "$url" =~ ^https://[a-z0-9.-]+/__oneshot/[a-f0-9]{32,}$ ]] || die "unexpected drop address"
umask 077
scratch="$(mktemp -d)"; trap 'rm -rf -- "${scratch:?}"' EXIT
work="$scratch/content"; mkdir -p "$work/home"
if has_hook bundle; then run_hook bundle "$work"; fi
# After the hook, so it cannot replace a guest script by accident.
for f in sprite-install.sh t3-front.mjs sprite-memguard.sh sprite-autosync.sh app-preview dev-proxy.mjs preview-install.sh sprite-verify.sh; do
  cp "$SPRITES_HERE/$f" "$work/"
done
tar -czf "$scratch/bundle.tgz" -C "$work" .
[ "$(stat -c %s "$scratch/bundle.tgz")" -le 20000000 ] || die "the bundle is over 20 MB"
curl -fsS -X POST --data-binary "@$scratch/bundle.tgz" -H 'content-type: application/octet-stream' "$url"; echo
