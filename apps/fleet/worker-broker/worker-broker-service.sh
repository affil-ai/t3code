#!/bin/bash
# Keeper service: the worker broker for permanent Sprites. The keeper restarts it when
# it exits (for example after ~/.config/worker-broker/config.json is enabled or disabled).
set -u
umask 077
exec "$HOME/ops/worker-broker/worker-broker" serve >> "$HOME/ops/services/logs/worker-broker.log" 2>&1
