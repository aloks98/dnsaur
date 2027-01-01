#!/bin/sh
# Only run in the disposable Debian build stage.
set -eu
test "$PWD" = /build
echo 'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/20261229T000000Z/ trixie main' >/etc/apt/sources.list.d/build.list
echo 'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian-security/20261229T000000Z/ trixie-security main' >>/etc/apt/sources.list.d/build.list
mv /etc/apt/sources.list.d/debian.sources /tmp/
export DEBIAN_FRONTEND=noninteractive
apt-get -o Acquire::Retries=3 update
apt-get -o Acquire::Retries=3 install -y --no-install-recommends ca-certificates curl make perl \
    linux-libc-dev gcc gcc-aarch64-linux-gnu gcc-x86-64-linux-gnu qemu-user
