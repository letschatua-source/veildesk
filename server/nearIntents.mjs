import crypto from "node:crypto";
import { ethers } from "ethers";

const PREFERRED_DEST_CHAINS = new Set(["eth", "arb", "base", "sol", "near", "bsc", "pol", "op", "avax"]);

export const SANDBOX_PLACEHOLDER_ADDRESS = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
export const SANDBOX_DEFAULT_DEPOSIT_ROUTER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

export function computeSaltedMetadataHash({ destinationAsset, recipient, salt }) {
  const abiCoder = ethers.AbiCoder.defaultAbiCoder();
  const encoded = abiCoder.encode(
    ["string", "string", "bytes32"],
    [String(destinationAsset), String(recipient), salt]
  );
  return ethers.keccak256(encoded);
}

export function computeIntentCommitment({
  intentId,
  depositAddress,
  saltedMetadataHash,
  amountWei,
  salt,
}) {
  const abiCoder = ethers.AbiCoder.defaultAbiCoder();
  const encoded = abiCoder.encode(
    ["bytes32", "address", "bytes32", "uint256", "bytes32"],
    [intentId, depositAddress, saltedMetadataHash, BigInt(amountWei), salt]
  );
  return ethers.keccak256(encoded);
}

/**
 * Deterministic (when rng supplied) or CSPRNG uneven tranche splitter (BigInt-safe, zero dust loss).
 * Every tranche gets a unique intentId, salt, executeAfter >= baseTimestamp + minDelaySec,
 * depositAddress binding, and saltedMetadataHash matching ConfidentialIntentGuard.sol byte-for-byte.
 */
export function planConfidentialTranches({
  totalWei,
  trancheCount = 3,
  minDelaySec = 30,
  maxJitterSec = 90,
  baseTimestamp = Math.floor(Date.now() / 1000),
  depositAddress = SANDBOX_DEFAULT_DEPOSIT_ROUTER,
  destinationAsset = "nep141:eth-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.omft.near",
  recipient = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  rng = null,
} = {}) {
  const total = BigInt(totalWei);
  const count = Number(trancheCount);
  if (total <= 0n) throw new Error("totalWei must be > 0");
  if (!Number.isInteger(count) || count < 1 || count > 10) {
    throw new Error("trancheCount must be an integer between 1 and 10");
  }
  if (total < BigInt(count)) {
    throw new Error("totalWei must be >= trancheCount wei");
  }
  const minDelay = Math.max(0, Math.floor(Number(minDelaySec)));
  const maxJitter = Math.max(0, Math.floor(Number(maxJitterSec)));

  const isDeterministic = typeof rng === "function";
  const randFloat = isDeterministic
    ? rng
    : () => crypto.randomBytes(4).readUInt32BE(0) / 0x1_0000_0000;

  const makeHexEntropy = () => {
    if (!isDeterministic) return crypto.randomBytes(16).toString("hex");
    let hex = "";
    for (let k = 0; k < 4; k += 1) {
      hex += Math.floor(randFloat() * 0xffffffff).toString(16).padStart(8, "0");
    }
    return hex;
  };

  // Generate non-round weights between 0.55 and 1.45 so slices evade round-amount linking
  const weights = [];
  for (let i = 0; i < count; i += 1) {
    weights.push(5500 + Math.floor(randFloat() * 9000));
  }
  const weightSum = weights.reduce((acc, w) => acc + BigInt(w), 0n);

  const amounts = [];
  let allocated = 0n;
  for (let i = 0; i < count; i += 1) {
    if (i === count - 1) {
      amounts.push(total - allocated);
    } else {
      let slice = (total * BigInt(weights[i])) / weightSum;
      if (slice === 0n) slice = 1n;
      const remainingSlots = BigInt(count - i - 1);
      if (allocated + slice + remainingSlots > total) {
        slice = total - allocated - remainingSlots;
      }
      amounts.push(slice);
      allocated += slice;
    }
  }

  let cumulativeDelay = 0;
  const tranches = amounts.map((amountWei, idx) => {
    const jitter = maxJitter > 0 ? Math.floor(randFloat() * maxJitter) : 0;
    const stepDelay = idx === 0 ? minDelay + jitter : minDelay + jitter + 1;
    cumulativeDelay += stepDelay;

    const executeAfter = baseTimestamp + cumulativeDelay;
    const nonceHex = makeHexEntropy().slice(0, 8);
    const saltEntropy = makeHexEntropy();
    const intentId = ethers.keccak256(
      ethers.toUtf8Bytes(`veildesk:${baseTimestamp}:${idx}:${nonceHex}:${amountWei.toString()}`)
    );
    const salt = ethers.keccak256(
      ethers.toUtf8Bytes(`salt:${baseTimestamp}:${idx}:${saltEntropy}:${nonceHex}`)
    );
    const saltedMetadataHash = computeSaltedMetadataHash({
      destinationAsset,
      recipient,
      salt,
    });
    const commitment = computeIntentCommitment({
      intentId,
      depositAddress,
      saltedMetadataHash,
      amountWei,
      salt,
    });

    // BigInt-safe basis points percentage calculation
    const shareBps = Number((amountWei * 10_000n) / total);

    return {
      index: idx,
      intentId,
      depositAddress,
      amountWei: amountWei.toString(),
      sharePct: shareBps / 100,
      delayFromNowSec: cumulativeDelay,
      executeAfter,
      saltedMetadataHash,
      salt,
      commitment,
    };
  });

  const roundCount = tranches.filter((t) => BigInt(t.amountWei) % 10n ** 15n === 0n).length;
  const maxSlice = amounts.reduce((m, a) => (a > m ? a : m), 0n);
  const minSlice = amounts.reduce((m, a) => (a < m ? a : m), total);

  return {
    totalWei: total.toString(),
    trancheCount: count,
    minDelaySec: minDelay,
    maxJitterSec: maxJitter,
    baseTimestamp,
    depositAddress,
    destinationAsset,
    metrics: {
      exactSumVerified: amounts.reduce((a, b) => a + b, 0n) === total,
      minSliceWei: minSlice.toString(),
      maxSliceWei: maxSlice.toString(),
      totalSpreadSec: cumulativeDelay,
      roundSliceCount: roundCount,
    },
    tranches,
  };
}

