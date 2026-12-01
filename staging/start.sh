#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
umask 077
config_dir="${XDG_CONFIG_HOME:-$HOME/.config}/aubrion-staging"
mkdir -p "$config_dir"
key_file="$config_dir/relay.key"
if [ ! -s "$key_file" ]; then
  (set -C; node -p "require('node:crypto').randomBytes(32).toString('hex')" > "$key_file")
fi
export RELAY_SECRET="$(cat "$key_file")"
export AUBRION_STAGING=1 AUBRION_TEST_PANEL=1 PORT="${AUBRION_STAGING_PORT:-18080}"
exec node server.js
