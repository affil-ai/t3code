#!/bin/bash
set -u
umask 077
while true; do
  "$HOME/.local/bin/release-sprite" reap || echo "Release worker cleanup pending"
  sleep 60
done