export class NearIntentsClient {
  constructor({
    baseUrl = "https://1click.chaindefuser.com",
    jwt = "",
    transport,
  } = {}) {
    if (!transport) {
      throw new Error("NearIntentsClient requires a MixnetTransport instance.");
    }
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.jwt = jwt;
    this.transport = transport;
  }

  buildQuotePayload({
    originAsset,
    destinationAsset,
    amount,
    refundTo,
    recipient,
    slippageTolerance = 100,
    dry = true,
    confidentiality = "public",
    deadlineIso = new Date(Date.now() + 15 * 60 * 1000).toISOString(),
  }) {
    if (!["public", "basic", "advanced"].includes(confidentiality)) {
      throw new Error(`Invalid confidentiality level: ${confidentiality}`);
    }
    return {
      dry: Boolean(dry),
      swapType: "EXACT_INPUT",
      slippageTolerance: Number(slippageTolerance),
      originAsset,
      depositType: "ORIGIN_CHAIN",
      destinationAsset,
      amount: String(amount),
      refundTo,
      refundType: "ORIGIN_CHAIN",
      recipient,
      recipientType: "DESTINATION_CHAIN",
      deadline: deadlineIso,
      confidentiality,
    };
  }

  async getTokens({ includeDeprecated = false } = {}) {
    const res = await this.transport.guardedFetch(
      "near_1click_tokens",
      `${this.baseUrl}/v0/tokens`,
      { method: "GET", headers: { accept: "application/json" } }
    );
    if (!res.ok) {
      throw new Error(`NEAR 1Click /v0/tokens failed: HTTP ${res.status}`);
    }
    const allTokens = await res.json();
    const filtered = includeDeprecated
      ? allTokens
      : allTokens.filter((t) => !String(t.symbol || "").toUpperCase().includes("DEPRECATED"));

    const bscTokens = filtered.filter((t) => String(t.blockchain || "").toLowerCase() === "bsc");
    const destinationTokens = filtered.filter((t) =>
      PREFERRED_DEST_CHAINS.has(String(t.blockchain || "").toLowerCase())
    );

    return {
      totalCount: allTokens.length,
      activeCount: filtered.length,
      bscTokens,
      destinationTokens,
    };
  }

