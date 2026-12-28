#!/usr/bin/env bash
# Run on a new Sprites 2 host before base setup or fork reidentification.
# Both T3's service PATH and interactive shells already prefer ~/.local/bin.
set -euo pipefail
# Sprites 1 brings its own Node, and another platform's image may too. mise is how Sprites 2 pins one.
if [[ -d /.sprite/languages ]] || ! command -v mise >/dev/null; then
  [[ -d /.sprite/languages ]] || node -v >/dev/null
  echo "Node comes from the image"
  exit
fi
version=24.22.3
target="$HOME/.local/bin/node"
mkdir -p "$HOME/.local/bin"
if [[ -e "$target" || -L "$target" ]]; then
  [[ "$("$target" -v)" == "v$version" ]] || { echo "unexpected local Node" >&2; exit 1; }
else
  mise install "node@$version"
  binary="$(mise where "node@$version")/bin/node"
  [[ "$("$binary" -v)" == "v$version" ]]
  ln -s "$binary" "$target"
fi
hash -r
[[ "$(node -v)" == "v$version" ]]
[[ "$(bash -lc 'node -v')" == "v$version" ]]
echo "Node v$version"
