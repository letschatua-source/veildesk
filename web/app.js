const $ = (id) => document.getElementById(id);

let latestReportMarkdown = "";

function setPill(el, text, cls) {
  el.textContent = text;
  el.className = `pill ${cls}`;
}

function showBanner(text) {
  const banner = $("demoBanner");
  banner.classList.remove("hidden");
  banner.textContent = text;
}

function updateWarmupBanner(health) {
  const el = $("warmupBanner");
  if (!el) return;
  if (health?.nymWarmupState === "WARMING_UP_OR_OFFLINE") {
    el.classList.remove("hidden");
    el.textContent =
      `Nym SOCKS5 sidecar warming up or offline (${health.nymSocks5Url}). ` +
      `Typical cold-start warmup: ~${health.estimatedWarmupSec || 20}s. ` +
      `Strict fail-closed is ACTIVE — /api/tokens and /api/quote return HTTP 503 MIXNET_FAIL_CLOSED until ready.`;
  } else {
    el.classList.add("hidden");
  }
}

function shortHash(h) {
  if (!h || h.length < 18) return h || "—";
  return `${h.slice(0, 10)}…${h.slice(-8)}`;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function parseUnitsExact(amountStr, decimals) {
  const cleaned = String(amountStr ?? "").trim();
  if (!/^\d+(\.\d+)?$/.test(cleaned)) {
    throw new Error("Enter a valid positive decimal amount.");
  }
  const [intPart, fracPart = ""] = cleaned.split(".");
  if (fracPart.length > decimals) {
    throw new Error(`Amount exceeds token precision (${decimals} decimals).`);
  }
  const paddedFrac = fracPart.padEnd(decimals, "0");
  const raw = BigInt(intPart + paddedFrac);
  if (raw <= 0n) {
    throw new Error("Amount must be greater than 0.");
  }
  return raw;
}

function getSelectedOriginDecimals() {
  const sel = $("originAsset");
  const opt = sel.options[sel.selectedIndex];
  const parsed = Number(opt?.dataset?.decimals || "18");
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 30 ? parsed : 18;
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, {
    headers: { "content-type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function applyTransportPill(policy) {
  const el = $("pillTransport");
  if (policy === "NYM_SOCKS5") {
    setPill(el, "TRANSPORT: NYM_SOCKS5", "pill-live");
  } else {
    setPill(el, "FAIL-CLOSED: BLOCKED", "pill-ok");
  }
}

function applyNearBadge(status) {
  const el = $("nearBadge");
  if (status === "CONFIDENTIAL_LIVE" || status === "PUBLIC_DRY_QUOTE" || status === "PUBLIC_LIVE_QUOTE") {
    setPill(el, `NEAR 1Click: ${status}`, "pill-live");
  } else if (status === "AUTH_REQUIRED_PARTNER_JWT") {
    setPill(el, "NEAR 1Click: JWT_REQUIRED", "pill-warn");
  } else if (status === "BLOCKED_FAIL_CLOSED") {
    setPill(el, "NEAR 1Click: FAIL_CLOSED", "pill-ok");
  } else if (status === "ERROR") {
    setPill(el, "NEAR 1Click: ERROR", "pill-err");
  } else {
    setPill(el, "NEAR 1Click API", "pill-neutral");
  }
}

function renderTranches(plan) {
  if (!plan?.tranches?.length) return;
  const rows = plan.tranches
    .map(
      (t) => `
      <tr>
        <td>#${escapeHtml(t.index + 1)}</td>
        <td>${escapeHtml(t.amountWei)}</td>
        <td>${escapeHtml(t.sharePct)}%</td>
        <td>+${escapeHtml(t.delayFromNowSec)}s</td>
        <td title="${escapeHtml(t.commitment)}">${escapeHtml(shortHash(t.commitment))}</td>
      </tr>`
    )
    .join("");
  $("trancheTableWrap").innerHTML = `
    <div class="muted mono" style="margin-bottom:4px;">
      Exact BigInt Sum: <strong>${plan.metrics.exactSumVerified ? "VERIFIED" : "FAIL"}</strong> ·
      Total Spread: ${escapeHtml(plan.metrics.totalSpreadSec)}s ·
      Round Slices: ${escapeHtml(plan.metrics.roundSliceCount)}
    </div>
    <table>
      <thead><tr><th>Slice</th><th>Amount (wei)</th><th>Share</th><th>Delay</th><th>Commitment Hash</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
}

function renderQuote(data, fallbackTransport, fallbackProxyStatus) {
  const status = data.confidentialStatus || "UNKNOWN";
  applyNearBadge(status);
  const q = data.quote?.quote || data.livePublicDryQuote?.quote;
  const summary = {
    confidentialStatus: status,
    transportUsed: data.transportUsed || fallbackTransport || "—",
    nymProxyStatus: data.nymProxyStatus || fallbackProxyStatus || "—",
    publicPreviewAddressesRedacted: data.publicPreviewAddressesRedacted || undefined,
    note: data.note || data.error || undefined,
    quoteSummary: q
      ? {
          amountInFormatted: q.amountInFormatted,
          amountOutFormatted: q.amountOutFormatted,
          minAmountOut: q.minAmountOut,
          timeEstimateSec: q.timeEstimate,
        }
      : undefined,
    wireConfidentiality: data.wirePayloadPreview?.confidentiality,
  };
  $("quoteOutput").textContent = JSON.stringify(summary, null, 2);
}

function renderContractTrace(demo) {
  if (!demo?.steps?.length) return;
  const isLive = String(demo.executionEnvironment || "").startsWith("BSC_TESTNET_LIVE");
  $("guardBadge").textContent = isLive ? "LIVE: BSC TESTNET 97" : "SANDBOX: REAL EVM";
  $("contractTrace").innerHTML = demo.steps
    .map((s) => {
      const isBlockedCheck = String(s.step).includes("Blocked");
      const cls = isBlockedCheck ? "trace-item blocked" : "trace-item";
      let detail = `gas=${escapeHtml(s.gasUsed ?? "—")}`;
      if (s.address) detail = `deployed=${escapeHtml(shortHash(s.address))} · ${detail}`;
      if (s.router) detail = `router=${escapeHtml(shortHash(s.router))} · ${detail}`;
      if (s.preExecutionMetadataLeaked !== undefined) {
        detail = `preExecLeaked=${escapeHtml(s.preExecutionMetadataLeaked)} · ${detail}`;
      }
      if (s.error) detail = `reverted=${escapeHtml(s.reverted)} · error=${escapeHtml(s.error)}`;
      if (s.routerDeltaWei) detail = `routerDelta=${escapeHtml(s.routerDeltaWei)} wei · ${detail}`;
      if (s.explorerUrl && /^https:\/\/testnet\.bscscan\.com\/tx\/0x[a-fA-F0-9]+$/.test(s.explorerUrl)) {
        detail = `tx=<a href="${escapeHtml(s.explorerUrl)}" target="_blank" rel="noopener noreferrer" style="color:#38bdf8">${escapeHtml(shortHash(s.txHash))}</a>`;
      }
      return `<div class="${cls}"><strong>${escapeHtml(s.step)}</strong> — ${detail}</div>`;
    })
    .join("");
}

function renderAudit(audit) {
  if (!audit) return;
  $("nymProxyUrl").textContent = audit.nymSocks5Url;
  $("allowlistVal").textContent = (audit.allowlist || []).join(", ");
  const online = audit.nymProxyStatus === "ONLINE";
  $("nymStatusDetail").textContent = online
    ? "READY (mixnet active)"
    : `${audit.nymWarmupState || "WARMING_UP_OR_OFFLINE"} (~${audit.estimatedWarmupSec || 20}s warmup)`;
  setPill($("pillNym"), online ? "NYM: LIVE" : "NYM: PENDING_DAEMON", online ? "pill-live" : "pill-warn");
  applyTransportPill(audit.transportPolicy);
  updateWarmupBanner(audit);

  const ba = audit.bypassAudit;
  if (ba) {
    setPill(
      $("bypassBadge"),
      ba.allPassed ? "FAIL-CLOSED: PASS" : "FAIL-CLOSED: FAIL",
      ba.allPassed ? "pill-ok" : "pill-err"
    );
    $("leakGuardSummary").textContent = `${ba.allPassed ? "PASS" : "FAIL"} (${ba.tests.length} checks, ${ba.totalLeakedPackets} leaked, guard=${audit.leakGuardActive ? "ON" : "OFF"})`;
    $("auditTestsWrap").innerHTML = `
      <table>
        <thead><tr><th>Negative Test</th><th>Error Code</th><th>Result</th></tr></thead>
        <tbody>
          ${ba.tests
            .map(
              (t) => `<tr>
                <td>${escapeHtml(t.name)}</td>
                <td>${escapeHtml(t.errorCode || "NONE")}</td>
                <td><strong>${escapeHtml(t.passed ? "PASS" : "FAIL")}</strong></td>
              </tr>`
            )
            .join("")}
        </tbody>
      </table>`;
  }

  const flows = audit.recentFlows || [];
  if (flows.length) {
    $("ledgerWrap").innerHTML = `
      <table>
        <thead><tr><th>Flow</th><th>Host</th><th>Transport</th><th>Outcome</th><th>ms</th></tr></thead>
        <tbody>
          ${flows
            .slice(0, 8)
            .map(
              (f) => `<tr>
                <td>${escapeHtml(f.flowName)}</td>
                <td>${escapeHtml(f.urlHost)}</td>
                <td>${escapeHtml(f.transport)}</td>
                <td>${escapeHtml(f.outcome)}</td>
                <td>${escapeHtml(f.latencyMs ?? "—")}</td>
              </tr>`
            )
            .join("")}
        </tbody>
      </table>`;
  }
}

async function loadInitial() {
  try {
    const [health, audit, report] = await Promise.all([
      fetchJson("/api/health"),
      fetchJson("/api/routing-audit"),
      fetchJson("/api/routing-report"),
    ]);

    setPill(
      $("pillJwt"),
      health.nearIntentsJwtConfigured ? "1CLICK JWT: CONFIGURED" : "1CLICK JWT: AUTH_REQUIRED",
      health.nearIntentsJwtConfigured ? "pill-live" : "pill-warn"
    );
    applyTransportPill(health.transportPolicy);
    updateWarmupBanner(health);
    renderAudit(audit);
    latestReportMarkdown = report.markdown || "";
    $("reportViewer").textContent = latestReportMarkdown;
  } catch (err) {
    showBanner(`Initialization error: ${err.message}`);
  }

  // Non-blocking load of live NEAR 1Click tokens (succeeds only when Nym SOCKS5 is active)
  try {
    const tokens = await fetchJson("/api/tokens");
    if (tokens.bscTokens?.length) {
      $("originAsset").innerHTML = tokens.bscTokens
        .map(
          (t) =>
            `<option value="${escapeHtml(t.assetId)}" data-decimals="${escapeHtml(
              t.decimals ?? 18
            )}">${escapeHtml(t.symbol)} (BSC · ${escapeHtml(t.decimals ?? 18)}d)</option>`
        )
        .join("");
    }
    if (tokens.destinationTokens?.length) {
      const preferred = tokens.destinationTokens.slice(0, 40);
      $("destAsset").innerHTML = preferred
        .map(
          (t) =>
            `<option value="${escapeHtml(t.assetId)}">${escapeHtml(t.symbol)} (${escapeHtml(
              String(t.blockchain).toUpperCase()
            )})</option>`
        )
        .join("");
      const ethUsdc = preferred.find(
        (t) => String(t.blockchain).toLowerCase() === "eth" && String(t.symbol).toUpperCase() === "USDC"
      );
      if (ethUsdc) $("destAsset").value = ethUsdc.assetId;
    }
  } catch {
    // Keep default options when fail-closed
  }
}

