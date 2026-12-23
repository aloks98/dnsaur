# Development

See also: [`README.md`](../README.md) · [`docs/architecture.md`](architecture.md)

## Prerequisites

- **Go 1.26** (matches `go.mod` and CI).
- **Node `^20.19.0 || >=22.12.0`** (Vite 8's engines range) **and pnpm**
  (`corepack enable`), for the web dashboard. CI runs Node 24; Node 20 is
  past end-of-life, so prefer 22+ locally. See
  [`web/README.md`](../web/README.md) for the dashboard's own dev
  workflow, scripts, and Playwright smoke test.
- **Docker**, only if you want to run the Postgres-backed tests.
  `internal/store`, `internal/zones` and `internal/app` each use
  `testcontainers-go` to spin up a real Postgres and skip automatically when
  Docker isn't available; set `DNSAUR_TEST_POSTGRES_DSN` to point them at one
  you already run instead. `internal/store` runs its whole suite on both
  drivers; `internal/zones` and `internal/app` run only the cases where
  connection or transaction behaviour could differ — the reload, the transfer
  and stub installs, the concurrent refreshes, and in `internal/app` the
  routing-table windows and the cache invalidation that hangs off them. The
  container, the migrated template database and the per-test copy taken from
  it all live in `internal/storetest`, so a package that needs Postgres calls
  `storetest.Start` from its `TestMain` and `storetest.Database` from its
  fixture rather than growing a fourth copy of the scaffolding.
  `DNSAUR_TEST_REQUIRE_POSTGRES=1` turns "no Postgres, its halves will skip"
  from a line on stderr into a failed run — set it where Postgres is not
  optional, which is what CI does.
- **golangci-lint v2.12** for linting (matches the version pinned in CI).

## Build

```sh
cd web && pnpm install && pnpm build && cd ..   # dashboard first — go:embed needs web/dist
go build ./cmd/dnsaur
```

`go build` also works with no prior `pnpm build` (`web/dist/.gitkeep` keeps
the embed from failing on a fresh checkout), but the binary then serves
API-only — every dashboard route returns 404 until real assets exist in
`web/dist`. Fine for backend work, not for anything dashboard-facing.

### Container image

`Dockerfile` at the repo root builds both halves itself — Node 24 for
`web/dist`, then Go 1.26 with `CGO_ENABLED=0` — so it needs neither a local
toolchain nor a prior `pnpm build`:

```sh
docker build --build-arg VERSION="$(git describe --tags --always)" -t dnsaur:local .
```

Both architectures at once, the way a release builds it. The Go stage stays
on the native toolchain and cross-compiles (`--platform=$BUILDPLATFORM` plus
`GOARCH`), so arm64 costs a compile rather than an emulated one:

```sh
docker buildx build --platform linux/amd64,linux/arm64 -t dnsaur:local .
```

The final stage is `gcr.io/distroless/static-debian12:nonroot`: no shell and
no package manager, so `docker exec … sh` is not available for poking
around. [`docs/configuration.md`](configuration.md) covers running it —
what the entrypoint deliberately does *not* pass, and why port 53 is
published rather than bound.

`Dockerfile.kea` is the same binary with the DHCP engine beside it — Alpine
edge for Kea 3.0 and its hook packages, `deploy/kea/entrypoint.sh` starting
`kea-dhcp4` with `deploy/kea/kea-dhcp4.conf` and then becoming dnsaur. It
shares the two build stages verbatim with `Dockerfile`:

```sh
docker build -f Dockerfile.kea -t dnsaur-kea:local .
```

The Kea variant is a local build. Nexus Releaser publishes the standard
image from `Dockerfile`.
[`docs/configuration.md`](configuration.md#dhcp) covers running it, which
needs host networking.

## Test

```sh
go test ./...          # full suite; the Postgres halves skip without Docker
go test -race ./...    # what CI runs

cd web && pnpm test    # dashboard component tests (Vitest)
cd web && pnpm exec vite --host 0.0.0.0   # dashboard dev server with hot reload, /api proxied to 127.0.0.1:8380
cd web && DNSAUR_API=http://127.0.0.1:8395 pnpm exec vite --host 0.0.0.0   # …proxied to another instance, e.g. a branch over a scratch data dir
cd web && pnpm test:e2e  # Playwright smoke test against the real embedded build
```

### A real Kea for the DHCP test

`internal/dhcp` runs against `keatest`'s fake control socket, which answers
whatever a test tells it to. `TestRealEngine`
(`internal/dhcp/kea_real_test.go`) is the one that does not: it renders a
scope, `config-set`s it into a live `kea-dhcp4`, adds a lease, reads it back
through `lease4-get-page`, deletes it and asks for `status-get`. It skips
unless `DNSAUR_TEST_KEA_SOCKET` names a control socket the test process can
read and write, so `go test ./...` is unaffected.

It also renders two classes and two pools and runs three real DHCP
exchanges against the engine: a class member, a PXE client and a plain
client. This checks Kea's option precedence and the guarded open pool (see
architecture.md, Classes and pools). The exchanges run on the interface
named by `DNSAUR_TEST_KEA_IFACE` (`eth0` by default), which must be on
Docker's default bridge, 172.17.0.0/16, because that is the subnet the test
renders. `DNSAUR_TEST_KEA_IFACE=none` still does the `config-set` but skips
the exchanges; use it against an engine on this machine.

CI's `test-kea` job starts one from the Debian package in a throwaway
container and runs the compiled test inside it, next to the socket (the
runner's Docker daemon does not share the job's filesystem, so nothing is
bind mounted). The same thing by hand, with the config CI uses
(`ci/kea/kea-dhcp4.conf`):

```sh
CGO_ENABLED=0 go test -c -o /tmp/kea.test ./internal/dhcp/
docker create --name kea-ci debian:trixie-slim \
  sh -c 'set -e
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq
    apt-get install -y --no-install-recommends kea-dhcp4-server
    mkdir -p /run/kea /var/lib/kea /var/log/kea
    chmod 750 /run/kea
    exec kea-dhcp4 -c /etc/kea-ci/kea-dhcp4.conf'
docker cp ci/kea kea-ci:/etc/kea-ci
docker cp /tmp/kea.test kea-ci:/kea.test
docker start kea-ci
until docker exec kea-ci test -S /run/kea/kea.sock; do sleep 1; done   # the apt-get is the wait
docker exec -e DNSAUR_TEST_KEA_SOCKET=/run/kea/kea.sock kea-ci /kea.test -test.run Real -test.v
docker rm -f kea-ci
```

Against an engine on this machine, `DNSAUR_TEST_KEA_SOCKET=/run/kea/kea.sock
go test -race -count=1 -run Real ./internal/dhcp/` does the same from the
checkout; the socket must be one the test process can read and write, and
its path is capped at 107 bytes, which rules out anything under a deep
worktree. The test replaces
the engine's whole configuration, so point it at a throwaway engine and never
at one serving a segment.

**This assumes the runner executes jobs on the Docker host**, because the
`-v /tmp/kea-ci:/run/kea` bind mount puts the socket somewhere the job's own
filesystem can see. A runner that runs its jobs inside a container of their
own (socket-mounted DinD) shares no `/tmp` with the engine, and the first run
hangs at "Wait for the control socket".

If that happens, the fix is to give the job the engine's volume instead of
the host's path: start the container with a named volume or `VOLUME` at
`/run/kea`, run the job step with `--volumes-from kea-ci`, and point
`DNSAUR_TEST_KEA_SOCKET` at `/run/kea/kea.sock` — the path inside both
containers rather than on the host.

## Lint

```sh
golangci-lint run
go vet ./...

cd web && pnpm oxlint src/ && pnpm format:check && pnpm typecheck
```

Linters enabled: `staticcheck`, `errcheck`, `ineffassign`, `unused`,
`misspell` (see `.golangci.yml`). The dashboard uses `oxlint`/`oxfmt`, not
eslint/prettier.

`oxlint` 1.82 added the React Compiler rules — `react(purity)`,
`react(refs)`, `react(set-state-in-effect)`, `react(immutability)`,
`react(incompatible-library)` — to the `correctness` category
`.oxlintrc.json` treats as errors. The dashboard satisfies all of them
except one, which is not about our code: `react(incompatible-library)` is a
statement about TanStack Table, whose `useReactTable()` returns functions
React Compiler cannot memoize safely. The rule has no options, and the
query log's grid is rnui's `DataGrid`, whose props *are* a
`Table<TData>` — so there is nothing to change short of replacing the
design system's grid. It also costs nothing today: this project does not
run the React Compiler, so the memoization the rule is warning about is not
happening either way.

There is one `// oxlint-disable-next-line react/incompatible-library`
comment above that `useReactTable(` call in `src/pages/queries.tsx`, and
nothing in the config: a line directive names the one call it excuses and
disappears with it, where a config override would go on silently covering
whatever that file grew next. Deleting the comment puts the error straight
back, which is the point — it is load-bearing, not decoration.

## CI

Forgejo Actions runs a small `changes` job on each PR and push to `main`.
[`ci/changes.sh`](../ci/changes.sh) compares the full PR with its merge base
or the push with its previous tip. Renames count at both paths. A missing
comparison or a change to the CI workflow or filter runs every job.

| Changed inputs | Jobs selected after `changes` |
| --- | --- |
| Documentation | None |
| Nexus workflow, contract, script or GoReleaser config | Release file checks inside `changes` |
| Dashboard code or dependencies | `web`, `e2e` |
| Frontend unit tests, Vitest or oxlint/oxfmt config | `web` |
| Go code, embedded API spec or database migrations | `checks`, `test`, `e2e` |
| Go tests or fixtures | `checks`, `test` |
| Shared upstream grammar fixture | `web`, `test` |
| Go lint configuration | `checks` |
| Kea CI configuration | `test-kea` |

Changes to DHCP, `dnssrv`, storage or Go module files also select `test-kea`.
Multiple changes select the union of their jobs.

- **`web`** (runner label `tiny-no-docker`): checkout, Node 24 + pnpm
  setup, `pnpm lint`, `format:check`, `typecheck`, `pnpm test` (Vitest),
  then `pnpm build` — the real `web/dist` is uploaded as an artifact for the
  jobs below.
- **`checks`** (runner label `tiny-no-docker`): checkout, Go 1.26 setup,
  `golangci-lint` v2.12, `go vet ./...`, and a `CGO_ENABLED=0` build. The Go
  build and module caches are cached explicitly, keyed on the `go.sum` hash
  with a `restore-keys` fallback, rather than through `setup-go`'s built-in
  cache — that one has no fallback, so a dependency bump misses it outright
  and leaves `golangci-lint` compiling the whole module from nothing on the
  smallest runner.
- **`test`** (runner label `medium`): checkout, Go 1.26 setup,
  `go test -race -cover -count=1 ./...` with
  `DNSAUR_TEST_REQUIRE_POSTGRES=1`, so a run where the Postgres halves
  skipped fails instead of going green on a stderr line nobody reads.
  `-count=1` because a race suite served from the build cache detects
  nothing — `go test` replays the previous PASS without running the binary,
  and an intermittent race never gets the chance to show. The per-package
  coverage lines are written to the job summary; nothing gates on the
  number.
- **`test-kea`** (runner label `medium`): starts `kea-dhcp4` from the
  Debian trixie package in a `debian:trixie-slim` container with
  `ci/kea/kea-dhcp4.conf`, waits for its control socket to appear in the
  bind-mounted `/tmp/kea-ci`, and runs
  `go test -race -count=1 -run Real ./internal/dhcp/` against it. The
  container is always removed, and its log is printed either way — a
  failure here is usually something Kea said about the rendered config. See
  "A real Kea for the DHCP test" above.
- **`e2e`** (runner label `medium`, `continue-on-error: true`): checkout,
  Go + Node/pnpm setup, downloads `web-dist` or builds the dashboard locally
  when the web job skipped, installs
  Chromium (`npx playwright install --with-deps chromium`), runs the
  Playwright smoke test (`web/e2e/smoke.spec.ts`) against a real built
  `dnsaur` binary, and always uploads `web/playwright-report` +
  `web/test-results` (traces) so a failure leaves something to look at.
  Best-effort, not a hard merge gate — a runner without reliable network
  access to fetch Chromium shouldn't block everything else.

`checks` and `test` deliberately **do not** depend on `web`: the Go side
builds and tests fine against the committed `web/dist/.gitkeep` placeholder
(no Go test asserts on real dashboard assets), so a frontend hiccup can
never silently skip backend verification on a PR. Only `e2e` genuinely
consumes the `web-dist` artifact.

## Release

`.goreleaser.yaml` describes the bare-metal artifacts: `linux/amd64` and
`linux/arm64` builds of `./cmd/dnsaur`, a `.tar.gz` each, and a `.deb` and
`.rpm` each. The packages install the binary to `/usr/bin/dnsaur`,
`contrib/dnsaur.service` to `/usr/lib/systemd/system/`, and
`contrib/dnsaur.example.yaml` to `/etc/dnsaur/dnsaur.yaml` as a conffile, so
an upgrade never overwrites an edited config. The unit runs under
`DynamicUser=` with `StateDirectory=dnsaur` and gets port 53 from
`AmbientCapabilities=CAP_NET_BIND_SERVICE` — no account to create, no
`setcap` on the binary. Only the tarball path needs
`setcap cap_net_bind_service=+ep ./dnsaur`, since it comes with no unit.

Check and exercise it locally. `pnpm build` first, or the packaged binaries
embed an empty `web/dist` and serve API-only — the release workflow builds
the dashboard for the same reason:

```sh
go run github.com/goreleaser/goreleaser/v2@v2.18.1 check
cd web && pnpm install && pnpm build && cd ..
go run github.com/goreleaser/goreleaser/v2@v2.18.1 release --snapshot --clean --skip=publish
```

### Publishing with Nexus Releaser

[Nexus Releaser](https://releaser.nexus.e412.in) owns version selection,
tags, release notes, and publication. The [release contract](../nexus-release.json)
requires the six files above and one multi-architecture image at
`registry.nexus.e412.in/aloks98/dnsaur:vX.Y.Z`.

1. Confirm that Forgejo Actions is enabled and `nexus-releaser` (user ID
   `39`) has **Write** access. In the owner's **Settings → Authorized
   Integrations**, check that the existing Releaser integration's
   `repository_id` rule includes `"50"` for dnsaur. Preserve the other
   approved IDs and conditions in the [Nexus onboarding guide](https://outline.nexus.e412.in/doc/nexus-release-projects-with-releaser-wESN5hAjYg).
2. Add `aloks98/dnsaur` in Releaser, tracking `main`, or choose **Sync from
   Forgejo**. The reviewed commit needs a successful `changes` push job.
   Each of `web`, `checks`, `test` and `test-kea` must have passed or been
   marked skipped by Forgejo. Missing results block publication.
3. Prepare a draft or choose **Update draft to latest commit**. Review the
   source, version, notes, destinations, [workflow](../.forgejo/workflows/nexus-release.yaml)
   and [build script](../scripts/nexus-release-build.sh). Approve the configuration
   on first use and whenever the contract or workflow changes.
4. Choose **Release** in Releaser. It creates the tag and dispatches the
   workflow at the reviewed commit. Wait for **Released** before using the
   image or [Forgejo release assets](https://git.nexus.e412.in/aloks98/dnsaur/releases).

The bot dispatches the workflow at the version tag. The verified helper
uses the automatic Forgejo job token for Releaser claims and callbacks.
It requests short-lived package credentials through Forgejo Actions OIDC
and supplies the build with a temporary Docker configuration. A personal
dispatch fails the integration's actor rule.

GoReleaser packages the reserved version with its dashboard embedded.
Buildx pushes a unique candidate from the same Dockerfile used locally.
Nexus verifies the candidates, promotes the image, and attaches the
packages and archives to the Forgejo release.
Deployments are separate.

For a failed attempt, keep the candidates and use the recovery action
offered by Releaser. A retry uses the original source, workflow, helper
and version. Migrating a release to OIDC requires a new version from the
updated commit.

## Commit and PR conventions

This repo uses [Conventional Commits](https://www.conventionalcommits.org/)
(`feat:`, `fix:`, `docs:`, `chore:`, etc.) for **both** individual commit
messages and pull request titles.

## Repo layout

See [`docs/architecture.md`](architecture.md) for the full package map and
middleware pipeline. Short version: `cmd/dnsaur` is the entry point,
`internal/*` holds everything else, and `web/` holds the React dashboard —
built independently (`pnpm build`) and embedded into the Go binary via
`//go:embed` (see `web/embed.go`).

## Specs

Design specs for each phase of work live under `docs/superpowers/specs/`.
That's where the "why" behind a feature is recorded — check there before
re-deriving intent from code. The step-by-step implementation plans that
built each milestone were removed once executed; they remain in git
history before 2026-09-09 if one is ever needed.
