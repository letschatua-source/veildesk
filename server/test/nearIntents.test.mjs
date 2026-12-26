import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  NearIntentsClient,
  SANDBOX_PLACEHOLDER_ADDRESS,
  computeIntentCommitment,
  computeSaltedMetadataHash,
  planConfidentialTranches,
} from "../nearIntents.mjs";

function makeStubTransport(handler) {
  const calls = [];
  return {
    calls,
    async guardedFetch(flowName, url, init) {
      calls.push({ flowName, url, init });
      return handler(flowName, url, init);
    },
  };
}

describe("NearIntentsClient & Anti-Correlation Tranche Planner", () => {
  it("splits totalWei unevenly with deterministic rng, BigInt-safe sharePct, and bound salted commitments", () => {
    const makeRng = () => {
      let seed = 42;
      return () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 0x1_0000_0000;
      };
    };
    const totalWei = 123_456_789_012_345_679n;
    const planA = planConfidentialTranches({
      totalWei,
      trancheCount: 4,
      minDelaySec: 30,
      maxJitterSec: 60,
      baseTimestamp: 1_766_700_000,
      rng: makeRng(),
    });
    const planB = planConfidentialTranches({
      totalWei,
      trancheCount: 4,
      minDelaySec: 30,
      maxJitterSec: 60,
      baseTimestamp: 1_766_700_000,
      rng: makeRng(),
    });

    // Fully deterministic salt & commitment when rng supplied
    assert.deepEqual(planA, planB);
    assert.equal(planA.tranches.length, 4);
    assert.equal(planA.metrics.exactSumVerified, true);
    assert.equal(planA.tranches.reduce((acc, t) => acc + BigInt(t.amountWei), 0n), totalWei);

    let prevExecuteAfter = 1_766_700_000;
    const seenIds = new Set();
    const seenSalts = new Set();
    for (const t of planA.tranches) {
      assert.ok(t.executeAfter - prevExecuteAfter >= 30);
      prevExecuteAfter = t.executeAfter;
      assert.equal(seenIds.has(t.intentId), false);
      assert.equal(seenSalts.has(t.salt), false);
      seenIds.add(t.intentId);
      seenSalts.add(t.salt);
      const recomputedMeta = computeSaltedMetadataHash({
        destinationAsset: planA.destinationAsset,
        recipient: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
        salt: t.salt,
      });
      assert.equal(t.saltedMetadataHash, recomputedMeta);
      const recomputed = computeIntentCommitment({
        intentId: t.intentId,
        depositAddress: t.depositAddress,
        saltedMetadataHash: t.saltedMetadataHash,
        amountWei: t.amountWei,
        salt: t.salt,
      });
      assert.equal(t.commitment, recomputed);
    }
  });

  it("scrubs user recipient & refundTo with placeholder addresses on public dry preview fallback", async () => {
    const userRecipient = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
    const userRefund = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
    const transport = makeStubTransport(async (flowName, url, init) => {
      const payload = JSON.parse(init.body);
      assert.equal(payload.confidentiality, "public");
      assert.equal(payload.recipient, SANDBOX_PLACEHOLDER_ADDRESS);
      assert.equal(payload.refundTo, SANDBOX_PLACEHOLDER_ADDRESS);
      assert.notEqual(payload.recipient, userRecipient);
      assert.equal(init.headers.authorization, undefined);
      return {
        ok: true,
        status: 201,
        async text() {
          return JSON.stringify({ signature: "ed25519:public-stub", quote: { amountOutFormatted: "46.05" } });
        },
      };
    });

    const client = new NearIntentsClient({ jwt: "", transport });
    const res = await client.requestQuote({
      originAsset: "nep141:bnb.omdep.near",
      destinationAsset: "nep141:eth-usdc.near",
      amount: "100000000000000000",
      refundTo: userRefund,
      recipient: userRecipient,
      confidentiality: "basic",
      allowPublicPreview: true,
    });

    assert.equal(res.confidentialStatus, "AUTH_REQUIRED_PARTNER_JWT");
    assert.equal(res.publicPreviewAddressesRedacted, true);
    assert.equal(res.livePublicDryQuote.quote.amountOutFormatted, "46.05");
  });

  it("skips public fallback entirely when allowPublicPreview is false", async () => {
    const transport = makeStubTransport(async () => {
      throw new Error("Should not issue any outbound call when allowPublicPreview=false");
    });

    const client = new NearIntentsClient({ jwt: "", transport });
    const res = await client.requestQuote({
      originAsset: "nep141:bnb.omdep.near",
      destinationAsset: "nep141:eth-usdc.near",
      amount: "100000000000000000",
      refundTo: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      recipient: "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
      confidentiality: "advanced",
      allowPublicPreview: false,
    });

    assert.equal(res.confidentialStatus, "AUTH_REQUIRED_PARTNER_JWT");
    assert.equal(transport.calls.length, 0);
  });

  it("labels public dry vs live quotes accurately and attaches Bearer JWT on confidential calls", async () => {
    const transport = makeStubTransport(async (flowName, url, init) => {
      const payload = JSON.parse(init.body);
      if (payload.confidentiality === "advanced") {
        assert.equal(init.headers.authorization, "Bearer test-partner-jwt");
        return {
          ok: false,
          status: 401,
          async text() {
            return "User authentication is required";
          },
        };
      }
      return {
        ok: true,
        status: 201,
        async text() {
          return JSON.stringify({ quote: { amountOutFormatted: "46.01" } });
        },
      };
    });

    const client = new NearIntentsClient({ jwt: "test-partner-jwt", transport });
    const livePub = await client.requestQuote({
      originAsset: "nep141:bnb.omdep.near",
      destinationAsset: "nep141:eth-usdc.near",
      amount: "100000000000000000",
      refundTo: SANDBOX_PLACEHOLDER_ADDRESS,
      recipient: SANDBOX_PLACEHOLDER_ADDRESS,
      dry: false,
      confidentiality: "public",
    });
    assert.equal(livePub.confidentialStatus, "PUBLIC_LIVE_QUOTE");

    const conf401 = await client.requestQuote({
      originAsset: "nep141:bnb.omdep.near",
      destinationAsset: "nep141:eth-usdc.near",
      amount: "100000000000000000",
      refundTo: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      recipient: "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
      confidentiality: "advanced",
      allowPublicPreview: true,
    });
    assert.equal(conf401.confidentialStatus, "AUTH_REQUIRED_PARTNER_JWT");
    assert.equal(conf401.upstreamStatus, 401);
  });

  it("filters deprecated tokens and separates BSC origin tokens", async () => {
    const transport = makeStubTransport(async () => ({
      ok: true,
      status: 200,
      async json() {
        return [
          { symbol: "BNB", blockchain: "bsc", assetId: "nep141:bnb.omdep.near" },
          { symbol: "OLD (DEPRECATED)", blockchain: "bsc", assetId: "nep141:old.near" },
          { symbol: "USDC", blockchain: "eth", assetId: "nep141:eth-usdc.near" },
        ];
      },
    }));

    const client = new NearIntentsClient({ transport });
    const data = await client.getTokens();
    assert.equal(data.totalCount, 3);
    assert.equal(data.activeCount, 2);
    assert.equal(data.bscTokens.length, 1);
    assert.equal(data.bscTokens[0].symbol, "BNB");
  });
});
