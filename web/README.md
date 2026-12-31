# dnsaur web

The dnsaur dashboard: a React SPA embedded into the `dnsaur` Go binary and
served by `internal/api` alongside the REST API.

## Stack

- [Vite](https://vite.dev) 8 + React 19 + TypeScript (strict)
- [Tailwind CSS](https://tailwindcss.com) 4 via `@tailwindcss/vite`
- [shadcn/ui](https://ui.shadcn.com) with [Base UI](https://base-ui.com).
  Components live in `src/components/ui`. Both themes use the shared color,
  typography and spacing tokens in `src/styles/dnsaur-theme.css`. Run
  `pnpm exec shadcn add <component>` from `web` to add components. Review
  diffs when updating existing components to preserve DNSaur styling.
- React Hook Form controllers with shadcn fields, TanStack Table and Virtual
  for the Query Log, and ECharts for Dashboard traffic
- [TanStack Query](https://tanstack.com/query) for server state, React
  Router for client routing
- [oxlint](https://oxc.rs/docs/guide/usage/linter.html) + `oxfmt` for
  lint/format (not eslint/prettier), [Vitest](https://vitest.dev) +
  Testing Library for tests. `.oxlintrc.json` runs the `correctness`
  category plus three rules named explicitly — `no-console` and both
  `react-hooks` rules — so a category reshuffle can't quietly turn the
  stale-closure check off, and the `eslint-disable` comments in the tree
  suppress rules that are actually on.

## Prerequisites

- Node `^20.19.0 || >=22.12.0` (Vite 8's engines range). CI runs Node 24;
  Node 20 is past end-of-life, so prefer 22+.
- pnpm (`corepack enable` or install directly)

## Develop

Two processes, in two terminals, from the repo root:

```sh
# Terminal 1 — the API/DNS server the dashboard talks to.
go build ./cmd/dnsaur
DNSAUR_HTTP_LISTEN=127.0.0.1:8380 ./dnsaur

# Terminal 2 — the dashboard itself, with hot reload.
cd web
pnpm install
pnpm dev       # http://127.0.0.1:5280, proxies /api to http://127.0.0.1:8380
```

Open `http://127.0.0.1:5280` — Vite's dev server proxies every `/api`
request to the `dnsaur` process on `:8380` (see `vite.config.ts`), so the
dashboard has a live backend without needing a production build on every
change. `DNSAUR_DNS_LISTEN` defaults to `:53`, which needs root/
`CAP_NET_BIND_SERVICE` to bind — for local dashboard dev you don't care
about DNS resolution itself, so either run as root, or also set
`DNSAUR_DNS_LISTEN=127.0.0.1:8353` (or similar) to avoid that entirely.

## Scripts

| Command | Purpose |
|---|---|
| `pnpm dev` | Vite dev server (port 5280, proxies `/api`) |
| `pnpm build` | Typecheck (`tsc -b`) + production build to `dist/` |
| `pnpm preview` | Preview the production build locally |
| `pnpm typecheck` | Typecheck only, no emit |
| `pnpm lint` | `oxlint src e2e *.config.ts` |
| `pnpm format` / `pnpm format:check` | `oxfmt --write` / `--check` on `src e2e *.config.ts` |
| `pnpm test` / `pnpm test:watch` | Vitest (component tests), once or in watch mode |
| `pnpm test:e2e` | Playwright smoke test against the real embedded build — see below |

Before committing, both gates need to pass:

```sh
cd web && pnpm test && pnpm lint && pnpm format:check && pnpm typecheck && pnpm build
go test -race ./... && ~/go/bin/golangci-lint run ./...
```

## Data layer

`src/api/types.ts` hand-mirrors the Go API's request/response shapes and
`src/api/client.ts` is a thin typed `fetch` wrapper that throws `ApiError`
(status + `{error}` body) on non-2xx. There's no codegen — the API and the
dashboard live in one repo, so a contract change touches both together.

Each resource gets a hook in `src/hooks/` over TanStack Query. **Those hooks
are pure data access: they deliberately carry no toasts and no `onError`.**
Error handling belongs at the call site, because the same hook serves callers
that need to report failure differently — `useDeleteList` names the list's URL
when the Filtering page uses it, while the setup wizard's bulk create reports a
partial-failure count instead. Putting a toast in the hook would be wrong for
one caller and duplicated for the other.

So, by layer:

- **Mutations** — the component passes `onError` to `mutate`/`mutateAsync` with
  a message naming what failed. Bulk operations use `Promise.allSettled` and
  report per-item outcomes (see `pages/settings.tsx`'s save).
- **Queries** — the component renders the failure: a destructive alert when
  there's no data to show (`isError && data === undefined`), or a
  non-destructive `StaleDataAlert` **above** still-valid content when a
  background refetch fails, so a blipped poll never replaces good data.
- **App-global** — the only cross-cutting handler is in `lib/query-client.ts`:
  a 401 from any query or mutation revalidates `me` once, and if the session is
  really gone the auth gate falls back to Login and per-session cache is
  dropped.

## Build + embed

`index.html` loads one classic script before the bundle:
`public/theme-boot.js`, which puts the stored (or OS-preferred) theme on
`<html>` so a dark install doesn't paint light first. It is a file rather
than an inline block because the served CSP is `script-src 'self'` with no
`'unsafe-inline'` — an inline script would work in `pnpm dev` and be
silently blocked in the real binary.

`pnpm build` produces `web/dist/`, which `web/embed.go` embeds via
`//go:embed all:dist` and exposes as `web.Dist() fs.FS`. The Go binary
serves it through `internal/api.StaticHandler` (mounted on non-`/api`
paths) with an `index.html` fallback for client-side routes, gzip
compression, and browser hardening headers (CSP, `nosniff`,
`Referrer-Policy`, `X-Frame-Options`). `go build` works even without a
prior `pnpm build` — `dist/.gitkeep` keeps the directory present so the
embed never fails — but the binary then serves API-only: with no
`index.html` to fall back to, every dashboard route returns 404 until real
assets exist there. CI builds the real assets before the `e2e` job runs.

See [`../docs/development.md`](../docs/development.md) for the Go side.

## End-to-end smoke test (Playwright)

`e2e/smoke.spec.ts` drives the *real* embedded build — not the Vite dev
server — through the app's critical path: first-run setup (create the
admin account), log out and back in through the real login page, add a
local DNS record and see it listed, then toggle dark mode and confirm it
survives a reload. `playwright.config.ts`'s `webServer` builds the actual
`dnsaur` binary (`e2e/run-server.sh`, `CGO_ENABLED=0 go build ./cmd/dnsaur`)
and runs it against a fresh temp SQLite DB on `127.0.0.1:8381` (DNS on
`127.0.0.1:8354`) — ports distinct from the dev workflow above so this can
run alongside a `pnpm dev` session. Every run starts from a clean, unset-up
instance (`reuseExistingServer: false` and a fresh temp data dir each time),
since the test's first step *is* the first-run setup wizard.

```sh
pnpm build          # make sure dist/ reflects current source first
npx playwright install --with-deps chromium   # once, downloads the browser
pnpm test:e2e
```

This needs a Chromium binary and Go toolchain on `PATH`; it is **not**
part of the `pnpm test`/`pnpm build` gate above and does not run inside the
`web` CI job (see `.forgejo/workflows/ci.yml`'s `e2e` job, which installs
Chromium itself on a `medium` runner) — run it locally before a release, or
rely on CI's `e2e` job, which is best-effort (network access to download
Chromium isn't guaranteed on every runner) rather than a hard merge gate.
