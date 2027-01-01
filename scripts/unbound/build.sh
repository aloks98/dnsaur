#!/bin/sh
set -eu
case "$1" in
    amd64) cpu=x86_64 ;;
    arm64) cpu=aarch64 ;;
    *) echo "Unsupported Unbound architecture: $1" >&2; exit 1 ;;
esac
export LC_ALL=C SOURCE_DATE_EPOCH=1704067200
export REALGCC=$cpu-linux-gnu-gcc AR=$cpu-linux-gnu-ar RANLIB=$cpu-linux-gnu-ranlib
jobs=$(nproc)
if [ "$jobs" -gt 8 ]; then jobs=8; fi
export MAKEFLAGS="-s -j$jobs"
prefix=/opt/musl
(
    cd musl-*/
    CC=$REALGCC ./configure --target="$cpu-linux-musl" --prefix="$prefix" --disable-shared --enable-wrapper=gcc
    make install
)
for dir in linux asm-generic "$cpu-linux-gnu/asm"; do
    ln -s "/usr/include/$dir" "$prefix/include/"
done
export CC=$prefix/bin/musl-gcc
export CFLAGS="-O2 -fstack-protector-strong -ffunction-sections -fdata-sections"
export LDFLAGS="-static -Wl,--gc-sections"
(
    cd openssl-*/
    ./Configure "linux-$cpu" --prefix="$prefix" --libdir=lib no-shared no-module no-dso no-tests no-apps no-docs
    make build_libs
    make install_dev
)
(
    cd libevent-*/
    ./configure --build="$(gcc -dumpmachine)" --host="$cpu-linux-musl" --prefix="$prefix" \
        --disable-shared --disable-openssl --disable-samples --disable-libevent-regress
    make install
)
# Only unbound-anchor links Expat, but configure still checks for its headers.
cp expat-*/lib/expat*.h "$prefix/include/"
(
    cd unbound-*/
    ./configure --build="$(gcc -dumpmachine)" --host="$cpu-linux-musl" --enable-fully-static \
        --disable-shared --disable-flto --disable-pie --with-ssl="$prefix" \
        --with-libevent="$prefix" --with-libexpat="$prefix"
    make unbound unbound-checkconf unbound-control
)
