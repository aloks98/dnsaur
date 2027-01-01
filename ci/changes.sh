#!/usr/bin/env bash
# Print Forgejo job outputs for the entire PR or push, including deleted paths.
set -euo pipefail

base=${PUSH_BEFORE:-}
head=${GITHUB_SHA:-}
if [[ ${GITHUB_EVENT_NAME:-} == pull_request ]]; then
  head=${PR_HEAD:-}
  base=$(git merge-base "${PR_BASE:-}" "$head" 2>/dev/null) || base=
fi

files=$(mktemp)
trap 'rm -f "$files"' EXIT
if [[ -z "$base" || -z "$head" ]] ||
    ! git diff --no-renames --name-only -z "$base" "$head" -- > "$files"; then
  echo "Comparison unavailable, running the full suite." >&2
  printf '%s\0' .forgejo/workflows/ci.yml > "$files"
fi

web=false
checks=false
test=false
kea=false
unbound=false
e2e=false
release=false
while IFS= read -r -d '' path; do
  case "$path" in
    .forgejo/workflows/ci.yml|ci/changes.sh)
      web=true
      checks=true
      test=true
      kea=true
      unbound=true
      e2e=true
      release=true
      break
      ;;
    .forgejo/workflows/nexus-release.yaml|nexus-release.json|scripts/nexus-release*|.goreleaser.yaml)
      release=true
      ;;
    .golangci.*) checks=true ;;
    ci/kea/*) kea=true ;;
    internal/upstream/testdata/grammar.json)
      test=true
      web=true
      ;;
    *.md|web/.gitignore) ;;
    *.go|go.mod|go.sum|go.work|go.work.sum|cmd/*|internal/*|web/dist/*)
      checks=true
      test=true
      case "$path" in
        internal/unbound/*|internal/dnstest/*|internal/upstream/*|internal/dnssrv/*|go.mod|go.sum|go.work|go.work.sum)
          unbound=true ;;
      esac
      case "$path" in
        internal/dhcp/*|internal/dnssrv/*|internal/store/*|go.mod|go.sum|go.work|go.work.sum)
          kea=true ;;
      esac
      case "$path" in
        *_test.go|*/testdata/*) ;;
        *) e2e=true ;;
      esac
      ;;
    web/*.test.ts|web/*.test.tsx|web/vitest.config.*|web/.ox*) web=true ;;
    web/*)
      web=true
      e2e=true
      ;;
  esac
done < "$files"

echo "web=$web"
echo "checks=$checks"
echo "test=$test"
echo "kea=$kea"
echo "unbound=$unbound"
echo "e2e=$e2e"
echo "release=$release"
