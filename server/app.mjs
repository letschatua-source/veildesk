import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { loadConfig } from "./config.mjs";
import {
  DEFAULT_BOOTSTRAP_ALLOWLIST,
  FlowLedger,
  MixnetFailClosedError,
  MixnetTransport,
  createMixFetchConfig,
  installLeakGuard,
  isLeakGuardInstalled,
  uninstallLeakGuard,
} from "./nymTransport.mjs";
import { BscClient } from "./bscClient.mjs";
import {
  NearIntentsClient,
  SANDBOX_PLACEHOLDER_ADDRESS,
  computeIntentCommitment,
  computeSaltedMetadataHash,
  planConfidentialTranches,
} from "./nearIntents.mjs";
import {
  fetchIpEchoRaw,
  hashIp,
  probeTcpPort,
  redactIp,
  runFailClosedBypassAudit,
  runThreeFlowBenchmark,
} from "./routingReport.mjs";
import { loadGuardArtifact, runSandboxContractLifecycle } from "./evmSandbox.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const webDir = path.join(rootDir, "web");
const reportMdPath = path.join(rootDir, "NYM_ROUTING_REPORT.md");
const evidenceJsonPath = path.join(rootDir, "reports", "routing-evidence.json");
const MAX_JSON_BODY_BYTES = 64 * 1024;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

class HttpRequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    totalBytes += chunk.length;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      throw new HttpRequestError(413, `Request body exceeds ${MAX_JSON_BODY_BYTES} byte limit.`);
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpRequestError(400, "Invalid JSON request body.");
  }
}

function serveStatic(reqPath, res) {
  const safePath = reqPath === "/" ? "/index.html" : reqPath;
  const resolved = path.resolve(webDir, "." + safePath);
  if (!resolved.startsWith(webDir + path.sep) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return;
  }
  const ext = path.extname(resolved).toLowerCase();
  res.writeHead(200, { "content-type": MIME_TYPES[ext] || "application/octet-stream" });
  fs.createReadStream(resolved).pipe(res);
}

const MAX_LIVE_DEMO_WEI = 10_000_000_000_000_000n; // 0.01 tBNB hard cap
const LIVE_DEMO_COOLDOWN_MS = 30_000;
let lastLiveDemoAtMs = 0;

