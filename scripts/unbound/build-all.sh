#!/bin/sh
set -eu
# Forgejo's Docker driver accepts only one platform per invocation.
for arch in amd64 arm64; do
    docker buildx build --platform "linux/$arch" \
        --output "type=local,dest=${1:?output directory}/linux_$arch" scripts/unbound
done
