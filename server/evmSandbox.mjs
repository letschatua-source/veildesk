import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { createVM, runTx } from "@ethereumjs/vm";
import { createCustomCommon, Hardfork, Mainnet } from "@ethereumjs/common";
import { createAccount, createAddressFromString, hexToBytes } from "@ethereumjs/util";
import { createLegacyTx } from "@ethereumjs/tx";
import { computeIntentCommitment, computeSaltedMetadataHash } from "./nearIntents.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GUARD_ARTIFACT_PATH = path.resolve(__dirname, "../contracts/artifacts/ConfidentialIntentGuard.json");
const ROUTER_ARTIFACT_PATH = path.resolve(__dirname, "../contracts/artifacts/MockIntentSettlementRouter.json");

export const SANDBOX_ACCOUNTS = Object.freeze({
  owner: {
    address: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
    privateKey: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  },
  agent: {
    address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
    privateKey: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  },
  depositRouter: {
    address: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
    privateKey: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  },
  outsider: {
    address: "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
    privateKey: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  },
});

export function loadGuardArtifact() {
  if (!fs.existsSync(GUARD_ARTIFACT_PATH)) {
    throw new Error(`Compiled artifact missing at ${GUARD_ARTIFACT_PATH}. Run 'npm run compile' first.`);
  }
  return JSON.parse(fs.readFileSync(GUARD_ARTIFACT_PATH, "utf8"));
}

export function loadRouterArtifact() {
  if (!fs.existsSync(ROUTER_ARTIFACT_PATH)) {
    throw new Error(`Compiled artifact missing at ${ROUTER_ARTIFACT_PATH}. Run 'npm run compile' first.`);
  }
  return JSON.parse(fs.readFileSync(ROUTER_ARTIFACT_PATH, "utf8"));
}

