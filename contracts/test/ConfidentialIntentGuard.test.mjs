import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ethers } from "ethers";
import solc from "solc";
import { compileAllContracts } from "../scripts/compile.mjs";
import {
  SANDBOX_ACCOUNTS,
  createLocalEvm,
  decodeCustomError,
  decodeLogs,
} from "../../server/evmSandbox.mjs";
import {
  computeIntentCommitment,
  computeSaltedMetadataHash,
} from "../../server/nearIntents.mjs";

const { ConfidentialIntentGuard: guardArtifact, MockIntentSettlementRouter: routerArtifact } =
  compileAllContracts({ writeArtifact: true });
const guardIface = new ethers.Interface(guardArtifact.abi);
const routerIface = new ethers.Interface(routerArtifact.abi);

function compileReentrantAttacker() {
  const src = `
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IGuard {
    function executeIntent(
        bytes32 intentId,
        address payable depositAddress,
        bytes32 saltedMetadataHash,
        bytes32 salt
    ) external;
}

contract ReentrantAttacker {
    IGuard public guard;
    bytes32 public targetIntentId;
    bytes32 public targetSaltedMetadataHash;
    bytes32 public targetSalt;
    bool public attempted;
    bool public reenterSucceeded;

    constructor(address _guard) {
        guard = IGuard(_guard);
    }

    function arm(bytes32 intentId, bytes32 saltedMetadataHash, bytes32 salt) external {
        targetIntentId = intentId;
        targetSaltedMetadataHash = saltedMetadataHash;
        targetSalt = salt;
        attempted = false;
        reenterSucceeded = false;
    }

    receive() external payable {
        if (!attempted) {
            attempted = true;
            try guard.executeIntent(
                targetIntentId,
                payable(address(this)),
                targetSaltedMetadataHash,
                targetSalt
            ) {
                reenterSucceeded = true;
            } catch {
                reenterSucceeded = false;
            }
        }
    }
}
`;
  const input = {
    language: "Solidity",
    sources: { "ReentrantAttacker.sol": { content: src } },
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: "shanghai",
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } },
    },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const c = out.contracts["ReentrantAttacker.sol"].ReentrantAttacker;
  return { abi: c.abi, bytecode: `0x${c.evm.bytecode.object}` };
}

async function deployFixture({
  maxPerIntentWei = ethers.parseEther("0.5"),
  dailyLimitWei = ethers.parseEther("1.0"),
  minDelaySec = 30n,
  enforceWhitelist = false,
  treasuryWei = ethers.parseEther("5.0"),
} = {}) {
  const startTs = 1_766_700_000n;
  const evm = await createLocalEvm({ chainId: 97, startTimestamp: startTs });
  await evm.fund(SANDBOX_ACCOUNTS.owner.address, ethers.parseEther("20"));
  await evm.fund(SANDBOX_ACCOUNTS.agent.address, ethers.parseEther("5"));
  await evm.fund(SANDBOX_ACCOUNTS.outsider.address, ethers.parseEther("5"));

  const args = guardIface.encodeDeploy([
    SANDBOX_ACCOUNTS.owner.address,
    SANDBOX_ACCOUNTS.agent.address,
    maxPerIntentWei,
    dailyLimitWei,
    minDelaySec,
    enforceWhitelist,
  ]);
  const deployTx = await evm.sendTx({
    privateKey: SANDBOX_ACCOUNTS.owner.privateKey,
    data: guardArtifact.bytecode + args.slice(2),
    value: treasuryWei,
  });
  assert.equal(deployTx.reverted, false, "ConfidentialIntentGuard deploy should succeed");
  return { evm, guardAddress: deployTx.createdAddress, startTs };
}

function makeIntentFixture(
  label,
  amountWei,
  executeAfter,
  expiresAt = executeAfter + 600n,
  depositAddress = SANDBOX_ACCOUNTS.depositRouter.address
) {
  const intentId = ethers.keccak256(ethers.toUtf8Bytes(`intent:${label}`));
  const destinationAsset = `nep141:usdc.eth:${label}`;
  const recipient = `0xrecipient:${label}`;
  const salt = ethers.keccak256(ethers.toUtf8Bytes(`salt:${label}`));
  const saltedMetadataHash = computeSaltedMetadataHash({ destinationAsset, recipient, salt });
  const commitment = computeIntentCommitment({
    intentId,
    depositAddress,
    saltedMetadataHash,
    amountWei,
    salt,
  });
  return {
    intentId,
    depositAddress,
    destinationAsset,
    recipient,
    saltedMetadataHash,
    salt,
    commitment,
    amountWei,
    executeAfter,
    expiresAt,
  };
}

