# syntax=docker/dockerfile:1

# Build and test the target helpers on the build host.
FROM --platform=$BUILDPLATFORM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS native
WORKDIR /build
COPY scripts/unbound/toolchain.sh ./
RUN sh toolchain.sh
COPY scripts/unbound/sources.lock scripts/unbound/fetch.sh ./
RUN sh fetch.sh
COPY scripts/unbound/build.sh ./
ARG TARGETARCH
RUN --network=none sh build.sh "$TARGETARCH"

COPY scripts/unbound/root.key scripts/unbound/package.sh ./
USER nobody
RUN --network=none sh package.sh "$TARGETARCH"

# Build the dashboard before Go embeds web/dist.
FROM --platform=$BUILDPLATFORM node:24-alpine AS web
WORKDIR /web
RUN corepack enable
COPY web/package.json web/pnpm-lock.yaml web/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY web/ ./
RUN pnpm build

# Cross-compile on the build host to avoid emulation.
FROM --platform=$BUILDPLATFORM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
COPY --from=web /web/dist ./web/dist
ARG TARGETOS
ARG TARGETARCH
COPY --from=native /tmp/out/ ./internal/unbound/bundle/assets/linux_${TARGETARCH}/
ARG VERSION=dev
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH \
    go build -tags bundled_unbound -trimpath -ldflags "-s -w -X main.Version=${VERSION}" -o /out/dnsaur ./cmd/dnsaur
# The distroless runtime has no shell to create /data.
RUN mkdir -p /out/data

FROM gcr.io/distroless/static-debian12:nonroot
ARG VERSION=dev
LABEL org.opencontainers.image.title="dnsaur" \
      org.opencontainers.image.description="Self-hosted DNS server with per-client blocklist filtering, authoritative zones, a query log and a web dashboard" \
      org.opencontainers.image.source="https://github.com/aloks98/dnsaur" \
      org.opencontainers.image.documentation="https://github.com/aloks98/dnsaur/blob/main/README.md" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.version="${VERSION}"
COPY --from=build /out/dnsaur /dnsaur
COPY --from=build --chown=65532:65532 /out/data /data
# An explicit -config would require a file even for environment-only installs.
WORKDIR /data
VOLUME /data
ENV DNSAUR_DATA_DIR=/data
EXPOSE 53/udp 53/tcp 8080 853 443
ENTRYPOINT ["/dnsaur"]
