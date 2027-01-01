FROM --platform=$BUILDPLATFORM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS native
WORKDIR /build
COPY toolchain.sh ./
RUN sh toolchain.sh
COPY sources.lock fetch.sh ./
RUN sh fetch.sh
COPY build.sh ./
ARG TARGETARCH
RUN --network=none sh build.sh "$TARGETARCH"

COPY root.key package.sh ./
USER nobody
RUN --network=none sh package.sh "$TARGETARCH"

FROM scratch
COPY --from=native /tmp/out/ /
