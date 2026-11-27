# =============================================================================
# ournotes-player — Production Multi-Stage Dockerfile
# =============================================================================
# Build (default international mirrors):
#   docker build -t ournotes-player .
#
# Build (China mirror acceleration — rsproxy.cn + npmmirror.com):
#   docker build --build-arg BUILD_MIRROR=cn -t ournotes-player .
# =============================================================================

# Uses Microsoft's Playwright Ubuntu Noble image which bundles Node 22 + full Chromium
# (with WebGL/Vulkan/ANGLE support, avoiding Ubuntu's snap Chromium wrapper).
# docker/entrypoint.sh dynamically discovers /ms-playwright/chromium-*/chrome-linux*/chrome
# so minor base image bumps never break or fall back to headless-shell.
ARG PLAYWRIGHT_IMAGE=mcr.microsoft.com/playwright:v1.63.0-noble
ARG BUILD_MIRROR=global

# -----------------------------------------------------------------------------
# Stage 1: Builder — install Node workspace dependencies & compile Rust exporter
# -----------------------------------------------------------------------------
FROM ${PLAYWRIGHT_IMAGE} AS builder

ARG BUILD_MIRROR=global
ARG DEBIAN_FRONTEND=noninteractive

WORKDIR /app

# Install native C/C++ build toolchain for Rust N-API & workspace crates
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential \
      ca-certificates \
      curl \
      pkg-config \
    && rm -rf /var/lib/apt/lists/*

# Install Rust stable toolchain (required for edition = "2024")
ENV CARGO_HOME=/root/.cargo \
    RUSTUP_HOME=/root/.rustup \
    PATH="/root/.cargo/bin:${PATH}"

RUN set -eux; \
    if [ "${BUILD_MIRROR}" = "cn" ]; then \
      export RUSTUP_DIST_SERVER="https://rsproxy.cn"; \
      export RUSTUP_UPDATE_ROOT="https://rsproxy.cn/rustup"; \
      curl --proto '=https' --tlsv1.2 -fsSL https://rsproxy.cn/rustup-init.sh \
        | sh -s -- -y --profile minimal --default-toolchain stable; \
      mkdir -p "${CARGO_HOME}"; \
      printf '%s\n' \
        '[source.crates-io]' \
        'replace-with = "rsproxy-sparse"' \
        '[source.rsproxy-sparse]' \
        'registry = "sparse+https://rsproxy.cn/index/"' \
        '[net]' \
        'git-fetch-with-cli = true' \
        > "${CARGO_HOME}/config.toml"; \
    else \
      curl --proto '=https' --tlsv1.2 -fsSL https://sh.rustup.rs \
        | sh -s -- -y --profile minimal --default-toolchain stable; \
    fi; \
    rustc --version && cargo --version

# Install Node workspace dependencies (cache-friendly layer)
COPY package.json package-lock.json ./
COPY host/package.json ./host/package.json

ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

RUN set -eux; \
    if [ "${BUILD_MIRROR}" = "cn" ]; then \
      npm config set registry https://registry.npmmirror.com/; \
    else \
      npm config set registry https://registry.npmjs.org/; \
      sed -i 's|https://registry\.npmmirror\.com/|https://registry.npmjs.org/|g' package-lock.json; \
    fi; \
    npm ci --no-audit --no-fund

# Copy project source and build native Rust N-API addon + CLI
COPY host ./host
COPY src ./src
COPY scripts ./scripts
COPY schema ./schema
COPY native ./native

RUN npm run build:rust \
    && test -f /app/native/ournotes-export-rs/target/release/ournotes-export-napi.node \
    && test -x /app/native/ournotes-export-rs/target/release/ournotes-export-rs \
    && npm prune --omit=dev

# -----------------------------------------------------------------------------
# Stage 2: Runtime — Chromium + GPU/VAAPI/QSV + FFmpeg + CJK fonts
# -----------------------------------------------------------------------------
FROM ${PLAYWRIGHT_IMAGE} AS runtime

ARG DEBIAN_FRONTEND=noninteractive

WORKDIR /app

# Enable Ubuntu multiverse (for intel-media-va-driver-non-free on amd64) and install
# Mesa Vulkan/EGL/GL, Intel VAAPI/QSV, system FFmpeg, CJK fonts, and healthcheck tools.
RUN set -eux; \
    if [ -f /etc/apt/sources.list.d/ubuntu.sources ] && ! grep -q 'multiverse' /etc/apt/sources.list.d/ubuntu.sources; then \
      sed -i 's/^Components: \(.*\)$/Components: \1 multiverse/' /etc/apt/sources.list.d/ubuntu.sources; \
    fi; \
    apt-get update; \
    ARCH="$(dpkg --print-architecture)"; \
    INTEL_PKGS=""; \
    if [ "${ARCH}" = "amd64" ]; then \
      INTEL_PKGS="libdrm-intel1 intel-media-va-driver-non-free libmfx-gen1.2 libvpl2"; \
    fi; \
    apt-get install -y --no-install-recommends \
      libgl1-mesa-dri \
      libegl1 \
      libgles2 \
      libgbm1 \
      mesa-vulkan-drivers \
      vainfo \
      ${INTEL_PKGS} \
      ffmpeg \
      fonts-noto-cjk \
      curl \
      ca-certificates \
    && fc-cache -f \
    && rm -rf /var/lib/apt/lists/*

# Copy built artifacts and production dependencies from builder
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/host ./host
COPY --from=builder /app/src ./src
COPY --from=builder /app/scripts ./scripts
COPY --from=builder /app/schema ./schema
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/native/ournotes-export-rs/target/release/ournotes-export-napi.node ./native/ournotes-export-rs/target/release/ournotes-export-napi.node
COPY --from=builder /app/native/ournotes-export-rs/target/release/ournotes-export-rs ./native/ournotes-export-rs/target/release/ournotes-export-rs
COPY config.example.yaml ./config.example.yaml
COPY voices.example.yaml ./voices.example.yaml
COPY personas ./personas
COPY docker/entrypoint.sh /usr/local/bin/docker-entrypoint.sh

RUN sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh \
    && chmod +x /usr/local/bin/docker-entrypoint.sh /app/native/ournotes-export-rs/target/release/ournotes-export-rs \
    && mkdir -p /app/output /app/cache

ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    OURNOTES_FFMPEG=/usr/bin/ffmpeg \
    OURNOTES_HOST=0.0.0.0 \
    OURNOTES_PORT=9881 \
    OURNOTES_ASSETS_CLOUD_ONLY=true \
    MALLOC_ARENA_MAX=2 \
    MALLOC_MMAP_THRESHOLD_=131072

EXPOSE 9881

HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 \
  CMD curl -fsS http://127.0.0.1:9881/api/v1/health || exit 1

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "host/main.js"]
