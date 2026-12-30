# Compiler only: turns Blood code into native and wasm binaries. Never deployed.
FROM node:24-bookworm-slim AS node

FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates clang-20 lld-20 curl git xz-utils binaryen \
    && rm -rf /var/lib/apt/lists/* \
    && ln -s /usr/bin/clang-20 /usr/local/bin/clang \
    && ln -s /usr/bin/wasm-ld-20 /usr/local/bin/wasm-ld
COPY --from=node /usr/local/bin/node /usr/local/bin/node
ENV HOME=/home/build PATH=/home/build/.blood/bin:/usr/local/bin:/usr/bin:/bin
RUN mkdir -p $HOME && curl -fsSL --proto '=https' -o /tmp/install.sh \
      https://github.com/anomalyco/blood/raw/v0.0.19/tools/install/install.sh \
    && echo '2e2c0e901fda87443130bc45e69678974c581a466e645b441b3dc0d0dfe44ab8  /tmp/install.sh' | sha256sum -c - \
    && sh /tmp/install.sh --version 0.0.19 && rm /tmp/install.sh
# The compiler itself is only published for Haswell and newer, so here it runs in qemu's user mode, which has AVX2. The
# programs it starts (clang, wasm-ld) run natively. On a newer processor blood-real is used as it is.
RUN apt-get update && apt-get install -y --no-install-recommends qemu-user time && rm -rf /var/lib/apt/lists/*
COPY blood-wrap.sh /usr/local/bin/blood
ENV PATH=/usr/local/bin:/home/build/.blood/bin:/usr/bin:/bin
RUN blood --version && clang --version | head -1 && wasm-ld --version && node --version && chmod -R a+rwX $HOME
WORKDIR /work
