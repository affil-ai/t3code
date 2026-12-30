#!/usr/bin/env bash
# Service command for a Sprite: sprite-service.sh TICK_SERVICE CONFLICTS check|install NAME SCRIPT
# TICK_SERVICE names the cleanup loop's service. CONFLICTS is a comma list of older
# cleanup services which must not exist, or "" for none.
set -euo pipefail
tick=$1 conflicts=$2 action=$3 service=$4 script=$5
[[ "$service" != nightly-tick ]] || service=$tick
for name in "$service" ${conflicts//,/ }; do [[ "$name" =~ ^[a-z0-9][a-z0-9-]*$ ]]; done
services=$(timeout 20 sprite-env services list)
for name in ${conflicts//,/ }; do
  if grep -Fq "\"$name\"" <<< "$services"; then exit 1; fi
done
case "$action" in
  check) ;;
  install)
    grep -Fq "\"$service\"" <<< "$services" ||
      timeout 30 sprite-env services create "$service" --cmd "$script" --dir "$HOME" \
        --env "HOME=$HOME,PATH=$PATH" ;;
  *) exit 64 ;;
esac