export async function createLocalEvm({ chainId = 97, startTimestamp = 1_766_700_000n } = {}) {
  const common = createCustomCommon({ chainId }, Mainnet, { hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  let blockNumber = 1n;
  let timestamp = BigInt(startTimestamp);
  const nonces = new Map();

  async function fund(address, amountWei) {
    const addr = createAddressFromString(address);
    const existing = await vm.stateManager.getAccount(addr);
    const nextBalance = (existing?.balance ?? 0n) + BigInt(amountWei);
    const account = createAccount({
      nonce: existing?.nonce ?? 0n,
      balance: nextBalance,
    });
    if (existing?.codeHash) account.codeHash = existing.codeHash;
    if (existing?.storageRoot) account.storageRoot = existing.storageRoot;
    await vm.stateManager.putAccount(addr, account);
  }

  async function getBalance(address) {
    const addr = createAddressFromString(address);
    const acc = await vm.stateManager.getAccount(addr);
    return acc?.balance ?? 0n;
  }

  function advanceTime(seconds) {
    timestamp += BigInt(seconds);
    return timestamp;
  }

  function getTimestamp() {
    return timestamp;
  }

  async function sendTx({ privateKey, to = undefined, data = "0x", value = 0n, gasLimit = 3_000_000n }) {
    const wallet = new ethers.Wallet(privateKey);
    const fromKey = wallet.address.toLowerCase();
    const addr = createAddressFromString(wallet.address);
    const acc = await vm.stateManager.getAccount(addr);
    const nonce = acc?.nonce ?? 0n;

    const tx = createLegacyTx(
      {
        nonce,
        gasPrice: 1_000_000_000n,
        gasLimit,
        to: to ? createAddressFromString(to) : undefined,
        value: BigInt(value),
        data: hexToBytes(data),
      },
      { common }
    ).sign(hexToBytes(privateKey));

    const block = {
      common,
      header: {
        number: blockNumber++,
        timestamp,
        coinbase: createAddressFromString("0x0000000000000000000000000000000000000000"),
        gasLimit: 30_000_000n,
        difficulty: 0n,
        prevRandao: new Uint8Array(32),
        baseFeePerGas: 0n,
        getBlobGasPrice: () => 0n,
      },
    };

    const result = await runTx(vm, { tx, block, skipBalance: false });
    nonces.set(fromKey, nonce + 1n);
    return {
      result,
      execResult: result.execResult,
      gasUsed: result.totalGasSpent,
      createdAddress: result.createdAddress?.toString() ?? null,
      logs: result.execResult.logs || [],
      reverted: Boolean(result.execResult.exceptionError),
      returnValue: "0x" + Buffer.from(result.execResult.returnValue).toString("hex"),
    };
  }

  async function callView({ from, to, data }) {
    const res = await vm.evm.runCall({
      caller: createAddressFromString(from || "0x0000000000000000000000000000000000000001"),
      to: createAddressFromString(to),
      data: hexToBytes(data),
      gasLimit: 2_000_000n,
      block: {
        common,
        header: {
          number: blockNumber,
          timestamp,
          coinbase: createAddressFromString("0x0000000000000000000000000000000000000000"),
          gasLimit: 30_000_000n,
          difficulty: 0n,
          prevRandao: new Uint8Array(32),
          baseFeePerGas: 0n,
          getBlobGasPrice: () => 0n,
        },
      },
    });
    if (res.execResult.exceptionError) {
      throw new Error(`View call reverted: ${res.execResult.exceptionError.error}`);
    }
    return "0x" + Buffer.from(res.execResult.returnValue).toString("hex");
  }

  return { vm, common, fund, getBalance, advanceTime, getTimestamp, sendTx, callView };
}

export function decodeCustomError(iface, returnValue) {
  if (!returnValue || returnValue === "0x") return null;
  try {
    const parsed = iface.parseError(returnValue);
    return parsed ? { name: parsed.name, args: parsed.args } : null;
  } catch {
    return null;
  }
}

export function decodeLogs(iface, rawLogs) {
  const decoded = [];
  for (const [, topics, data] of rawLogs) {
    try {
      const parsed = iface.parseLog({
        topics: topics.map((t) => "0x" + Buffer.from(t).toString("hex")),
        data: "0x" + Buffer.from(data).toString("hex"),
      });
      if (parsed) {
        decoded.push({
          name: parsed.name,
          args: Object.fromEntries(
            parsed.fragment.inputs.map((inp, i) => [inp.name, String(parsed.args[i])])
          ),
        });
      }
    } catch {
      // Ignore logs from other contracts
    }
  }
  return decoded;
}

/**
 * Runs a full real EVM lifecycle demo of ConfidentialIntentGuard + MockIntentSettlementRouter
 * for the 1-Click Judge Sandbox Demo Mode.
 */
export async function runSandboxContractLifecycle({
  amountWei = ethers.parseEther("0.1").toString(),
  destinationAsset = "nep141:eth-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.omft.near",
  recipient = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  minDelaySec = 30,
  ttlSec = 900,
} = {}) {
  const guardArtifact = loadGuardArtifact();
  const routerArtifact = loadRouterArtifact();
  const iface = new ethers.Interface(guardArtifact.abi);
  const startTs = BigInt(Math.floor(Date.now() / 1000));
  const evm = await createLocalEvm({ chainId: 97, startTimestamp: startTs });

  await evm.fund(SANDBOX_ACCOUNTS.owner.address, ethers.parseEther("10"));
  await evm.fund(SANDBOX_ACCOUNTS.agent.address, ethers.parseEther("2"));

  // Deploy MockIntentSettlementRouter (mirrors BSC Testnet whitelisted adapter)
  const routerDeployTx = await evm.sendTx({
    privateKey: SANDBOX_ACCOUNTS.owner.privateKey,
    data: routerArtifact.bytecode,
  });
  if (routerDeployTx.reverted || !routerDeployTx.createdAddress) {
    throw new Error("Sandbox deployment of MockIntentSettlementRouter failed.");
  }
  const routerAddress = routerDeployTx.createdAddress;

  const maxPerIntent = ethers.parseEther("0.5");
  const dailyLimit = ethers.parseEther("1.5");
  const deployArgs = iface.encodeDeploy([
    SANDBOX_ACCOUNTS.owner.address,
    SANDBOX_ACCOUNTS.agent.address,
    maxPerIntent,
    dailyLimit,
    BigInt(minDelaySec),
    true,
  ]);

  const deployTx = await evm.sendTx({
    privateKey: SANDBOX_ACCOUNTS.owner.privateKey,
    data: guardArtifact.bytecode + deployArgs.slice(2),
    value: ethers.parseEther("1.0"),
  });
  if (deployTx.reverted || !deployTx.createdAddress) {
    throw new Error("Sandbox deployment of ConfidentialIntentGuard failed.");
  }
  const contractAddress = deployTx.createdAddress;

  // Whitelist MockIntentSettlementRouter
  const whitelistTx = await evm.sendTx({
    privateKey: SANDBOX_ACCOUNTS.owner.privateKey,
    to: contractAddress,
    data: iface.encodeFunctionData("setDepositRouter", [routerAddress, true]),
  });

  // Compute commitment binding depositAddress (routerAddress) + saltedMetadataHash
  const intentId = ethers.keccak256(ethers.toUtf8Bytes(`sandbox:${Date.now()}:${amountWei}`));
  const salt = ethers.keccak256(ethers.toUtf8Bytes(`sandbox-salt:${Date.now()}`));
  const saltedMetadataHash = computeSaltedMetadataHash({ destinationAsset, recipient, salt });
  const commitment = computeIntentCommitment({
    intentId,
    depositAddress: routerAddress,
    saltedMetadataHash,
    amountWei,
    salt,
  });
  const executeAfter = Number(startTs) + Number(minDelaySec) + 5;
  const expiresAt = executeAfter + Math.max(60, Number(ttlSec));

  const commitTx = await evm.sendTx({
    privateKey: SANDBOX_ACCOUNTS.agent.privateKey,
    to: contractAddress,
    data: iface.encodeFunctionData("commitIntent", [
      intentId,
      commitment,
      BigInt(amountWei),
      BigInt(executeAfter),
      BigInt(expiresAt),
    ]),
  });
  const commitEvents = decodeLogs(iface, commitTx.logs);

  // Confirm early execution before executeAfter is blocked
  const earlyTx = await evm.sendTx({
    privateKey: SANDBOX_ACCOUNTS.agent.privateKey,
    to: contractAddress,
    data: iface.encodeFunctionData("executeIntent", [
      intentId,
      routerAddress,
      saltedMetadataHash,
      salt,
    ]),
  });
  const earlyError = decodeCustomError(iface, earlyTx.returnValue);

  // Warp inside [executeAfter, expiresAt) and execute into MockIntentSettlementRouter
  evm.advanceTime(BigInt(minDelaySec) + 10n);
  const routerBefore = await evm.getBalance(routerAddress);
  const execTx = await evm.sendTx({
    privateKey: SANDBOX_ACCOUNTS.agent.privateKey,
    to: contractAddress,
    data: iface.encodeFunctionData("executeIntent", [
      intentId,
      routerAddress,
      saltedMetadataHash,
      salt,
    ]),
  });
  const routerAfter = await evm.getBalance(routerAddress);
  const execEvents = decodeLogs(iface, execTx.logs);

  // Verify replay is blocked
  const replayTx = await evm.sendTx({
    privateKey: SANDBOX_ACCOUNTS.agent.privateKey,
    to: contractAddress,
    data: iface.encodeFunctionData("executeIntent", [
      intentId,
      routerAddress,
      saltedMetadataHash,
      salt,
    ]),
  });
  const replayError = decodeCustomError(iface, replayTx.returnValue);

  // Check zero plaintext or router address leaked in IntentCommitted event payload
  const serializedCommitEvents = JSON.stringify(commitEvents).toLowerCase();
  const leakedPreExecution =
    serializedCommitEvents.includes(recipient.toLowerCase()) ||
    serializedCommitEvents.includes(destinationAsset.toLowerCase()) ||
    serializedCommitEvents.includes(routerAddress.toLowerCase());

  return {
    executionEnvironment: "LOCAL_EVM_SANDBOX (@ethereumjs/vm, chainId 97)",
    contractAddress,
    routerAddress,
    intentId,
    commitment,
    executeAfter,
    expiresAt,
    amountWei: String(amountWei),
    policy: {
      maxPerIntentWei: maxPerIntent.toString(),
      dailyLimitWei: dailyLimit.toString(),
      minDelaySec,
      maxCommitHorizonSec: 86400,
      maxActiveSlots: 64,
      enforceRouterWhitelist: true,
    },
    steps: [
      { step: "deployRouter", reverted: routerDeployTx.reverted, gasUsed: routerDeployTx.gasUsed.toString(), address: routerAddress },
      { step: "deployGuard", reverted: deployTx.reverted, gasUsed: deployTx.gasUsed.toString(), address: contractAddress },
      { step: "whitelistRouter", reverted: whitelistTx.reverted, gasUsed: whitelistTx.gasUsed.toString(), router: routerAddress },
      { step: "commitIntent", reverted: commitTx.reverted, gasUsed: commitTx.gasUsed.toString(), events: commitEvents, preExecutionMetadataLeaked: leakedPreExecution },
      { step: "earlyExecuteBlocked", reverted: earlyTx.reverted, error: earlyError?.name || null },
      { step: "executeIntent", reverted: execTx.reverted, gasUsed: execTx.gasUsed.toString(), routerDeltaWei: (routerAfter - routerBefore).toString(), events: execEvents },
      { step: "replayBlocked", reverted: replayTx.reverted, error: replayError?.name || null },
    ],
  };
}
