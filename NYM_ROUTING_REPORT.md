# VeilDesk — Nym Mixnet Routing & Fail-Closed Evidence Report

- **Generated At:** `2026-12-26T07:23:18.005Z`
- **Configured Proxy:** `socks5h://127.0.0.1:1080` (loopback-only enforced)
- **Local Nym Daemon Status:** `PENDING_NYM_DAEMON`
- **Fail-Closed Default:** `true`
- **IP Privacy Policy:** Raw host IPs are **never** persisted; only redacted `a.b.x.x` + truncated `sha256` hash are recorded.

## 1. Outbound Flow Breakdown

| Outbound Flow | Target Host | Transport Policy | Clearnet Allowed? | Status |
|---|---|---|---|---|
| BSC Testnet JSON-RPC (eth_blockNumber / eth_chainId / eth_getBalance / eth_call) | `data-seed-prebsc-1-s1.bnbchain.org` | MixnetTransport (socks5h:// loopback) | NO (Fail-Closed) | `FAIL_CLOSED_READY (PENDING_NYM_DAEMON)` |
| NEAR Intents 1Click Tokens (GET /v0/tokens) | `1click.chaindefuser.com` | MixnetTransport (socks5h:// loopback) | NO (Fail-Closed) | `FAIL_CLOSED_READY (PENDING_NYM_DAEMON)` |
| NEAR Intents 1Click Quote (POST /v0/quote) | `1click.chaindefuser.com` | MixnetTransport (socks5h:// loopback) | NO (Fail-Closed) | `FAIL_CLOSED_READY (PENDING_NYM_DAEMON)` |
| NEAR Intents 1Click Status (GET /v0/status) | `1click.chaindefuser.com` | MixnetTransport (socks5h:// loopback) | NO (Fail-Closed) | `FAIL_CLOSED_READY (PENDING_NYM_DAEMON)` |
| IP Echo Check | `api.ipify.org` | MixnetTransport (socks5h:// loopback) | NO (Fail-Closed) | `PENDING_NYM_DAEMON` |
| Clearnet Bootstrap Exception | `validator.nymtech.net, 127.0.0.1, ::1, localhost` | Explicit LeakGuard Allowlist | Bootstrap Only | `ALLOWLISTED` |

## 2. Source IP Echo Comparison (Redacted)

Endpoint: `https://api.ipify.org?format=json`
- **`ipDiffersFromClearnet`:** `PENDING_NYM_DAEMON`

| Path | Redacted IP | SHA-256 (12 hex) | Latency (ms) | Status |
|---|---|---|---|---|
| Clearnet Baseline (`diagnostic_clearnet_baseline`) | `PENDING_CI_CAPTURE` | `PENDING_CI_CAPTURE` | 367.2 | `MEASURED` |
| Nym Mixnet (`socks5h://127.0.0.1:1080`) | `PENDING_NYM_DAEMON` | `—` | — | `PENDING_NYM_DAEMON` |

## 3. Fail-Closed Bypass Audit (fetch + http/https + dns + raw TCP)

- **Overall Result:** `PASS`
- **Leaked Packets Observed:** `0`
- **Explicit Bootstrap Allowlist:** `validator.nymtech.net`, `127.0.0.1`, `::1`, `localhost`

| Negative Test | Target | Expected | Observed Error Code | Result |
|---|---|---|---|---|
| Dead SOCKS5 proxy fail-closed test | `https://example.com` | `MIXNET_FAIL_CLOSED` | `MIXNET_FAIL_CLOSED` | **PASS** |
| Unguarded globalThis.fetch leak-guard intercept | `https://example.com` | `CLEARNET_BYPASS_BLOCKED` | `CLEARNET_BYPASS_BLOCKED` | **PASS** |
| Unguarded node:https.request leak-guard intercept | `https://example.com` | `CLEARNET_BYPASS_BLOCKED` | `CLEARNET_BYPASS_BLOCKED` | **PASS** |
| Unguarded node:http.get leak-guard intercept | `http://example.com` | `CLEARNET_BYPASS_BLOCKED` | `CLEARNET_BYPASS_BLOCKED` | **PASS** |
| Unguarded dns.promises.lookup leak-guard intercept | `example.com` | `CLEARNET_BYPASS_BLOCKED` | `CLEARNET_BYPASS_BLOCKED` | **PASS** |
| Unguarded dns.lookup leak-guard intercept | `example.com` | `CLEARNET_BYPASS_BLOCKED` | `CLEARNET_BYPASS_BLOCKED` | **PASS** |
| Unguarded net.Socket.connect leak-guard intercept | `tcp://example.com:443` | `CLEARNET_BYPASS_BLOCKED` | `CLEARNET_BYPASS_BLOCKED` | **PASS** |

## 4. 3-Flow Latency Benchmark

| Flow | Clearnet Baseline (ms) | Nym Mixnet (ms) | Verified Detail |
|---|---|---|---|
| BSC Testnet RPC (eth_blockNumber) | 1127.3 | `PENDING_NYM_DAEMON` | chainId=97, block=150686222 |
| NEAR 1Click /v0/tokens | 433.1 | `PENDING_NYM_DAEMON` | 235 total, 9 BSC active |
| NEAR 1Click /v0/quote (dry) | 458.8 | `PENDING_NYM_DAEMON` | 0.1 BNB -> 45.956996 USDC (est 42s) |

## 5. Browser/Wasm Adapter & Single-Container Sidecar Capture

Run inside the included Docker Nym sidecar (`Dockerfile` + `docker/entrypoint.sh`) or locally:

```bash
nym-socks5-client init --id veildesk
nym-socks5-client run --id veildesk   # listens on 127.0.0.1:1080
npm run routing-report                # re-populates Nym redacted IP + latency columns live
```

Browser/Wasm adapter descriptor: `@nymproject/mix-fetch` — status: `PLANNED_BROWSER_ADAPTER_NOT_INSTALLED_IN_NODE_BACKEND` (`clearnetFallback: false`).

## 6. Recorded Flow Ledger Summary

```json
{
  "total": 12,
  "blockedLeaks": 6,
  "failClosedBlocks": 1,
  "byOutcome": {
    "BLOCKED_FAIL_CLOSED": 1,
    "BLOCKED_CLEARNET_LEAK": 6,
    "OK_BASELINE": 5
  },
  "byTransport": {
    "nym_socks5 (socks5h://127.0.0.1:19999)": 1,
    "direct_blocked": 6,
    "diagnostic_clearnet_baseline": 5
  }
}
```