async function runLiveBscTestnetDemo({ config, transport, amountWei, destinationAsset, recipient }) {
  const nowMs = Date.now();
  if (nowMs - lastLiveDemoAtMs < LIVE_DEMO_COOLDOWN_MS) {
    const waitSec = Math.ceil((LIVE_DEMO_COOLDOWN_MS - (nowMs - lastLiveDemoAtMs)) / 1000);
    throw new HttpRequestError(429, `Live BSC Testnet demo cooldown active; retry in ${waitSec}s.`);
  }
  lastLiveDemoAtMs = nowMs;

  const clampedAmountWei = BigInt(amountWei) > MAX_LIVE_DEMO_WEI ? MAX_LIVE_DEMO_WEI : BigInt(amountWei);
  const guardArtifact = loadGuardArtifact();
  const fetchReq = new ethers.FetchRequest(config.bscTestnetRpc);
  fetchReq.getUrlFunc = async (req) => {
    const body = req.body ? Buffer.from(req.body).toString("utf8") : undefined;
    const res = await transport.guardedFetch("bsc_testnet_sandbox_tx", req.url, {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json", ...req.headers },
      body,
    });
    const text = await res.text();
    const cleanHeaders = {};
    for (const [k, v] of res.headers.entries()) {
      const lk = k.toLowerCase();
      if (lk === "content-encoding" || lk === "content-length" || lk === "transfer-encoding") continue;
      cleanHeaders[lk] = v;
    }
    return {
      statusCode: res.status,
      statusMessage: res.statusText || "",
      headers: cleanHeaders,
      body: new Uint8Array(Buffer.from(text, "utf8")),
    };
  };

  const provider = new ethers.JsonRpcProvider(
    fetchReq,
    { chainId: config.bscTestnetChainId, name: "bsc-testnet" },
    { staticNetwork: true }
  );
  try {
    const wallet = new ethers.Wallet(config.sandboxAgentPrivateKey, provider);
    const guard = new ethers.Contract(config.deployedGuardAddress, guardArtifact.abi, wallet);

    const [latestBlock, minDelayRaw, feeData] = await Promise.all([
      provider.getBlock("latest"),
      guard.minTrancheDelaySec(),
      provider.getFeeData(),
    ]);
    const minGasPrice = ethers.parseUnits("3", "gwei");
    const gasPrice = feeData.gasPrice && feeData.gasPrice > minGasPrice ? feeData.gasPrice : minGasPrice;
    const txOverrides = { gasPrice };

    const chainNow = Number(latestBlock?.timestamp ?? Math.floor(Date.now() / 1000));
    const wallNow = Math.floor(Date.now() / 1000);
    const minDelay = Number(minDelayRaw);
    // Use max(chainNow, wallNow) + 30s buffer so 3-hop Nym mixnet latency never makes executeAfter stale on inclusion
    const executeAfter = Math.max(chainNow, wallNow) + minDelay + 30;
    const expiresAt = executeAfter + 300;

    const intentId = ethers.keccak256(crypto.randomBytes(32));
    const salt = ethers.keccak256(crypto.randomBytes(32));
    const saltedMetadataHash = computeSaltedMetadataHash({ destinationAsset, recipient, salt });
    const commitment = computeIntentCommitment({
      intentId,
      depositAddress: config.deployedRouterAddress,
      saltedMetadataHash,
      amountWei: clampedAmountWei,
      salt,
    });

    const commitTx = await guard.commitIntent(intentId, commitment, clampedAmountWei, executeAfter, expiresAt, txOverrides);
    await commitTx.wait();

    if (minDelay > 20) {
      return {
        executionEnvironment: "LIVE_COMMIT_ONLY_WAITING_DELAY",
        contractAddress: config.deployedGuardAddress,
        routerAddress: config.deployedRouterAddress,
        intentId,
        commitment,
        executeAfter,
        expiresAt,
        amountWei: clampedAmountWei.toString(),
        amountClampedToMaxWei: MAX_LIVE_DEMO_WEI.toString(),
        note: `minTrancheDelaySec=${minDelay}s exceeds 20s HTTP wait budget. Commit broadcast succeeded on BSC Testnet; execute after unix ${executeAfter}.`,
        steps: [
          {
            step: "commitIntent",
            reverted: false,
            txHash: commitTx.hash,
            explorerUrl: `https://testnet.bscscan.com/tx/${commitTx.hash}`,
          },
        ],
      };
    }

    // Poll chain block.timestamp until executeAfter elapses (bounded, accounting for Nym latency)
    const maxWaitDeadline = Date.now() + (minDelay + 75) * 1000;
    while (Date.now() < maxWaitDeadline) {
      const blk = await provider.getBlock("latest");
      if (blk && Number(blk.timestamp) >= executeAfter) break;
      await new Promise((r) => setTimeout(r, 3000));
    }

    const execTx = await guard.executeIntent(
      intentId,
      config.deployedRouterAddress,
      saltedMetadataHash,
      salt,
      txOverrides
    );
    await execTx.wait();

    return {
      executionEnvironment: "BSC_TESTNET_LIVE (chainId 97, via Nym SOCKS5)",
      contractAddress: config.deployedGuardAddress,
      routerAddress: config.deployedRouterAddress,
      intentId,
      commitment,
      executeAfter,
      expiresAt,
      amountWei: clampedAmountWei.toString(),
      amountClampedToMaxWei: MAX_LIVE_DEMO_WEI.toString(),
      steps: [
        {
          step: "commitIntent",
          reverted: false,
          txHash: commitTx.hash,
          explorerUrl: `https://testnet.bscscan.com/tx/${commitTx.hash}`,
        },
        {
          step: "executeIntent",
          reverted: false,
          txHash: execTx.hash,
          explorerUrl: `https://testnet.bscscan.com/tx/${execTx.hash}`,
        },
      ],
    };
  } finally {
    provider.destroy();
  }
}

