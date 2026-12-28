#!/usr/bin/env bash
# On the main machine: link this T3 server to a Sprite with full access and print its environment
# id. A link to an earlier identity of the same host is replaced.
#   sprite-link.sh <name>
set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd)/sprite-lib.sh"
name="${1:?usage: sprite-link.sh <name>}"
use_backend "$name"
host="$(cat "$SPRITES_CFG/$name.host")"
want="$(on "$name" 'cat ~/.t3/userdata/environment-id' | tr -dc 'a-f0-9-')"
[ -n "$want" ] || die "T3 in $name has no environment id"
env="$(link_sprite "$name" "$host" "$want")" && [ "$env" = "$want" ] || die "link failed"
echo "$env"
