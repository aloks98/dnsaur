#!/bin/sh
set -eu
export LC_ALL=C
case "$1" in
    amd64) cpu=x86_64; machine="Advanced Micro Devices X86-64" ;;
    arm64) cpu=aarch64; machine=AArch64 ;;
    *) exit 1 ;;
esac
out=/tmp/out
mkdir "$out"
cp root.key sources.lock "$out/"
for file in unbound-*/LICENSE musl-*/COPYRIGHT openssl-*/LICENSE.txt libevent-*/LICENSE expat-*/COPYING; do
    printf '\n--- %s ---\n' "$file" >>"$out/NOTICE"
    cat "$file" >>"$out/NOTICE"
done
for tool in unbound unbound-checkconf unbound-control; do
    "$cpu-linux-gnu-strip" -o "/tmp/$tool" unbound-*/"$tool"
    readelf -h "/tmp/$tool" | grep -F "$machine"
    if readelf -l -d "/tmp/$tool" | grep -E 'INTERP|NEEDED'; then
        echo "Dynamic dependency in $tool" >&2
        exit 1
    fi
    gzip -n -9 -c "/tmp/$tool" >"$out/$tool.gz"
    (cd /tmp && sha256sum "$tool") >>"$out/SHA256SUMS"
    stat -c "%s $tool" "/tmp/$tool" >>"$out/SIZES"
done

# Exercise the installed tools as an unprivileged user, with no external network.
run() {
    if [ "$(uname -m)" = "$cpu" ]; then
        "$@"
    else
        "qemu-$cpu" "$@"
    fi
}
cd /tmp
cat >test.conf <<'CONF'
server:
    interface: 127.0.0.1@15353
    username: ""
    chroot: ""
    directory: "/tmp"
    pidfile: ""
    use-syslog: no
    trust-anchor-file: "/tmp/out/root.key"
remote-control:
    control-enable: yes
    control-interface: "/tmp/control.sock"
CONF
run ./unbound-checkconf test.conf
run ./unbound -d -c test.conf &
pid=$!
for i in $(seq 1 100); do
    if [ -S control.sock ]; then break; fi
    sleep 0.1
done
run ./unbound-control -c test.conf status
run ./unbound-control -c test.conf stop
wait "$pid"
