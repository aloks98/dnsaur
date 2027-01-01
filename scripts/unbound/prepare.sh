#!/bin/sh
# Always rebuild from the pinned inputs. BuildKit can reuse unchanged stages.
set -eu
cd "$(dirname "$0")/../.."
assets=internal/unbound/bundle/assets
docker buildx build --platform linux/amd64,linux/arm64 \
    --output "type=local,dest=$assets" scripts/unbound
for target in linux_amd64 linux_arm64; do
    cmp scripts/unbound/sources.lock "$assets/$target/sources.lock"
    cmp scripts/unbound/root.key "$assets/$target/root.key"
done
