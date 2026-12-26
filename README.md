# VeilDesk

**Fail-Closed Mixnet-Protected Confidential Agent Treasury & Private Intent Desk for BNB Chain**  
Built for the **BNB Chain Privacy Hackathon (HackQuest)** — targeting **NEAR Intents (`$10k`)** and **Nym (`$10k`)**.

## Honest 3-Layer Privacy Split
1. **Guard Contract (`ConfidentialIntentGuard.sol` on BSC):** Hides destination asset, recipient, and `depositAddress` **during the pre-execution window** via salted commitments (`keccak256(abi.encode(intentId, depositAddress, saltedMetadataHash, amountWei, salt))`) and enforces spend caps, rolling 24h allowance at **both** `commitIntent` and `executeIntent`, explicit `expiresAt` TTL (`expiresAt > executeAfter`, `<= now + 24h`), `MAX_ACTIVE_SLOTS = 64` (1-tx full auto-prune), permissionless `pruneExpiredSlots` / `pruneExpiredExecSlots`, router whitelist, CEI + `nonReentrant`, and owner kill-switch.
2. **Settlement Layer (NEAR Intents `1Click`):** Off-chain `confidentiality: "basic" | "advanced"` breaks cross-chain recipient linkage during settlement. *(Honest Testnet vs Mainnet split: NEAR 1Click operates ephemeral deposit addresses on **BSC Mainnet `56`**; on **BSC Testnet `97`**, VeilDesk deploys and whitelists **`MockIntentSettlementRouter.sol`** as the settlement adapter.)*
3. **Network Layer (Nym Mixnet):** Centralized `MixnetTransport` (strict loopback-only `socks5h://127.0.0.1:1080`, private `WeakSet` anti-spoof) + startup `LeakGuard` intercepting `globalThis.fetch`, `http/https.request`/`get`, `dns.lookup`/`dns.promises.lookup`, and raw TCP `net.Socket.prototype.connect`.

## Strict Fail-Closed Guarantees
- `/api/tokens` and `/api/quote` **NEVER** fall back to clearnet — they return HTTP **`503 MIXNET_FAIL_CLOSED`** whenever `nym-socks5-client` is offline or warming up.
- Optional clearnet latency comparison is isolated strictly behind `GET /api/diagnostic/clearnet-baseline` (returns HTTP **`403`** unless `ALLOW_DIAGNOSTIC_CLEARNET_BENCHMARK=true`).
- Raw host IP addresses are **never** written to disk or HTTP responses; only redacted `a.b.x.x` + truncated `sha256` (`12` hex chars) are saved.

## Quickstart (Node >= 20, zero Foundry/Docker required)
```bash
npm install
npm run compile         # Compiles ConfidentialIntentGuard + MockIntentSettlementRouter (0 errors, 0 warnings)
npm test                # Runs contract EVM + Nym/DNS/TCP LeakGuard + NEAR Intents tests
npm run routing-report  # Generates NYM_ROUTING_REPORT.md + reports/routing-evidence.json (redacted IP)
npm start               # Strict fail-closed server at http://127.0.0.1:4180
```

## Single-Container Nym Sidecar Deployment (Docker / Render)
Vercel Serverless cannot run a persistent `nym-socks5-client` daemon, so VeilDesk ships a single-container sidecar kit (`Dockerfile`, `docker/entrypoint.sh`, `render.yaml`) pinned to **`nym-binaries-v2026.24-kyoto`** running `nym-socks5-client` alongside Node with `FAIL_CLOSED=true`. If `NYM_PROVIDER` is unset, `docker/entrypoint.sh` auto-discovers an active Network Requester from `https://validator.nymtech.net/api/v1/nym-nodes/described` (with fallback to verified `nl1.nymgateway.com`) so Render free tier boots zero-config:

```bash
# Build & run locally with live Nym SOCKS5 sidecar
docker build -t veildesk-nym .
docker run --rm -p 4180:4180 \
  -e NEAR_INTENTS_JWT="" \
  -e ALLOW_DIAGNOSTIC_CLEARNET_BENCHMARK=false \
  veildesk-nym
```

Or deploy directly via **`render.yaml`** (free-tier Docker Blueprint). Set optional secrets in the dashboard:
- `NEAR_INTENTS_JWT` (enables live `confidentiality: "basic" | "advanced"` quotes)
- `SANDBOX_AGENT_PRIVATE_KEY` + `GUARD_CONTRACT_ADDRESS` + `ROUTER_CONTRACT_ADDRESS` (switches `/api/demo-run` to live BSC Testnet `97` txs routed through Nym with clickable BscScan links)

## BSC Testnet Deployment (Chain ID 97)
```bash
# With nym-socks5-client active and a funded testnet key:
DEPLOYER_PRIVATE_KEY=0x... \
AGENT_ADDRESS=0x... \
npm run deploy:bsc-testnet
```
Deploys **both** `MockIntentSettlementRouter` and `ConfidentialIntentGuard`, whitelists the router, and routes all deployment RPC calls exclusively through `MixnetTransport` (`FAIL_CLOSED=true`).

## Environment Variables
| Variable | Default | Description |
|---|---|---|
| `PORT` | `4180` | HTTP server port |
| `NYM_MODE` | `socks5` | `socks5` \| `mixfetch` \| `direct_audit_only` |
| `NYM_SOCKS5_URL` | `socks5h://127.0.0.1:1080` | Loopback-only Nym SOCKS5 URL (requires `socks5h://`) |
| `FAIL_CLOSED` | `true` | Strict fail-closed enforcement (HTTP `503` when proxy offline) |
| `ALLOW_DIAGNOSTIC_CLEARNET_BENCHMARK` | `false` | Enables `GET /api/diagnostic/clearnet-baseline` (otherwise `403`) |
| `NEAR_INTENTS_JWT` | `""` | Partner Portal JWT for `confidentiality: "basic" \| "advanced"` |
| `BSC_TESTNET_RPC` | `https://data-seed-prebsc-1-s1.bnbchain.org:8545` | BSC Testnet RPC |
| `GUARD_CONTRACT_ADDRESS` | `""` | Optional deployed `ConfidentialIntentGuard` address |
| `ROUTER_CONTRACT_ADDRESS` | `""` | Optional deployed `MockIntentSettlementRouter` address |
| `SANDBOX_AGENT_PRIVATE_KEY` | `""` | Optional BSC Testnet agent key for live Judge Sandbox txs via Nym |

## Browser/Wasm Adapter Status
`@nymproject/mix-fetch` is exposed as a descriptor via `createMixFetchConfig()` with status `PLANNED_BROWSER_ADAPTER_NOT_INSTALLED_IN_NODE_BACKEND` (`clearnetFallback: false`).
