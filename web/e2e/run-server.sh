#!/usr/bin/env bash
# Run the embedded dashboard for Playwright on dedicated loopback ports.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# Reuse a clean directory because exec replaces the shell before any exit trap can
# run.
work_dir="${TMPDIR:-/tmp}/dnsaur-e2e-$(id -u)"
rm -rf "$work_dir"
mkdir -p "$work_dir"
bin="$work_dir/dnsaur-e2e"

CGO_ENABLED=0 go build -C "$repo_root" -o "$bin" ./cmd/dnsaur

export DNSAUR_HTTP_LISTEN="127.0.0.1:8381"
# >1024 so this doesn't need root/CAP_NET_BIND_SERVICE — the smoke test
# never resolves anything over DNS, it only needs the server to start.
export DNSAUR_DNS_LISTEN="127.0.0.1:8354"
export DNSAUR_DATA_DIR="$work_dir/data"
export DNSAUR_LOG_LEVEL="error"

# Use an explicit empty config to isolate the test from local settings.
config="$work_dir/dnsaur-e2e.yaml"
: > "$config"
exec "$bin" -config "$config"
