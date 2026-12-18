# oz-box Kody image: this fork's kody-celld build (BASE) + the oz-box celld fork binary.
# Build steps and the rollback tag: oz/BUILD.md.
ARG BASE
FROM ${BASE}
COPY celld /usr/local/bin/celld
ARG KODY_VERSION=unknown
ARG KODY_FORK_COMMIT=unknown
ARG NODE_BASE_IMAGE=unknown
LABEL org.opencontainers.image.title="kody-celld ${KODY_VERSION} (hazem3500 fork, MCP OAuth prefers DCR) + oz-box celld 0.6.2+pr2" \
      org.opencontainers.image.version="${KODY_VERSION}" \
      org.opencontainers.image.revision="${KODY_FORK_COMMIT}" \
      zem.kody.fork="hazem3500/kody-celld" zem.kody.version="${KODY_VERSION}" zem.kody.commit="${KODY_FORK_COMMIT}" \
      zem.kody.upstream="ghcr.io/kody-hq/kody-celld:0.2.19@sha256:ece8688fe7249db0282ba218a9072be1f3d4b9116fb89011426e3fb9a7f124f7" \
      zem.base.image="${NODE_BASE_IMAGE}" \
      zem.celld.commit="1341861aad21e49e36aa34789ac92bd57b4393e5" zem.celld.version="0.6.2+pr2" \
      zem.celld.sha256="936000c9b2d27494c49af39dc94e18091cd1d516c10de4381069b925d71e6d38"
