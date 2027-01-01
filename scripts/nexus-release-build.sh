#!/usr/bin/env bash
# The Nexus helper has checked the source, workflow and plan before calling us.
set -euo pipefail
: "${NEXUS_PLAN:?}" "${NEXUS_OUTPUT:?}" "${NEXUS_VERSION:?}" "${NEXUS_SOURCE_SHA:?}"

tag="v$NEXUS_VERSION"
if [[ "$(git rev-parse --verify "refs/tags/$tag^{commit}")" != "$NEXUS_SOURCE_SHA" ]]; then
  echo "Expected $tag to point to the reviewed source." >&2
  exit 1
fi

release=$(jq -er '.releaseId' "$NEXUS_PLAN")
image=$(jq -ec '.config.artifacts[] | select(.id == "image" and .kind == "oci")' "$NEXUS_PLAN")
repository=$(jq -er '.repository' <<<"$image")
platforms=$(jq -er '.platforms | join(",")' <<<"$image")

# The dashboard is embedded in both native binaries at compile time.
(
  cd web
  # On a mounted checkout pnpm can put its store in the Git worktree.
  # Use the workflow's private temp directory for both pnpm commands.
  export pnpm_config_store_dir="${TMPDIR:?}/pnpm-store"
  pnpm install --frozen-lockfile
  pnpm build
  test -s dist/index.html
)

# Buildx needs a named context for a Docker-in-Docker endpoint with TLS.
context=default
if [[ -n "${DOCKER_CERT_PATH:-}" ]]; then
  context=dnsaur-release
  docker context create "$context" --docker \
    "host=${DOCKER_HOST:?},ca=$DOCKER_CERT_PATH/ca.pem,cert=$DOCKER_CERT_PATH/cert.pem,key=$DOCKER_CERT_PATH/key.pem"
fi
builder=$(docker buildx create --driver docker-container "$context")
trap 'docker buildx rm "$builder" || true' EXIT

# The GoReleaser hook uses the same Buildx cache as the image.
export BUILDX_BUILDER="$builder"
# Use the reserved tag even if multiple tags point at this commit. Snapshot
# mode would embed a development version in both the server and its packages.
GORELEASER_CURRENT_TAG="$tag" go run github.com/goreleaser/goreleaser/v2@v2.18.1 \
  release --clean --skip=publish

# GoReleaser uses the release filenames. The helper reads by artifact ID.
jq -er --arg version "$NEXUS_VERSION" '
  .config.artifacts[] | select(.kind == "binary") |
  [.id, (.file | split("{version}") | join($version))] | @tsv
' "$NEXUS_PLAN" |
  while IFS=$'\t' read -r id file; do
    install -m 0644 "dist/$file" "$NEXUS_OUTPUT/$id"
  done

# Only the helper can promote this candidate to the final version tag.
docker buildx build --builder "$builder" --platform "$platforms" \
  --build-arg "VERSION=$NEXUS_VERSION" \
  --label "org.opencontainers.image.revision=$NEXUS_SOURCE_SHA" \
  --provenance=false --tag "$repository:nexus-$release-image" --push .
