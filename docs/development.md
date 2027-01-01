# Development

Use Go 1.26, Node 24 and pnpm (version pinned in [package.json](../web/package.json)).
Use Conventional Commits for commits and PR titles.

## Build

```sh
git clone https://git.nexus.e412.in/aloks98/dnsaur.git
cd dnsaur/web
pnpm install --frozen-lockfile
pnpm build
cd ..
go build ./cmd/dnsaur
DNSAUR_DNS_LISTEN=127.0.0.1:5353 DNSAUR_HTTP_LISTEN=127.0.0.1:8080 ./dnsaur
```

Open `http://127.0.0.1:8080` and run `dig @127.0.0.1 -p 5353 example.org`.
Build the dashboard first so Go embeds `web/dist`. Without it a fresh build
serves only the API on HTTP. See [web development](../web/README.md) for
hot reload and Playwright.

### Build with Unbound

To embed the static Linux helpers, run the following from the repository
root after building the dashboard. Preparation requires Docker Buildx and
generates ignored assets for amd64 and arm64. The Go build selects only the
target architecture. Repeat preparation whenever the [native inputs](../scripts/unbound/README.md)
change.

```sh
sh scripts/unbound/prepare.sh
CGO_ENABLED=0 go build -tags bundled_unbound ./cmd/dnsaur
./dnsaur -unbound-info
```

The info command verifies executable sizes and checksums and prints source
versions and third-party notices. It exits before loading configuration.
Embedding the tools leaves DNS routing, caching and HA unchanged.

### Container image

Run `docker build -t dnsaur:local .` from the repository root. Substitute
`dnsaur:local` in the [Docker example](../README.md#docker). For DHCP use
[Docker with Kea](configuration.md#docker-with-kea).

## Test and lint

```sh
go test -race ./...
go vet ./...
golangci-lint run
cd web
pnpm test
pnpm lint
pnpm format:check
pnpm typecheck
pnpm build
```

- CI uses golangci-lint v2.12. PostgreSQL tests use Docker or
  `DNSAUR_TEST_POSTGRES_DSN`. Set `DNSAUR_TEST_REQUIRE_POSTGRES=1` to fail
  if PostgreSQL is unavailable.
- Real Kea tests **replace the engine configuration**. Use a disposable
  engine with the [CI config](../ci/kea/kea-dhcp4.conf) and run
  `DNSAUR_TEST_KEA_SOCKET=/run/kea/kea.sock go test -race -count=1 -run Real ./internal/dhcp/`.

## CI

[Forgejo Actions](../.forgejo/workflows/ci.yml) runs [changes](../ci/changes.sh)
on PRs and pushes to `main`. Documentation changes stop there. Dashboard and Go
changes select their respective checks. Runtime changes also select the
best-effort browser smoke test. DHCP, DNS server, storage and module changes
select Kea tests. A missing comparison or edited filter runs all jobs.

## Release

GoReleaser prepares both Unbound bundles with Docker Buildx before compiling
the Linux archives, DEBs and RPMs. Both Dockerfiles build the same helpers
from source. The [bundle workflow](../.forgejo/workflows/unbound.yml)
compares their inventories with the standalone executable on the runner.

After building the dashboard, test packaging locally with GoReleaser.

```sh
go run github.com/goreleaser/goreleaser/v2@v2.18.1 check
go run github.com/goreleaser/goreleaser/v2@v2.18.1 release --snapshot --clean --skip=publish
```

1. Check [Nexus Releaser onboarding](https://outline.nexus.e412.in/doc/nexus-release-projects-with-releaser-wESN5hAjYg).
   The bot needs write access and an authorized integration for dnsaur.
2. In [Releaser](https://releaser.nexus.e412.in), select the reviewed `main`
   commit. The release builds and publishes packages and the container image
   independently of CI results.
3. Review the draft version, notes, [contract](../nexus-release.json),
   [workflow](../.forgejo/workflows/nexus-release.yaml) and [build script](../scripts/nexus-release-build.sh).
   Choose **Release**. The bot creates the tag and dispatches the workflow.
4. The helper uses the Forgejo job token for callbacks and OIDC for short-lived
   registry access. Wait for **Released** before using the amd64 and arm64
   archives, DEBs, RPMs and multi-platform image.

On failure, keep the candidates and use Releaser's recovery action. Retries
reuse the original version, source and workflow. A changed workflow needs a
new release. Deployment is separate.
