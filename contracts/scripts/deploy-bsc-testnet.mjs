import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { loadConfig } from "../../server/config.mjs";
import { MixnetTransport } from "../../server/nymTransport.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const guardArtifactPath = path.resolve(__dirname, "../artifacts/ConfidentialIntentGuard.json");
const routerArtifactPath = path.resolve(__dirname, "../artifacts/MockIntentSettlementRouter.json");

async function main() {
  const config = loadConfig();
  const privateKey = process.env.DEPLOYER_PRIVATE_KEY;

  if (!privateKey) {
    console.error("DEPLOYER_PRIVATE_KEY is not set.");
    console.error("To deploy ConfidentialIntentGuard + MockIntentSettlementRouter to BSC Testnet (97) via Nym:");
    console.error("  1. Start nym-socks5-client on 127.0.0.1:1080.");
    console.error("  2. Fund a fresh testnet wallet with tBNB from https://www.bnbchain.org/en/testnet-faucet.");
    console.error("  3. Run: DEPLOYER_PRIVATE_KEY=0x... npm run deploy:bsc-testnet");
    process.exitCode = 1;
    return;
  }

  for (const p of [guardArtifactPath, routerArtifactPath]) {
    if (!fs.existsSync(p)) {
      throw new Error(`Missing compiled artifact at ${p}. Run 'npm run compile' first.`);
    }
  }

  const guardArtifact = JSON.parse(fs.readFileSync(guardArtifactPath, "utf8"));
  const routerArtifact = JSON.parse(fs.readFileSync(routerArtifactPath, "utf8"));
  const transport = new MixnetTransport({
    mode: config.nymMode,
    socks5Url: config.nymSocks5Url,
    failClosed: true,
    timeoutMs: Math.max(config.requestTimeoutMs, 25000),
  });

  // Route every ethers JSON-RPC call through MixnetTransport (strict fail-closed)
  const fetchReq = new ethers.FetchRequest(config.bscTestnetRpc);
  fetchReq.getUrlFunc = async (req) => {
    const body = req.body ? Buffer.from(req.body).toString("utf8") : undefined;
    const res = await transport.guardedFetch("bsc_deploy_rpc", req.url, {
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
    {
      chainId: config.bscTestnetChainId,
      name: "bsc-testnet",
    },
    { staticNetwork: true }
  );
  try {
    const wallet = new ethers.Wallet(privateKey, provider);

    const network = await provider.getNetwork();
    if (Number(network.chainId) !== 97) {
      throw new Error(`Refusing deploy: expected BSC Testnet chainId 97, got ${network.chainId}`);
    }

    const minGasPrice = ethers.parseUnits(process.env.MIN_GAS_PRICE_GWEI || "3", "gwei");
    const feeData = await provider.getFeeData();
    const gasPrice = feeData.gasPrice && feeData.gasPrice > minGasPrice ? feeData.gasPrice : minGasPrice;
    const txOverrides = { gasPrice };

    let routerAddress = (process.env.EXISTING_ROUTER_ADDRESS || "").trim();
    let routerTxHash = null;
    if (routerAddress) {
      console.log(`Reusing existing MockIntentSettlementRouter at ${routerAddress}`);
    } else {
      console.log(`Deploying MockIntentSettlementRouter to BSC Testnet via ${transport.mode} (gasPrice=${ethers.formatUnits(gasPrice, "gwei")} gwei)...`);
      const routerFactory = new ethers.ContractFactory(routerArtifact.abi, routerArtifact.bytecode, wallet);
      const router = await routerFactory.deploy(txOverrides);
      await router.waitForDeployment();
      routerAddress = await router.getAddress();
      routerTxHash = router.deploymentTransaction()?.hash || null;
    }

    const agentAddress = process.env.AGENT_ADDRESS || wallet.address;
    const maxPerIntentWei = ethers.parseEther(process.env.MAX_PER_INTENT_BNB || "0.25");
    const dailyLimitWei = ethers.parseEther(process.env.DAILY_LIMIT_BNB || "1.0");
    const minDelaySec = BigInt(process.env.MIN_TRANCHE_DELAY_SEC || "30");
    const enforceWhitelist = process.env.ENFORCE_ROUTER_WHITELIST !== "false";

    console.log(`Deploying ConfidentialIntentGuard to BSC Testnet via ${transport.mode} (gasPrice=${ethers.formatUnits(gasPrice, "gwei")} gwei)...`);
    const guardFactory = new ethers.ContractFactory(guardArtifact.abi, guardArtifact.bytecode, wallet);
    const guard = await guardFactory.deploy(
      wallet.address,
      agentAddress,
      maxPerIntentWei,
      dailyLimitWei,
      minDelaySec,
      enforceWhitelist,
      txOverrides
    );
    await guard.waitForDeployment();
    const guardAddress = await guard.getAddress();
    const guardTxHash = guard.deploymentTransaction()?.hash || null;

    // Whitelist MockIntentSettlementRouter on the Guard
    const whitelistTx = await guard.setDepositRouter(routerAddress, true, txOverrides);
    await whitelistTx.wait();

    // Optionally fund Guard treasury + Sandbox Agent gas so live Judge Sandbox demos work out-of-the-box
    const treasuryFundWei = ethers.parseEther(process.env.TREASURY_FUND_BNB || "0.02");
    const agentFundWei = ethers.parseEther(process.env.AGENT_GAS_FUND_BNB || "0.02");
    let treasuryFundTxHash = null;
    let agentFundTxHash = null;

    const remainingAfterDeploy = await provider.getBalance(wallet.address);
    const reserveGasWei = ethers.parseEther("0.005");

    if (treasuryFundWei > 0n && remainingAfterDeploy > treasuryFundWei + reserveGasWei) {
      const fundTx = await guard.fundTreasury({ value: treasuryFundWei, ...txOverrides });
      await fundTx.wait();
      treasuryFundTxHash = fundTx.hash;
    }

    const remainingAfterTreasury = await provider.getBalance(wallet.address);
    if (
      agentFundWei > 0n &&
      agentAddress.toLowerCase() !== wallet.address.toLowerCase() &&
      remainingAfterTreasury > agentFundWei + reserveGasWei
    ) {
      const agTx = await wallet.sendTransaction({ to: agentAddress, value: agentFundWei, ...txOverrides });
      await agTx.wait();
      agentFundTxHash = agTx.hash;
    }

    console.log(
      JSON.stringify(
        {
          chainId: 97,
          transport: transport.mode,
          owner: wallet.address,
          agent: agentAddress,
          enforceWhitelist,
          guardAddress,
          guardTxHash,
          routerAddress,
          routerTxHash,
          whitelistTxHash: whitelistTx.hash,
          treasuryFundTxHash,
          agentFundTxHash,
        },
        null,
        2
      )
    );
  } finally {
    provider.destroy();
  }
}

main().catch((err) => {
  console.error("Deploy aborted:", err.message);
  process.exitCode = 1;
});