export function createVeilDeskServer(config = loadConfig()) {
  const ledger = new FlowLedger();
  let installedOwnGuard = false;

  if (config.failClosed && !isLeakGuardInstalled()) {
    installLeakGuard({ ledger });
    installedOwnGuard = true;
  }

  async function probeNymProxy() {
    const parsed = new URL(config.nymSocks5Url);
    const host = parsed.hostname || "127.0.0.1";
    const port = Number(parsed.port || 1080);
    return probeTcpPort(host, port, 500);
  }

  /**
   * STRICT fail-closed transport resolver. NEVER falls back to clearnet.
   */
  async function resolveStrictMixnetTransport(flowName) {
    const reachable = await probeNymProxy();
    if (config.nymMode === "socks5" && reachable) {
      return {
        proxyStatus: "ONLINE",
        transportMode: "nym_socks5",
        transport: new MixnetTransport({
          mode: "socks5",
          socks5Url: config.nymSocks5Url,
          failClosed: true,
          timeoutMs: Math.max(config.requestTimeoutMs, 20000),
          ledger,
        }),
      };
    }

    throw new MixnetFailClosedError(
      `Nym SOCKS5 proxy offline or warming up at ${config.nymSocks5Url} for flow "${flowName}". Strict fail-closed policy blocked clearnet egress (HTTP 503).`,
      { flowName, socks5Url: config.nymSocks5Url }
    );
  }

  function computeTransportPolicy(proxyReachable) {
    if (proxyReachable && config.nymMode === "socks5") return "NYM_SOCKS5";
    return "FAIL_CLOSED_BLOCKED";
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || `${config.host}:${config.port}`}`);

    try {
      if (req.method === "GET" && url.pathname === "/api/health") {
        const proxyReachable = await probeNymProxy();
        return sendJson(res, 200, {
          ok: true,
          service: "veildesk",
          version: "0.3.0",
          timestamp: new Date().toISOString(),
          chainId: config.bscTestnetChainId,
          nymMode: config.nymMode,
          nymSocks5Url: config.nymSocks5Url,
          nymProxyStatus: proxyReachable ? "ONLINE" : "PENDING_NYM_DAEMON",
          nymWarmupState: proxyReachable ? "READY" : "WARMING_UP_OR_OFFLINE",
          estimatedWarmupSec: config.estimatedWarmupSec,
          failClosed: config.failClosed,
          leakGuardActive: isLeakGuardInstalled(),
          diagnosticBenchmarkEnabled: config.allowDiagnosticClearnetBenchmark,
          transportPolicy: computeTransportPolicy(proxyReachable),
          nearIntentsJwtConfigured: Boolean(config.nearIntentsJwt),
          bscTestnetLiveDemoConfigured: Boolean(
            config.sandboxAgentPrivateKey && config.deployedGuardAddress && config.deployedRouterAddress
          ),
          deployedGuardAddress: config.deployedGuardAddress || null,
          deployedRouterAddress: config.deployedRouterAddress || null,
          ledgerSummary: ledger.summary(),
        });
      }

      if (req.method === "GET" && url.pathname === "/api/tokens") {
        const { proxyStatus, transportMode, transport } = await resolveStrictMixnetTransport("near_1click_tokens");
        const near = new NearIntentsClient({
          baseUrl: config.nearIntentsBaseUrl,
          jwt: config.nearIntentsJwt,
          transport,
        });
        const data = await near.getTokens({
          includeDeprecated: url.searchParams.get("includeDeprecated") === "true",
        });
        return sendJson(res, 200, {
          ok: true,
          nymProxyStatus: proxyStatus,
          transportUsed: transportMode,
          ...data,
        });
      }

      if (req.method === "POST" && url.pathname === "/api/quote") {
        const body = await readJsonBody(req);
        const dry = body.dry !== false;
        const confidentiality = body.confidentiality || "public";
        const { proxyStatus, transportMode, transport } = await resolveStrictMixnetTransport("near_1click_quote");
        const near = new NearIntentsClient({
          baseUrl: config.nearIntentsBaseUrl,
          jwt: config.nearIntentsJwt,
          transport,
        });
        const result = await near.requestQuote({
          originAsset: body.originAsset || "nep141:bnb.omdep.near",
          destinationAsset:
            body.destinationAsset ||
            "nep141:eth-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.omft.near",
          amount: body.amount || "100000000000000000",
          refundTo: body.refundTo || SANDBOX_PLACEHOLDER_ADDRESS,
          recipient: body.recipient || "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
          slippageTolerance: Number(body.slippageTolerance || 100),
          dry,
          confidentiality,
          allowPublicPreview: dry,
        });
        return sendJson(res, 200, {
          ok: true,
          nymProxyStatus: proxyStatus,
          transportUsed: transportMode,
          ...result,
        });
      }

      if (req.method === "POST" && url.pathname === "/api/tranches") {
        const body = await readJsonBody(req);
        const totalWei = body.totalWei
          ? BigInt(body.totalWei)
          : ethers.parseEther(String(body.totalBnb || "0.25"));
        const plan = planConfidentialTranches({
          totalWei,
          trancheCount: Number(body.trancheCount || 3),
          minDelaySec: Number(body.minDelaySec || 30),
          maxJitterSec: Number(body.maxJitterSec || 90),
          depositAddress: config.deployedRouterAddress || undefined,
          destinationAsset:
            body.destinationAsset ||
            "nep141:eth-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.omft.near",
          recipient: body.recipient || "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
        });
        return sendJson(res, 200, { ok: true, plan });
      }

      if (req.method === "GET" && url.pathname === "/api/diagnostic/clearnet-baseline") {
        if (!config.allowDiagnosticClearnetBenchmark) {
          return sendJson(res, 403, {
            ok: false,
            code: "DIAGNOSTIC_DISABLED",
            error:
              "Clearnet diagnostic benchmark is disabled by default. Set ALLOW_DIAGNOSTIC_CLEARNET_BENCHMARK=true explicitly to run clearnet baseline comparisons.",
          });
        }
        const diagTransport = new MixnetTransport({
          mode: "direct_audit_only",
          failClosed: false,
          timeoutMs: config.requestTimeoutMs,
          ledger,
        });
        const rawIp = await fetchIpEchoRaw(diagTransport, config.ipEchoUrl);
        const bench = await runThreeFlowBenchmark(diagTransport, config);
        return sendJson(res, 200, {
          ok: true,
          diagnosticClearnetWarning: true,
          warning: "EXPLICIT DIAGNOSTIC BASELINE ONLY — bypassed Nym mixnet for latency comparison.",
          clearnetIp: {
            ok: rawIp.ok,
            redactedIp: redactIp(rawIp.rawIp),
            ipHash: hashIp(rawIp.rawIp),
            latencyMs: rawIp.latencyMs,
          },
          benchmark: bench,
        });
      }

      if (req.method === "GET" && url.pathname === "/api/routing-audit") {
        const proxyReachable = await probeNymProxy();
        const bypassAudit = await runFailClosedBypassAudit({ ledger });
        const savedEvidence = fs.existsSync(evidenceJsonPath)
          ? JSON.parse(fs.readFileSync(evidenceJsonPath, "utf8"))
          : null;
        return sendJson(res, 200, {
          ok: true,
          failClosed: config.failClosed,
          leakGuardActive: isLeakGuardInstalled(),
          transportPolicy: computeTransportPolicy(proxyReachable),
          nymSocks5Url: config.nymSocks5Url,
          nymProxyStatus: proxyReachable ? "ONLINE" : "PENDING_NYM_DAEMON",
          nymWarmupState: proxyReachable ? "READY" : "WARMING_UP_OR_OFFLINE",
          estimatedWarmupSec: config.estimatedWarmupSec,
          allowlist: [...DEFAULT_BOOTSTRAP_ALLOWLIST],
          mixFetchAdapter: createMixFetchConfig(),
          bypassAudit,
          ledgerSummary: ledger.summary(),
          recentFlows: ledger.list().slice(-30).reverse(),
          savedEvidence,
        });
      }

      if (req.method === "GET" && url.pathname === "/api/routing-report") {
        const markdown = fs.existsSync(reportMdPath)
          ? fs.readFileSync(reportMdPath, "utf8")
          : "# Routing report not generated yet\n\nRun `npm run routing-report`.\n";
        const evidence = fs.existsSync(evidenceJsonPath)
          ? JSON.parse(fs.readFileSync(evidenceJsonPath, "utf8"))
          : null;
        return sendJson(res, 200, {
          ok: true,
          markdown,
          evidence,
        });
      }

      if (req.method === "POST" && url.pathname === "/api/demo-run") {
        const body = await readJsonBody(req);
        const amountBnb = String(body.amountBnb || "0.1");
        const amountWei = ethers.parseEther(amountBnb).toString();
        const trancheCount = Number(body.trancheCount || 3);
        const requestedConfidentiality = body.confidentiality || "public";
        const destinationAsset =
          body.destinationAsset ||
          "nep141:eth-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.omft.near";
        const recipient = body.recipient || "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

        // 1. Real anti-correlation tranche plan
        const tranchePlan = planConfidentialTranches({
          totalWei: amountWei,
          trancheCount,
          minDelaySec: 30,
          maxJitterSec: 90,
          depositAddress: config.deployedRouterAddress || undefined,
          destinationAsset,
          recipient,
        });

        // 2. Real fail-closed bypass audit (preserves active server LeakGuard)
        const bypassAudit = await runFailClosedBypassAudit({ ledger });

        // 3. External probes + optional live BSC Testnet broadcast strictly require Nym SOCKS5
        let proxyStatus = "PENDING_NYM_DAEMON";
        let liveDataTransport = "fail_closed_blocked";
        let executionBadge = "SANDBOX_REAL_EVM";
        let contractDemo;
        let bscProbe;
        let nearQuote;

        try {
          const resolved = await resolveStrictMixnetTransport("demo_run");
          proxyStatus = resolved.proxyStatus;
          liveDataTransport = resolved.transportMode;

          if (config.sandboxAgentPrivateKey && config.deployedGuardAddress && config.deployedRouterAddress) {
            contractDemo = await runLiveBscTestnetDemo({
              config,
              transport: resolved.transport,
              amountWei,
              destinationAsset,
              recipient,
            });
            executionBadge = "BSC_TESTNET_LIVE";
          } else {
            contractDemo = await runSandboxContractLifecycle({
              amountWei,
              destinationAsset,
              recipient,
              minDelaySec: 30,
            });
          }

          const bsc = new BscClient({ rpcUrl: config.bscTestnetRpc, transport: resolved.transport });
          try {
            const [blockNumber, chainId] = await Promise.all([bsc.getBlockNumber(), bsc.getChainId()]);
            bscProbe = { status: "LIVE", transport: liveDataTransport, chainId, blockNumber };
          } catch (err) {
            bscProbe = { status: "UNAVAILABLE", transport: liveDataTransport, error: err.message };
          }

          const near = new NearIntentsClient({
            baseUrl: config.nearIntentsBaseUrl,
            jwt: config.nearIntentsJwt,
            transport: resolved.transport,
          });
          try {
            const qRes = await near.requestQuote({
              originAsset: "nep141:bnb.omdep.near",
              destinationAsset,
              amount: amountWei,
              refundTo: SANDBOX_PLACEHOLDER_ADDRESS,
              recipient,
              dry: true,
              confidentiality: requestedConfidentiality,
              allowPublicPreview: true,
            });
            nearQuote = { ...qRes, transportUsed: liveDataTransport, nymProxyStatus: proxyStatus };
          } catch (err) {
            nearQuote = {
              confidentialStatus: "ERROR",
              transportUsed: liveDataTransport,
              nymProxyStatus: proxyStatus,
              error: err.message,
            };
          }
        } catch (err) {
          if (err instanceof MixnetFailClosedError) {
            // Contract lifecycle still runs locally on @ethereumjs/vm with ZERO external traffic
            contractDemo = await runSandboxContractLifecycle({
              amountWei,
              destinationAsset,
              recipient,
              minDelaySec: 30,
            });
            bscProbe = { status: "BLOCKED_FAIL_CLOSED", code: err.code, error: err.message };
            nearQuote = {
              confidentialStatus: "BLOCKED_FAIL_CLOSED",
              code: err.code,
              transportUsed: "fail_closed_blocked",
              nymProxyStatus: "PENDING_NYM_DAEMON",
              error: err.message,
            };
          } else {
            throw err;
          }
        }

        return sendJson(res, 200, {
          ok: true,
          mode: executionBadge === "BSC_TESTNET_LIVE" ? "LIVE_BSC_TESTNET_VIA_NYM" : "JUDGE_SANDBOX_DEMO",
          transportPolicy: computeTransportPolicy(proxyStatus === "ONLINE"),
          badges: {
            evmContract: executionBadge,
            nearQuote: nearQuote.confidentialStatus,
            bscRpc: bscProbe.status,
            nymMixnet: proxyStatus === "ONLINE" ? "LIVE_MIXNET" : "PENDING_NYM_DAEMON",
            failClosedGuard: bypassAudit.allPassed ? "PASS" : "FAIL",
          },
          nymProxyStatus: proxyStatus,
          liveDataTransport,
          contractDemo,
          tranchePlan,
          bscProbe,
          nearQuote,
          bypassAudit,
          ledgerSummary: ledger.summary(),
        });
      }

      if (req.method === "GET") {
        return serveStatic(url.pathname, res);
      }

      return sendJson(res, 405, { ok: false, error: "Method Not Allowed" });
    } catch (err) {
      if (err instanceof HttpRequestError) {
        return sendJson(res, err.status, { ok: false, error: err.message });
      }
      if (err instanceof MixnetFailClosedError) {
        return sendJson(res, 503, {
          ok: false,
          code: err.code,
          error: err.message,
          failClosed: true,
        });
      }
      return sendJson(res, 500, {
        ok: false,
        error: err.message || "Internal Server Error",
      });
    }
  });

  server.on("close", () => {
    if (installedOwnGuard) {
      uninstallLeakGuard();
      installedOwnGuard = false;
    }
  });

  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const config = loadConfig();
  const server = createVeilDeskServer(config);
  server.listen(config.port, config.host, () => {
    console.log(
      `VeilDesk listening at http://${config.host}:${config.port} ` +
        `(nymMode=${config.nymMode}, failClosed=${config.failClosed}, ` +
        `diagClearnet=${config.allowDiagnosticClearnetBenchmark}, chainId=${config.bscTestnetChainId})`
    );
  });
}
