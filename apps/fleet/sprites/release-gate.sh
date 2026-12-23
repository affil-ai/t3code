#!/bin/bash
# Executed by release-job.sh after installing at the pushed head. The fleet's gate.sh hook alone owns
# recording, concurrency, scope and pass criteria. This part proves which commit it ran for: the
# clean checkout and the live pull request must both be at that commit before and after.
#   release-gate.sh <pull request> <full sha> <text of gate.sh>
# gate.sh runs in the checkout with the same first two arguments and may call check_head before it
# starts work. Its status is the job's: 0 pass, 1 fail, 2 missing, 3 running, 77 unreadable record.
set -euo pipefail
pr=$1 sha=$2 gate=$3
[[ "$pr" =~ ^[1-9][0-9]*$ && "$sha" =~ ^[0-9a-f]{40}$ && -n "$gate" ]]
check_head() {
  local head changes ref
  head=$(git rev-parse HEAD) || exit 76
  changes=$(git status --porcelain) || exit 76
  ref=$(git ls-remote --exit-code origin "refs/pull/$pr/head") || exit 76
  [[ "$head" == "$sha" && -z "$changes" && "$ref" == "$sha"$'\t'"refs/pull/$pr/head" ]] || exit 76
}
export pr sha
export -f check_head
check_head
rc=0
bash -c "$gate" gate.sh "$pr" "$sha" || rc=$?
check_head
exit "$rc"
