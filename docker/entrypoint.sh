#!/usr/bin/env bash
set -euo pipefail

NYM_ID="${NYM_CLIENT_ID:-veildesk}"
NYM_PORT="${NYM_SOCKS5_PORT:-1080}"
APP_PORT="${PORT:-4180}"
WARMUP_MAX_SEC="${WARMUP_MAX_SEC:-25}"
NYM_PROVIDER="${NYM_PROVIDER:-}"
FALLBACK_NYM_PROVIDER="BLi6E7FJe9vs2xtuaK7TEWspkf2WQoiyH1gy5fWrT4P5.3VHEiZTHNx8j7T34vyuyvnEne3Cn6dUeowcmpkgPSohC@5kkm8izPLTckhzeLUdB4sRbRCTfG6RH8sBWAAPtDT3YW"

export FAIL_CLOSED="true"
export NYM_MODE="socks5"
export NYM_SOCKS5_URL="socks5h://127.0.0.1:${NYM_PORT}"

NYM_PID=""
NODE_PID=""

cleanup() {
  echo "[veildesk] Shutting down processes..."
  if [ -n "${NODE_PID}" ]; then
    kill "${NODE_PID}" 2>/dev/null || true
    wait "${NODE_PID}" 2>/dev/null || true
  fi
  if [ -n "${NYM_PID}" ]; then
    kill "${NYM_PID}" 2>/dev/null || true
    wait "${NYM_PID}" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

# Start the HTTP API FIRST (strictly fail-closed on PORT) so Render/Docker port scanners
# always lock onto APP_PORT (HTTP) rather than NYM_PORT (SOCKS5).
echo "[veildesk] Launching VeilDesk server first on ${HOST:-0.0.0.0}:${APP_PORT} (FAIL_CLOSED=${FAIL_CLOSED}, NYM_SOCKS5_URL=${NYM_SOCKS5_URL})..."
node server/app.mjs &
NODE_PID=$!

for i in $(seq 1 20); do
  if ! kill -0 "${NODE_PID}" 2>/dev/null; then
    echo "[veildesk] ERROR: VeilDesk Node server exited early during boot."
    wait "${NODE_PID}"
    exit 1
  fi
  if nc -z 127.0.0.1 "${APP_PORT}" >/dev/null 2>&1; then
    echo "[veildesk] VeilDesk HTTP server bound on port ${APP_PORT} (${i}s)."
    break
  fi
  sleep 1
done

if [ ! -f "${HOME}/.nym/socks5-clients/${NYM_ID}/config/config.toml" ]; then
  if [ -z "${NYM_PROVIDER}" ]; then
    echo "[veildesk] Discovering active Nym Network Requester from validator.nymtech.net..."
    DISCOVERED_PROVIDER="$(node -e '
      fetch("https://validator.nymtech.net/api/v1/nym-nodes/described", { signal: AbortSignal.timeout(10000) })
        .then((r) => r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status)))
        .then((d) => {
          const list = Array.isArray(d) ? d : (d?.data || []);
          const nr = list.find((n) => n?.description?.declared_role?.exit_nr && n?.description?.network_requester?.address)
            || list.find((n) => n?.description?.network_requester?.address);
          const addr = nr?.description?.network_requester?.address || "";
          if (addr) process.stdout.write(addr);
        })
        .catch(() => {});
    ' 2>/dev/null || true)"
    if [ -n "${DISCOVERED_PROVIDER}" ]; then
      NYM_PROVIDER="${DISCOVERED_PROVIDER}"
      echo "[veildesk] Selected live Nym Network Requester: ${NYM_PROVIDER}"
    else
      NYM_PROVIDER="${FALLBACK_NYM_PROVIDER}"
      echo "[veildesk] WARN: Directory lookup unavailable; falling back to verified nl1.nymgateway.com provider."
    fi
  fi

  echo "[veildesk] Initializing nym-socks5-client id=${NYM_ID} provider=${NYM_PROVIDER}..."
  if ! nym-socks5-client init --id "${NYM_ID}" --provider "${NYM_PROVIDER}" --port "${NYM_PORT}"; then
    echo "[veildesk] WARN: nym-socks5-client init failed; API remains strictly fail-closed."
  fi
fi

if [ -f "${HOME}/.nym/socks5-clients/${NYM_ID}/config/config.toml" ]; then
  echo "[veildesk] Starting single-container Nym SOCKS5 sidecar on 127.0.0.1:${NYM_PORT}..."
  nym-socks5-client run --id "${NYM_ID}" &
  NYM_PID=$!

  echo "[veildesk] Waiting up to ${WARMUP_MAX_SEC}s for SOCKS5 port 127.0.0.1:${NYM_PORT}..."
  elapsed=0
  until nc -z 127.0.0.1 "${NYM_PORT}" >/dev/null 2>&1; do
    if ! kill -0 "${NYM_PID}" 2>/dev/null; then
      echo "[veildesk] WARN: nym-socks5-client exited during warmup. API remains strictly fail-closed."
      NYM_PID=""
      break
    fi
    if [ "${elapsed}" -ge "${WARMUP_MAX_SEC}" ]; then
      echo "[veildesk] WARN: Nym SOCKS5 warmup exceeded ${WARMUP_MAX_SEC}s; API remains fail-closed until ready."
      break
    fi
    sleep 1
    elapsed=$((elapsed + 1))
  done
fi

wait "${NODE_PID}"
