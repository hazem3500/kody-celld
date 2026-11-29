# oz-box Kody image: this fork's kody-celld build (BASE) + the oz-box celld fork binary.
# Build steps and the rollback tag: oz/BUILD.md.
ARG BASE
FROM ${BASE}
COPY celld /usr/local/bin/celld
ARG KODY_FORK_COMMIT=unknown
LABEL org.opencontainers.image.title="kody-celld (hazem3500 fork, MCP tool profiles) + oz-box celld 0.6.2+pr2" \
      zem.kody.fork="hazem3500/kody-celld" zem.kody.commit="${KODY_FORK_COMMIT}" \
      zem.celld.commit="1341861aad21e49e36aa34789ac92bd57b4393e5" zem.celld.version="0.6.2+pr2" \
      zem.celld.sha256="936000c9b2d27494c49af39dc94e18091cd1d516c10de4381069b925d71e6d38"