$("btnBuildTranches").addEventListener("click", async () => {
  try {
    const decimals = getSelectedOriginDecimals();
    const totalWei = parseUnitsExact($("amountInput").value, decimals).toString();
    const data = await fetchJson("/api/tranches", {
      method: "POST",
      body: JSON.stringify({
        totalWei,
        trancheCount: Number($("trancheCount").value),
        minDelaySec: Number($("minDelaySec").value),
        destinationAsset: $("destAsset").value,
      }),
    });
    renderTranches(data.plan);
  } catch (err) {
    $("quoteOutput").textContent = `Tranche error: ${err.message}`;
  }
});

$("btnFetchQuote").addEventListener("click", async () => {
  const btn = $("btnFetchQuote");
  btn.disabled = true;
  $("quoteOutput").textContent = "Querying NEAR 1Click /v0/quote via Nym SOCKS5...";
  try {
    const decimals = getSelectedOriginDecimals();
    const amount = parseUnitsExact($("amountInput").value, decimals).toString();
    const data = await fetchJson("/api/quote", {
      method: "POST",
      body: JSON.stringify({
        originAsset: $("originAsset").value,
        destinationAsset: $("destAsset").value,
        amount,
        confidentiality: $("confidentiality").value,
        dry: true,
      }),
    });
    renderQuote(data);
    const audit = await fetchJson("/api/routing-audit");
    renderAudit(audit);
  } catch (err) {
    applyNearBadge("BLOCKED_FAIL_CLOSED");
    $("quoteOutput").textContent = `Quote blocked/error: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
});

$("btnDemoRun").addEventListener("click", async () => {
  const btn = $("btnDemoRun");
  btn.disabled = true;
  btn.textContent = "Running Judge Sandbox Demo...";
  try {
    const decimals = getSelectedOriginDecimals();
    parseUnitsExact($("amountInput").value, decimals);
    const res = await fetchJson("/api/demo-run", {
      method: "POST",
      body: JSON.stringify({
        amountBnb: $("amountInput").value.trim() || "0.1",
        trancheCount: Number($("trancheCount").value || 3),
        confidentiality: $("confidentiality").value || "public",
        destinationAsset: $("destAsset").value,
      }),
    });

    showBanner(
      `DEMO COMPLETE — Policy: ${res.transportPolicy} | ` +
        `EVM: ${res.badges.evmContract} | ` +
        `BSC RPC: ${res.badges.bscRpc} | ` +
        `NEAR Quote: ${res.badges.nearQuote} | ` +
        `Nym: ${res.badges.nymMixnet} | ` +
        `Fail-Closed Guard: ${res.badges.failClosedGuard}`
    );

    $("bscProbeVal").textContent =
      res.bscProbe?.status === "LIVE"
        ? `LIVE · chainId=${res.bscProbe.chainId} · block=${res.bscProbe.blockNumber} (${res.bscProbe.transport})`
        : `${res.bscProbe?.status || "UNAVAILABLE"} (${res.bscProbe?.code || res.bscProbe?.error || "offline"})`;

    renderContractTrace(res.contractDemo);
    renderTranches(res.tranchePlan);
    renderQuote(res.nearQuote, res.liveDataTransport, res.nymProxyStatus);
    applyTransportPill(res.transportPolicy);

    const audit = await fetchJson("/api/routing-audit");
    renderAudit(audit);
  } catch (err) {
    showBanner(`Demo failed: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = "Run 1-Click Judge Sandbox Demo";
  }
});

$("btnRefreshAudit").addEventListener("click", async () => {
  try {
    const [audit, report] = await Promise.all([
      fetchJson("/api/routing-audit"),
      fetchJson("/api/routing-report"),
    ]);
    renderAudit(audit);
    latestReportMarkdown = report.markdown || "";
    $("reportViewer").textContent = latestReportMarkdown;
  } catch (err) {
    showBanner(`Refresh audit error: ${err.message}`);
  }
});

$("btnCopyReport").addEventListener("click", async () => {
  if (!latestReportMarkdown) return;
  try {
    await navigator.clipboard.writeText(latestReportMarkdown);
    $("btnCopyReport").textContent = "Copied!";
    setTimeout(() => ($("btnCopyReport").textContent = "Copy Markdown"), 1500);
  } catch {
    $("btnCopyReport").textContent = "Copy Failed";
  }
});

loadInitial();
