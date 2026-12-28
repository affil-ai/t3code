#!/usr/bin/env bash
# Sent to one host by the private transport. It accepts no path from the caller.
set -euo pipefail
[[ "$(<"$HOME/.t3/userdata/environment-id")" == "$2" ]]
exec python3 -I "$HOME/.local/state/nightly-cleanup/current/supervisor.py" read "$@"
