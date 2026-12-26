FROM node:22-bookworm-slim

ARG NYM_RELEASE_TAG=nym-binaries-v2026.24-kyoto
ARG NYM_SOCKS5_URL_BIN="https://github.com/nymtech/nym/releases/download/${NYM_RELEASE_TAG}/nym-socks5-client"

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      netcat-openbsd \
    && rm -rf /var/lib/apt/lists/*

# Fetch official nym-socks5-client Linux binary (override NYM_SOCKS5_URL_BIN at build if pinning a newer release)
RUN curl -fsSL "${NYM_SOCKS5_URL_BIN}" -o /usr/local/bin/nym-socks5-client \
    && chmod 755 /usr/local/bin/nym-socks5-client

RUN useradd --create-home --shell /bin/bash veildesk
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY contracts/ ./contracts/
COPY server/ ./server/
COPY web/ ./web/
COPY docker/entrypoint.sh /usr/local/bin/veildesk-entrypoint.sh
RUN chmod 755 /usr/local/bin/veildesk-entrypoint.sh \
    && chown -R veildesk:veildesk /app

USER veildesk

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=4180
ENV NYM_MODE=socks5
ENV NYM_SOCKS5_URL=socks5h://127.0.0.1:1080
ENV FAIL_CLOSED=true
ENV ALLOW_DIAGNOSTIC_CLEARNET_BENCHMARK=false

EXPOSE 4180

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD curl -fsS http://127.0.0.1:${PORT}/api/health >/dev/null || exit 1

ENTRYPOINT ["/usr/local/bin/veildesk-entrypoint.sh"]
