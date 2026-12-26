export const DEFAULT_CONFIG = {
  port: 4180,
  host: "127.0.0.1",
  bscTestnetRpc: "https://data-seed-prebsc-1-s1.bnbchain.org:8545",
  bscTestnetChainId: 97,
  nearIntentsBaseUrl: "https://1click.chaindefuser.com",
  ipEchoUrl: "https://api.ipify.org?format=json",
  nymMode: "socks5",
  nymSocks5Url: "socks5h://127.0.0.1:1080",
  failClosed: true,
  allowDiagnosticClearnetBenchmark: false,
  requestTimeoutMs: 12000,
  estimatedWarmupSec: 20,
};

export function loadConfig(env = process.env) {
  const port = Number(env.PORT || DEFAULT_CONFIG.port);
  const failClosedRaw = String(env.FAIL_CLOSED ?? "true").toLowerCase();
  const failClosed = failClosedRaw !== "false" && failClosedRaw !== "0";
  const diagRaw = String(env.ALLOW_DIAGNOSTIC_CLEARNET_BENCHMARK ?? "false").toLowerCase();
  const allowDiagnosticClearnetBenchmark = diagRaw === "true" || diagRaw === "1";

  return {
    port: Number.isFinite(port) && port > 0 ? port : DEFAULT_CONFIG.port,
    host: env.HOST || DEFAULT_CONFIG.host,
    bscTestnetRpc: env.BSC_TESTNET_RPC || DEFAULT_CONFIG.bscTestnetRpc,
    bscTestnetChainId: Number(env.BSC_TESTNET_CHAIN_ID || DEFAULT_CONFIG.bscTestnetChainId),
    nearIntentsBaseUrl: (env.NEAR_INTENTS_BASE_URL || DEFAULT_CONFIG.nearIntentsBaseUrl).replace(/\/+$/, ""),
    nearIntentsJwt: env.NEAR_INTENTS_JWT || "",
    ipEchoUrl: env.IP_ECHO_URL || DEFAULT_CONFIG.ipEchoUrl,
    nymMode: env.NYM_MODE || DEFAULT_CONFIG.nymMode,
    nymSocks5Url: env.NYM_SOCKS5_URL || DEFAULT_CONFIG.nymSocks5Url,
    failClosed,
    allowDiagnosticClearnetBenchmark,
    requestTimeoutMs: Number(env.REQUEST_TIMEOUT_MS || DEFAULT_CONFIG.requestTimeoutMs),
    estimatedWarmupSec: DEFAULT_CONFIG.estimatedWarmupSec,
    deployedGuardAddress: env.GUARD_CONTRACT_ADDRESS || "",
    deployedRouterAddress: env.ROUTER_CONTRACT_ADDRESS || "",
    sandboxAgentPrivateKey: env.SANDBOX_AGENT_PRIVATE_KEY || "",
  };
}