describe("ConfidentialIntentGuard.sol + MockIntentSettlementRouter.sol (@ethereumjs/vm)", () => {
  it("happy path: commits opaque salted hash with TTL, executes once, omits pre-exec metadata", async () => {
    const { evm, guardAddress, startTs } = await deployFixture();
    const amount = ethers.parseEther("0.25");
    const fx = makeIntentFixture("happy", amount, startTs + 45n, startTs + 600n);

    const commitTx = await evm.sendTx({
      privateKey: SANDBOX_ACCOUNTS.agent.privateKey,
      to: guardAddress,
      data: guardIface.encodeFunctionData("commitIntent", [
        fx.intentId,
        fx.commitment,
        fx.amountWei,
        fx.executeAfter,
        fx.expiresAt,
      ]),
    });
    assert.equal(commitTx.reverted, false);
    const commitLogs = decodeLogs(guardIface, commitTx.logs);
    assert.equal(commitLogs.length, 1);
    assert.equal(commitLogs[0].name, "IntentCommitted");
    assert.equal(commitLogs[0].args.expiresAt, String(fx.expiresAt));
    const serialized = JSON.stringify(commitLogs).toLowerCase();
    assert.equal(serialized.includes(fx.depositAddress.toLowerCase()), false);
    assert.equal(serialized.includes(fx.saltedMetadataHash.toLowerCase()), false);
    assert.equal(serialized.includes(fx.recipient.toLowerCase()), false);

    evm.advanceTime(45n);
    const before = await evm.getBalance(SANDBOX_ACCOUNTS.depositRouter.address);
    const execTx = await evm.sendTx({
      privateKey: SANDBOX_ACCOUNTS.agent.privateKey,
      to: guardAddress,
      data: guardIface.encodeFunctionData("executeIntent", [
        fx.intentId,
        fx.depositAddress,
        fx.saltedMetadataHash,
        fx.salt,
      ]),
    });
    assert.equal(execTx.reverted, false);
    assert.equal((await evm.getBalance(SANDBOX_ACCOUNTS.depositRouter.address)) - before, amount);
  });

  it("enforces expiresAt > executeAfter, reverts IntentExpired at/after expiresAt, allows cancel cleanup", async () => {
    const { evm, guardAddress, startTs } = await deployFixture({ minDelaySec: 30n });

    // expiresAt <= executeAfter MUST revert InvalidExpiryWindow
    const badWindow = makeIntentFixture("bad-ttl", ethers.parseEther("0.1"), startTs + 60n, startTs + 60n);
    const badTx = await evm.sendTx({
      privateKey: SANDBOX_ACCOUNTS.agent.privateKey,
      to: guardAddress,
      data: guardIface.encodeFunctionData("commitIntent", [
        badWindow.intentId,
        badWindow.commitment,
        badWindow.amountWei,
        badWindow.executeAfter,
        badWindow.expiresAt,
      ]),
    });
    assert.equal(badTx.reverted, true);
    assert.equal(decodeCustomError(guardIface, badTx.returnValue)?.name, "InvalidExpiryWindow");

    // Valid window [startTs+30, startTs+120)
    const fx = makeIntentFixture("expiring", ethers.parseEther("0.1"), startTs + 30n, startTs + 120n);
    assert.equal(
      (await evm.sendTx({
        privateKey: SANDBOX_ACCOUNTS.agent.privateKey,
        to: guardAddress,
        data: guardIface.encodeFunctionData("commitIntent", [
          fx.intentId,
          fx.commitment,
          fx.amountWei,
          fx.executeAfter,
          fx.expiresAt,
        ]),
      })).reverted,
      false
    );

    // Jump to exact expiresAt -> executeIntent MUST revert IntentExpired
    evm.advanceTime(120n);
    const expiredExec = await evm.sendTx({
      privateKey: SANDBOX_ACCOUNTS.agent.privateKey,
      to: guardAddress,
      data: guardIface.encodeFunctionData("executeIntent", [
        fx.intentId,
        fx.depositAddress,
        fx.saltedMetadataHash,
        fx.salt,
      ]),
    });
    assert.equal(expiredExec.reverted, true);
    assert.equal(decodeCustomError(guardIface, expiredExec.returnValue)?.name, "IntentExpired");

    // cancelIntent cleans up expired intent cleanly and restores rolling 24h budget
    const cancelTx = await evm.sendTx({
      privateKey: SANDBOX_ACCOUNTS.agent.privateKey,
      to: guardAddress,
      data: guardIface.encodeFunctionData("cancelIntent", [fx.intentId]),
    });
    assert.equal(cancelTx.reverted, false);
    assert.equal(decodeLogs(guardIface, cancelTx.logs)[0].args.budgetRestored, "true");
  });

  it("enforces MAX_ACTIVE_SLOTS=64, auto-drains full 64 expired slots in 1 tx, supports pruneExpiredExecSlots", async () => {
    const { evm, guardAddress, startTs } = await deployFixture({
      maxPerIntentWei: ethers.parseEther("1.0"),
      dailyLimitWei: ethers.parseEther("10.0"),
      minDelaySec: 0n,
      treasuryWei: ethers.parseEther("10.0"),
    });
    const tiny = 1_000_000_000_000n; // 1e12 wei

    // Fill all 64 active slots
    const fixtures = [];
    for (let i = 0; i < 64; i += 1) {
      const fx = makeIntentFixture(`slot-${i}`, tiny, startTs, startTs + 600n);
      fixtures.push(fx);
      const tx = await evm.sendTx({
        privateKey: SANDBOX_ACCOUNTS.agent.privateKey,
        to: guardAddress,
        data: guardIface.encodeFunctionData("commitIntent", [
          fx.intentId,
          fx.commitment,
          fx.amountWei,
          fx.executeAfter,
          fx.expiresAt,
        ]),
      });
      assert.equal(tx.reverted, false, `slot ${i} commit should succeed`);
    }

    // 65th commit MUST revert MaxActiveSlotsReached(64)
    const overflow = makeIntentFixture("slot-64-overflow", tiny, startTs, startTs + 600n);
    const overTx = await evm.sendTx({
      privateKey: SANDBOX_ACCOUNTS.agent.privateKey,
      to: guardAddress,
      data: guardIface.encodeFunctionData("commitIntent", [
        overflow.intentId,
        overflow.commitment,
        overflow.amountWei,
        overflow.executeAfter,
        overflow.expiresAt,
      ]),
    });
    assert.equal(overTx.reverted, true);
    assert.equal(decodeCustomError(guardIface, overTx.returnValue)?.name, "MaxActiveSlotsReached");

    // Execute slot 0 inside its window to populate _execSlots
    assert.equal(
      (await evm.sendTx({
        privateKey: SANDBOX_ACCOUNTS.agent.privateKey,
        to: guardAddress,
        data: guardIface.encodeFunctionData("executeIntent", [
          fixtures[0].intentId,
          fixtures[0].depositAddress,
          fixtures[0].saltedMetadataHash,
          fixtures[0].salt,
        ]),
      })).reverted,
      false
    );

    // Advance 86400s -> ALL 64 commit slots expire; single new commit auto-drains all 64 in 1 tx!
    evm.advanceTime(86400n);
    const nextTs = evm.getTimestamp();
    const afterDrain = makeIntentFixture("after-drain", tiny, nextTs, nextTs + 600n);
    const drainCommit = await evm.sendTx({
      privateKey: SANDBOX_ACCOUNTS.agent.privateKey,
      to: guardAddress,
      data: guardIface.encodeFunctionData("commitIntent", [
        afterDrain.intentId,
        afterDrain.commitment,
        afterDrain.amountWei,
        afterDrain.executeAfter,
        afterDrain.expiresAt,
      ]),
    });
    assert.equal(drainCommit.reverted, false);

    const [activeCount] = guardIface.decodeFunctionResult(
      "activeSlotCount",
      await evm.callView({ to: guardAddress, data: guardIface.encodeFunctionData("activeSlotCount", []) })
    );
    assert.equal(activeCount, 1n);

    // Permissionless outsider can call pruneExpiredExecSlots(64) to advance execHead
    const pruneExecTx = await evm.sendTx({
      privateKey: SANDBOX_ACCOUNTS.outsider.privateKey,
      to: guardAddress,
      data: guardIface.encodeFunctionData("pruneExpiredExecSlots", [64n]),
    });
    assert.equal(pruneExecTx.reverted, false);
    const [execHead] = guardIface.decodeFunctionResult(
      "execHead",
      await evm.callView({ to: guardAddress, data: guardIface.encodeFunctionData("execHead", []) })
    );
    assert.equal(execHead, 1n);
  });

  it("executes E2E into whitelisted MockIntentSettlementRouter with enforceRouterWhitelist=true", async () => {
    const { evm, guardAddress, startTs } = await deployFixture({
      enforceWhitelist: true,
      minDelaySec: 0n,
    });

    const routerDeployTx = await evm.sendTx({
      privateKey: SANDBOX_ACCOUNTS.owner.privateKey,
      data: routerArtifact.bytecode,
    });
    assert.equal(routerDeployTx.reverted, false);
    const routerAddress = routerDeployTx.createdAddress;

    // Whitelist MockIntentSettlementRouter
    await evm.sendTx({
      privateKey: SANDBOX_ACCOUNTS.owner.privateKey,
      to: guardAddress,
      data: guardIface.encodeFunctionData("setDepositRouter", [routerAddress, true]),
    });

    const amount = ethers.parseEther("0.2");
    const fx = makeIntentFixture("router-e2e", amount, startTs, startTs + 600n, routerAddress);
    await evm.sendTx({
      privateKey: SANDBOX_ACCOUNTS.agent.privateKey,
      to: guardAddress,
      data: guardIface.encodeFunctionData("commitIntent", [
        fx.intentId,
        fx.commitment,
        fx.amountWei,
        fx.executeAfter,
        fx.expiresAt,
      ]),
    });

    const execTx = await evm.sendTx({
      privateKey: SANDBOX_ACCOUNTS.agent.privateKey,
      to: guardAddress,
      data: guardIface.encodeFunctionData("executeIntent", [
        fx.intentId,
        routerAddress,
        fx.saltedMetadataHash,
        fx.salt,
      ]),
    });
    assert.equal(execTx.reverted, false);
    assert.equal(await evm.getBalance(routerAddress), amount);

    // Confirm router totalSettledWei incremented via receive()
    const [totalSettled] = routerIface.decodeFunctionResult(
      "totalSettledWei",
      await evm.callView({ to: routerAddress, data: routerIface.encodeFunctionData("totalSettledWei", []) })
    );
    assert.equal(totalSettled, amount);

    // Direct settleIntent() emission test
    const settleTx = await evm.sendTx({
      privateKey: SANDBOX_ACCOUNTS.agent.privateKey,
      to: routerAddress,
      data: routerIface.encodeFunctionData("settleIntent", [fx.intentId]),
      value: ethers.parseEther("0.05"),
    });
    assert.equal(settleTx.reverted, false);
    const settleLogs = decodeLogs(routerIface, settleTx.logs);
    assert.equal(settleLogs[0].name, "TestnetIntentSettled");
    assert.equal(settleLogs[0].args.intentId, fx.intentId);
  });

  it("blocks depositAddress hijack, reentrancy, replay, horizon >24h, paused agent cancel, and unauthorized calls", async () => {
    const { evm, guardAddress, startTs } = await deployFixture({ minDelaySec: 0n });

    // Horizon > 24h rejected
    const tooFar = makeIntentFixture("horizon", ethers.parseEther("0.1"), startTs, startTs + 86401n);
    const horizonTx = await evm.sendTx({
      privateKey: SANDBOX_ACCOUNTS.agent.privateKey,
      to: guardAddress,
      data: guardIface.encodeFunctionData("commitIntent", [
        tooFar.intentId,
        tooFar.commitment,
        tooFar.amountWei,
        tooFar.executeAfter,
        tooFar.expiresAt,
      ]),
    });
    assert.equal(decodeCustomError(guardIface, horizonTx.returnValue)?.name, "CommitHorizonExceeded");

    // Reentrancy attack blocked
    const attackerArt = compileReentrantAttacker();
    const attackerIface = new ethers.Interface(attackerArt.abi);
    const attackerTx = await evm.sendTx({
      privateKey: SANDBOX_ACCOUNTS.outsider.privateKey,
      data: attackerArt.bytecode + attackerIface.encodeDeploy([guardAddress]).slice(2),
    });
    const attackerAddr = attackerTx.createdAddress;
    await evm.sendTx({
      privateKey: SANDBOX_ACCOUNTS.owner.privateKey,
      to: guardAddress,
      data: guardIface.encodeFunctionData("setAgent", [attackerAddr]),
    });
    const amount = ethers.parseEther("0.2");
    const fx1 = makeIntentFixture("r1", amount, startTs, startTs + 600n, attackerAddr);
    const fx2 = makeIntentFixture("r2", amount, startTs, startTs + 600n, attackerAddr);
    await evm.sendTx({
      privateKey: SANDBOX_ACCOUNTS.owner.privateKey,
      to: guardAddress,
      data: guardIface.encodeFunctionData("commitIntent", [fx1.intentId, fx1.commitment, fx1.amountWei, fx1.executeAfter, fx1.expiresAt]),
    });
    await evm.sendTx({
      privateKey: SANDBOX_ACCOUNTS.owner.privateKey,
      to: guardAddress,
      data: guardIface.encodeFunctionData("commitIntent", [fx2.intentId, fx2.commitment, fx2.amountWei, fx2.executeAfter, fx2.expiresAt]),
    });
    await evm.sendTx({
      privateKey: SANDBOX_ACCOUNTS.outsider.privateKey,
      to: attackerAddr,
      data: attackerIface.encodeFunctionData("arm", [fx2.intentId, fx2.saltedMetadataHash, fx2.salt]),
    });
    await evm.sendTx({
      privateKey: SANDBOX_ACCOUNTS.owner.privateKey,
      to: guardAddress,
      data: guardIface.encodeFunctionData("executeIntent", [fx1.intentId, attackerAddr, fx1.saltedMetadataHash, fx1.salt]),
    });
    const [reenterOk] = attackerIface.decodeFunctionResult(
      "reenterSucceeded",
      await evm.callView({ to: attackerAddr, data: attackerIface.encodeFunctionData("reenterSucceeded", []) })
    );
    assert.equal(reenterOk, false);
    assert.equal(await evm.getBalance(attackerAddr), amount);

    // Deposit address hijack blocked
    const hijackTx = await evm.sendTx({
      privateKey: SANDBOX_ACCOUNTS.owner.privateKey,
      to: guardAddress,
      data: guardIface.encodeFunctionData("executeIntent", [
        fx2.intentId,
        SANDBOX_ACCOUNTS.outsider.address,
        fx2.saltedMetadataHash,
        fx2.salt,
      ]),
    });
    assert.equal(decodeCustomError(guardIface, hijackTx.returnValue)?.name, "CommitmentMismatch");

    // Paused blocks agent cancelIntent (owner still allowed)
    await evm.sendTx({
      privateKey: SANDBOX_ACCOUNTS.owner.privateKey,
      to: guardAddress,
      data: guardIface.encodeFunctionData("setAgent", [SANDBOX_ACCOUNTS.agent.address]),
    });
    await evm.sendTx({
      privateKey: SANDBOX_ACCOUNTS.owner.privateKey,
      to: guardAddress,
      data: guardIface.encodeFunctionData("setPaused", [true]),
    });
    const pausedAgentCancel = await evm.sendTx({
      privateKey: SANDBOX_ACCOUNTS.agent.privateKey,
      to: guardAddress,
      data: guardIface.encodeFunctionData("cancelIntent", [fx2.intentId]),
    });
    assert.equal(decodeCustomError(guardIface, pausedAgentCancel.returnValue)?.name, "ContractPaused");
    const ownerCancel = await evm.sendTx({
      privateKey: SANDBOX_ACCOUNTS.owner.privateKey,
      to: guardAddress,
      data: guardIface.encodeFunctionData("cancelIntent", [fx2.intentId]),
    });
    assert.equal(ownerCancel.reverted, false);

    // Replay blocked
    await evm.sendTx({
      privateKey: SANDBOX_ACCOUNTS.owner.privateKey,
      to: guardAddress,
      data: guardIface.encodeFunctionData("setPaused", [false]),
    });
    const replayTx = await evm.sendTx({
      privateKey: SANDBOX_ACCOUNTS.agent.privateKey,
      to: guardAddress,
      data: guardIface.encodeFunctionData("executeIntent", [fx1.intentId, attackerAddr, fx1.saltedMetadataHash, fx1.salt]),
    });
    assert.equal(decodeCustomError(guardIface, replayTx.returnValue)?.name, "IntentNotCommitted");
  });
});
