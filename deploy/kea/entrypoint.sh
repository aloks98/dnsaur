#!/bin/sh
# Start Kea before dnsaur and forward shutdown signals to both processes.
set -e

# 750 is Kea's own packaging convention for this directory, and here both
# processes are root, so nothing else needs to reach it.
mkdir -p /run/kea /var/lib/kea
chmod 750 /run/kea

# Report engine failures through dnsaur's DHCP status.
kea-dhcp4 -c /etc/kea/kea-dhcp4.conf &
kea_pid=$!

# Bound the wait so the dashboard can report an unreachable engine.
waited=0
while [ ! -S /run/kea/kea.sock ] && [ "$waited" -lt 30 ]; do
	waited=$((waited + 1))
	sleep 1
done
if [ ! -S /run/kea/kea.sock ]; then
	echo "kea-dhcp4 has not opened /run/kea/kea.sock after ${waited}s; starting dnsaur anyway" >&2
fi

# Keep the shell as PID 1 to forward signals.
dnsaur "$@" &
dnsaur_pid=$!
trap 'kill -TERM "$dnsaur_pid" "$kea_pid" 2>/dev/null' INT TERM

# A signal can interrupt wait before the child exits.
set +e
wait "$dnsaur_pid"
status=$?
if [ "$status" -gt 128 ]; then
	wait "$dnsaur_pid"
	status=$?
fi
# The engine outlives dnsaur by exactly as long as it takes to flush.
kill -TERM "$kea_pid" 2>/dev/null
wait "$kea_pid"
exit "$status"