  async requestQuote({ allowPublicPreview = true, ...params }) {
    const requestedConfidentiality = params.confidentiality || "public";
    const wirePayload = this.buildQuotePayload(params);

    if (requestedConfidentiality !== "public") {
      if (!this.jwt) {
        if (allowPublicPreview === false) {
          return {
            confidentialStatus: "AUTH_REQUIRED_PARTNER_JWT",
            requestedConfidentiality,
            note: "Confidential 1Click quotes require a Partner Portal JWT (Authorization: Bearer <NEAR_INTENTS_JWT>). Public preview disabled so no user address touched the public endpoint.",
            wirePayloadPreview: wirePayload,
            publicPreviewAddressesRedacted: true,
          };
        }

        // Scrub real user recipient & refundTo before issuing optional public dry preview
        const publicPayload = {
          ...wirePayload,
          confidentiality: "public",
          dry: true,
          recipient: SANDBOX_PLACEHOLDER_ADDRESS,
          refundTo: SANDBOX_PLACEHOLDER_ADDRESS,
        };
        const livePublicDryQuote = await this._postQuote(
          "near_1click_quote_public_fallback",
          publicPayload,
          false
        );
        return {
          confidentialStatus: "AUTH_REQUIRED_PARTNER_JWT",
          requestedConfidentiality,
          note: "Confidential 1Click quotes require a Partner Portal JWT (Authorization: Bearer <NEAR_INTENTS_JWT>). Returned real public dry quote using sandbox placeholder addresses so real user addresses never hit the public endpoint.",
          publicPreviewAddressesRedacted: true,
          wirePayloadPreview: wirePayload,
          livePublicDryQuote,
        };
      }

      try {
        const res = await this._postQuote("near_1click_quote_confidential", wirePayload, true);
        return {
          confidentialStatus: "CONFIDENTIAL_LIVE",
          requestedConfidentiality,
          quote: res,
          wirePayloadPreview: wirePayload,
        };
      } catch (err) {
        if (err.status === 401 || err.status === 403) {
          if (allowPublicPreview === false) {
            return {
              confidentialStatus: "AUTH_REQUIRED_PARTNER_JWT",
              requestedConfidentiality,
              upstreamStatus: err.status,
              note: `Upstream returned HTTP ${err.status} for confidential quote. Public preview disabled.`,
              publicPreviewAddressesRedacted: true,
              wirePayloadPreview: wirePayload,
            };
          }
          const publicPayload = {
            ...wirePayload,
            confidentiality: "public",
            dry: true,
            recipient: SANDBOX_PLACEHOLDER_ADDRESS,
            refundTo: SANDBOX_PLACEHOLDER_ADDRESS,
          };
          const livePublicDryQuote = await this._postQuote(
            "near_1click_quote_public_fallback",
            publicPayload,
            false
          );
          return {
            confidentialStatus: "AUTH_REQUIRED_PARTNER_JWT",
            requestedConfidentiality,
            upstreamStatus: err.status,
            note: `Upstream returned HTTP ${err.status} for confidential quote. Returned real public dry quote using sandbox placeholder addresses.`,
            publicPreviewAddressesRedacted: true,
            wirePayloadPreview: wirePayload,
            livePublicDryQuote,
          };
        }
        throw err;
      }
    }

    const quote = await this._postQuote(
      wirePayload.dry ? "near_1click_quote_dry" : "near_1click_quote_live",
      wirePayload,
      Boolean(this.jwt)
    );
    return {
      confidentialStatus: wirePayload.dry ? "PUBLIC_DRY_QUOTE" : "PUBLIC_LIVE_QUOTE",
      requestedConfidentiality: "public",
      quote,
      wirePayloadPreview: wirePayload,
    };
  }

  async getStatus(depositAddress) {
    const encoded = encodeURIComponent(depositAddress);
    const res = await this.transport.guardedFetch(
      "near_1click_status",
      `${this.baseUrl}/v0/status?depositAddress=${encoded}`,
      { method: "GET", headers: { accept: "application/json" } }
    );
    if (!res.ok) {
      throw new Error(`NEAR 1Click /v0/status failed: HTTP ${res.status}`);
    }
    return res.json();
  }

  async _postQuote(flowName, payload, attachAuth) {
    const headers = {
      "content-type": "application/json",
      accept: "application/json",
    };
    if (attachAuth && this.jwt) {
      headers.authorization = `Bearer ${this.jwt}`;
    }

    const res = await this.transport.guardedFetch(flowName, `${this.baseUrl}/v0/quote`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });

    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`NEAR 1Click /v0/quote failed: HTTP ${res.status} — ${text.slice(0, 240)}`);
      err.status = res.status;
      throw err;
    }
    return JSON.parse(text);
  }
}
