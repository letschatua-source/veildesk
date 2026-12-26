import { AsyncLocalStorage } from "node:async_hooks";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";
import { SocksProxyAgent } from "socks-proxy-agent";

export const DEFAULT_BOOTSTRAP_ALLOWLIST = Object.freeze([
  "validator.nymtech.net",
  "127.0.0.1",
  "::1",
  "localhost",
]);

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const BIND_ANY_HOSTS = new Set(["0.0.0.0", "::"]);

export class MixnetFailClosedError extends Error {
  constructor(message, { flowName, url, socks5Url, cause } = {}) {
    super(message);
    this.name = "MixnetFailClosedError";
    this.code = "MIXNET_FAIL_CLOSED";
    this.flowName = flowName;
    this.url = url;
    this.socks5Url = socks5Url;
    this.cause = cause;
  }
}

export class ClearnetBypassBlockedError extends Error {
  constructor(message, { urlHost, url, via } = {}) {
    super(message);
    this.name = "ClearnetBypassBlockedError";
    this.code = "CLEARNET_BYPASS_BLOCKED";
    this.urlHost = urlHost;
    this.url = url;
    this.via = via || "fetch";
  }
}

export class FlowLedger {
  constructor({ maxEntries = 500 } = {}) {
    this.maxEntries = maxEntries;
    this.entries = [];
  }

  record(entry) {
    const normalized = {
      id: this.entries.length + 1,
      timestamp: new Date().toISOString(),
      flowName: entry.flowName || "unknown",
      urlHost: entry.urlHost || "unknown",
      method: entry.method || "GET",
      transport: entry.transport || "unknown",
      allowedClearnet: Boolean(entry.allowedClearnet),
      status: entry.status ?? null,
      outcome: entry.outcome || "unknown",
      latencyMs: typeof entry.latencyMs === "number" ? Number(entry.latencyMs.toFixed(1)) : null,
      error: entry.error || null,
    };
    this.entries.push(normalized);
    if (this.entries.length > this.maxEntries) {
      this.entries.shift();
    }
    return normalized;
  }

  list() {
    return [...this.entries];
  }

  summary() {
    const total = this.entries.length;
    const byOutcome = {};
    const byTransport = {};
    let blockedLeaks = 0;
    let failClosedBlocks = 0;
    for (const e of this.entries) {
      byOutcome[e.outcome] = (byOutcome[e.outcome] || 0) + 1;
      byTransport[e.transport] = (byTransport[e.transport] || 0) + 1;
      if (e.outcome === "BLOCKED_CLEARNET_LEAK") blockedLeaks += 1;
      if (e.outcome === "BLOCKED_FAIL_CLOSED") failClosedBlocks += 1;
    }
    return {
      total,
      blockedLeaks,
      failClosedBlocks,
      byOutcome,
      byTransport,
    };
  }

  clear() {
    this.entries = [];
  }
}

// Preserve originals before any LeakGuard installation
const ORIGINAL_NATIVE_FETCH = globalThis.fetch.bind(globalThis);
const ORIGINAL_HTTP_REQUEST = http.request.bind(http);
const ORIGINAL_HTTPS_REQUEST = https.request.bind(https);
const ORIGINAL_HTTP_GET = http.get.bind(http);
const ORIGINAL_HTTPS_GET = https.get.bind(https);
const ORIGINAL_DNS_LOOKUP = dns.lookup.bind(dns);
const ORIGINAL_DNS_PROMISES_LOOKUP = dns.promises.lookup.bind(dns.promises);
const ORIGINAL_NET_SOCKET_CONNECT = net.Socket.prototype.connect;

// Module-private WeakSet — unspoofable by duck-typed objects
const VERIFIED_SOCKS_AGENTS = new WeakSet();

// Scoped opt-in context ONLY for explicit diagnostic direct_audit_only fetches
const AUDIT_DIRECT_ALS = new AsyncLocalStorage();

function stripBrackets(host) {
  return String(host || "").trim().replace(/^\[|\]$/g, "").toLowerCase();
}

export function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.has(stripBrackets(host));
}

export function isHostAllowlisted(host, allowlist = DEFAULT_BOOTSTRAP_ALLOWLIST) {
  const normalized = stripBrackets(host);
  if (!normalized) return false;
  return allowlist.some((entry) => {
    const target = stripBrackets(entry);
    return normalized === target || normalized.endsWith(`.${target}`);
  });
}

function isVerifiedSocksAgent(agent) {
  return Boolean(agent && VERIFIED_SOCKS_AGENTS.has(agent));
}

function normalizeHeaders(headers) {
  if (!headers) return {};
  if (typeof headers.entries === "function") {
    return Object.fromEntries(headers.entries());
  }
  if (Array.isArray(headers)) {
    return Object.fromEntries(headers);
  }
  return { ...headers };
}

function createResponseObject({ status, statusText, headers, bodyBuffer }) {
  const headerMap = new Map();
  for (const [k, v] of Object.entries(headers || {})) {
    if (v === undefined) continue;
    headerMap.set(String(k).toLowerCase(), Array.isArray(v) ? v.join(", ") : String(v));
  }
  const bodyText = bodyBuffer.toString("utf8");
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: statusText || "",
    headers: {
      get(name) {
        return headerMap.get(String(name).toLowerCase()) ?? null;
      },
      entries() {
        return headerMap.entries();
      },
    },
    async text() {
      return bodyText;
    },
    async json() {
      return JSON.parse(bodyText);
    },
  };
}

function requestViaSocksAgent(url, init, agent, timeoutMs) {
  const parsed = new URL(url);
  const requestFn = parsed.protocol === "https:" ? ORIGINAL_HTTPS_REQUEST : ORIGINAL_HTTP_REQUEST;
  const method = (init?.method || "GET").toUpperCase();
  const headers = normalizeHeaders(init?.headers);
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === "accept-encoding") delete headers[k];
  }
  headers["accept-encoding"] = "identity";
  const body = init?.body ? (Buffer.isBuffer(init.body) ? init.body : Buffer.from(String(init.body), "utf8")) : null;
  if (body && !headers["content-length"] && !headers["Content-Length"]) {
    headers["content-length"] = String(body.byteLength);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let req = null;

    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(wallTimer);
      resolve(val);
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(wallTimer);
      reject(err);
    };

    const wallTimer = setTimeout(() => {
      const err = new Error(`SOCKS5 mixnet request exceeded wall-clock timeout (${timeoutMs}ms)`);
      if (req) req.destroy(err);
      finishReject(err);
    }, timeoutMs);

    req = requestFn(
      parsed,
      {
        method,
        headers,
        agent,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("error", finishReject);
        res.on("aborted", () => finishReject(new Error("SOCKS5 mixnet response stream aborted")));
        res.on("end", () => {
          let bodyBuffer = Buffer.concat(chunks);
          const enc = String(res.headers?.["content-encoding"] || "").toLowerCase().trim();
          try {
            if (enc === "gzip") bodyBuffer = zlib.gunzipSync(bodyBuffer);
            else if (enc === "br") bodyBuffer = zlib.brotliDecompressSync(bodyBuffer);
            else if (enc === "deflate") bodyBuffer = zlib.inflateSync(bodyBuffer);
          } catch (zErr) {
            return finishReject(new Error(`SOCKS5 mixnet response decompression failed (${enc}): ${zErr.message}`));
          }
          finishResolve(
            createResponseObject({
              status: res.statusCode || 0,
              statusText: res.statusText || "",
              headers: res.headers,
              bodyBuffer,
            })
          );
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error(`SOCKS5 mixnet socket timed out after ${timeoutMs}ms`));
    });
    req.on("error", finishReject);

    if (body) {
      req.write(body);
    }
    req.end();
  });
}

function extractRequestMeta(args) {
  const [first, second] = args;
  let urlStr = "";
  let host = "unknown";
  let options = {};

  if (typeof first === "string" || first instanceof URL) {
    urlStr = String(first);
    try {
      host = new URL(urlStr).hostname;
    } catch {
      host = "invalid-url";
    }
    if (second && typeof second === "object" && typeof second !== "function") {
      options = second;
    }
  } else if (first && typeof first === "object") {
    options = first;
    host = first.hostname || (first.host ? String(first.host).split(":")[0] : "unknown");
    urlStr = `${first.protocol || "http:"}//${host}${first.path || "/"}`;
  }
  return { urlStr, host, options };
}

function extractSocketConnectTarget(args) {
  // Node passes normalized [options, cb] array, (options, cb), (port, host, cb), or (path, cb)
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const second = Array.isArray(args[0]) ? args[0][1] : args[1];

  if (first && typeof first === "object") {
    if (first.path) return { isIpc: true, host: "localhost" };
    return {
      isIpc: false,
      host: first.host || first.hostname || "localhost",
      port: first.port ?? null,
    };
  }
  if (typeof first === "string" && Number.isNaN(Number(first))) {
    return { isIpc: true, host: "localhost" };
  }
  // (port, host?, cb?)
  const host = typeof second === "string" ? second : "localhost";
  return { isIpc: false, host, port: Number(first) };
}

let activeLeakGuard = null;

/**
 * Installs an unspoofable runtime clearnet leak guard across:
 *   - globalThis.fetch
 *   - node:http.request / http.get
 *   - node:https.request / https.get
 *   - node:dns.lookup / dns.promises.lookup
 *   - node:net.Socket.prototype.connect
 *
 * Non-allowlisted outbound traffic is blocked unless it carries a verified
 * MixnetTransport-issued SocksProxyAgent (private WeakSet) or connects to loopback
 * (e.g., local nym-socks5-client at 127.0.0.1:1080).
 */
export function installLeakGuard({
  ledger = new FlowLedger(),
  allowlist = DEFAULT_BOOTSTRAP_ALLOWLIST,
  nativeFetch = ORIGINAL_NATIVE_FETCH,
} = {}) {
  if (activeLeakGuard) {
    uninstallLeakGuard();
  }

  function recordAndThrowBlock(via, host, url = null) {
    const err = new ClearnetBypassBlockedError(
      `Clearnet leak guard blocked direct ${via} to ${host}. Route outbound traffic via MixnetTransport.`,
      { urlHost: host, url: url || host, via }
    );
    ledger.record({
      flowName: `unguarded_${via.replace(/[^\w]/g, "_")}`,
      urlHost: host,
      method: "OUTBOUND",
      transport: "direct_blocked",
      allowedClearnet: false,
      status: null,
      outcome: "BLOCKED_CLEARNET_LEAK",
      latencyMs: 0,
      error: err.message,
    });
    throw err;
  }

  const guardedGlobalFetch = async (input, init) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input?.url || "";
    let host = "unknown";
    try {
      host = new URL(urlStr).hostname;
    } catch {
      host = "invalid-url";
    }

    if (isHostAllowlisted(host, allowlist)) {
      const started = performance.now();
      const res = await nativeFetch(input, init);
      ledger.record({
        flowName: "bootstrap_allowlist_fetch",
        urlHost: host,
        method: init?.method || "GET",
        transport: "clearnet_bootstrap_allowlist",
        allowedClearnet: true,
        status: res.status,
        outcome: "ALLOWLISTED",
        latencyMs: performance.now() - started,
      });
      return res;
    }

    recordAndThrowBlock("fetch", host, urlStr);
  };

  function makeNodeRequestGuard(origFn, protoLabel) {
    return function guardedNodeRequest(...args) {
      const { urlStr, host, options } = extractRequestMeta(args);
      if (isHostAllowlisted(host, allowlist) || isVerifiedSocksAgent(options?.agent)) {
        return origFn(...args);
      }
      recordAndThrowBlock(protoLabel, host, urlStr);
    };
  }

  const guardedDnsLookup = (hostname, ...rest) => {
    const normalizedHost = String(hostname || "").trim();
    if (
      AUDIT_DIRECT_ALS.getStore() === true ||
      isHostAllowlisted(hostname, allowlist) ||
      BIND_ANY_HOSTS.has(normalizedHost)
    ) {
      return ORIGINAL_DNS_LOOKUP(hostname, ...rest);
    }
    const cb = rest[rest.length - 1];
    try {
      recordAndThrowBlock("dns.lookup", String(hostname));
    } catch (err) {
      if (typeof cb === "function") {
        process.nextTick(() => cb(err));
        return;
      }
      throw err;
    }
  };

  const guardedDnsPromisesLookup = async (hostname, ...rest) => {
    if (AUDIT_DIRECT_ALS.getStore() === true || isHostAllowlisted(hostname, allowlist)) {
      return ORIGINAL_DNS_PROMISES_LOOKUP(hostname, ...rest);
    }
    recordAndThrowBlock("dns.promises.lookup", String(hostname));
  };

  function guardedSocketConnect(...args) {
    const target = extractSocketConnectTarget(args);
    if (
      target.isIpc ||
      AUDIT_DIRECT_ALS.getStore() === true ||
      isLoopbackHost(target.host) ||
      isHostAllowlisted(target.host, allowlist)
    ) {
      return ORIGINAL_NET_SOCKET_CONNECT.apply(this, args);
    }
    recordAndThrowBlock("net.connect", String(target.host), `tcp://${target.host}:${target.port ?? "?"}`);
  }

  globalThis.fetch = guardedGlobalFetch;
  http.request = makeNodeRequestGuard(ORIGINAL_HTTP_REQUEST, "http.request");
  https.request = makeNodeRequestGuard(ORIGINAL_HTTPS_REQUEST, "https.request");
  http.get = makeNodeRequestGuard(ORIGINAL_HTTP_GET, "http.get");
  https.get = makeNodeRequestGuard(ORIGINAL_HTTPS_GET, "https.get");
  dns.lookup = guardedDnsLookup;
  dns.promises.lookup = guardedDnsPromisesLookup;
  net.Socket.prototype.connect = guardedSocketConnect;

  activeLeakGuard = { previousFetch: nativeFetch, ledger, allowlist };
  return { ledger, allowlist };
}

export function uninstallLeakGuard() {
  if (activeLeakGuard) {
    globalThis.fetch = activeLeakGuard.previousFetch;
    http.request = ORIGINAL_HTTP_REQUEST;
    https.request = ORIGINAL_HTTPS_REQUEST;
    http.get = ORIGINAL_HTTP_GET;
    https.get = ORIGINAL_HTTPS_GET;
    dns.lookup = ORIGINAL_DNS_LOOKUP;
    dns.promises.lookup = ORIGINAL_DNS_PROMISES_LOOKUP;
    net.Socket.prototype.connect = ORIGINAL_NET_SOCKET_CONNECT;
    activeLeakGuard = null;
  }
}

export function isLeakGuardInstalled() {
  return activeLeakGuard !== null;
}

export function getActiveLeakGuardLedger() {
  return activeLeakGuard?.ledger || null;
}

/**
 * Planned browser/Wasm @nymproject/mix-fetch adapter descriptor.
 * Not installed in the Node backend (Node routes via socks-proxy-agent over socks5h://).
 */
export function createMixFetchConfig({
  preferredGateway = null,
  hiddenService = false,
  allowedDomains = [
    "data-seed-prebsc-1-s1.bnbchain.org",
    "1click.chaindefuser.com",
    "api.ipify.org",
  ],
} = {}) {
  return {
    package: "@nymproject/mix-fetch",
    status: "PLANNED_BROWSER_ADAPTER_NOT_INSTALLED_IN_NODE_BACKEND",
    mode: "mixfetch",
    failClosed: true,
    preferredGateway,
    hiddenService,
    allowedDomains,
    clearnetFallback: false,
    note: "Browser/Wasm adapter config only; Node backend routes via socks-proxy-agent over loopback socks5h:// to enforce remote DNS resolution.",
  };
}

export class MixnetTransport {
  constructor({
    mode = "socks5",
    socks5Url = "socks5h://127.0.0.1:1080",
    failClosed = true,
    timeoutMs = 12000,
    ledger = new FlowLedger(),
    nativeFetch = ORIGINAL_NATIVE_FETCH,
  } = {}) {
    if (!["socks5", "mixfetch", "direct_audit_only"].includes(mode)) {
      throw new Error(`Unsupported MixnetTransport mode: ${mode}`);
    }
    if (mode === "direct_audit_only" && Boolean(failClosed)) {
      throw new Error(
        "Refusing MixnetTransport({ mode: 'direct_audit_only', failClosed: true }): direct_audit_only bypasses the mixnet and is only allowed with failClosed: false."
      );
    }

    let verifiedAgent = null;
    if (mode === "socks5") {
      let parsedProxy;
      try {
        parsedProxy = new URL(socks5Url);
      } catch {
        throw new Error(`Invalid NYM_SOCKS5_URL: ${socks5Url}`);
      }
      if (parsedProxy.protocol !== "socks5h:") {
        throw new Error(
          `Refusing proxy protocol '${parsedProxy.protocol}' for NYM_SOCKS5_URL (${socks5Url}). Must use 'socks5h://' so DNS resolves remotely through Nym mixnet.`
        );
      }
      if (!isLoopbackHost(parsedProxy.hostname)) {
        throw new Error(
          `Refusing non-loopback NYM_SOCKS5_URL host '${parsedProxy.hostname}'. Must bind to loopback (127.0.0.1, ::1, or localhost) to prevent LAN/WAN traffic leaks.`
        );
      }
      verifiedAgent = new SocksProxyAgent(socks5Url);
      VERIFIED_SOCKS_AGENTS.add(verifiedAgent);
    }

    this.mode = mode;
    this.socks5Url = socks5Url;
    this.failClosed = Boolean(failClosed);
    this.timeoutMs = timeoutMs;
    this.ledger = ledger;
    this._nativeFetch = nativeFetch;
    this._agent = verifiedAgent;
  }

  async guardedFetch(flowName, url, init = {}) {
    const parsed = new URL(url);
    const method = (init?.method || "GET").toUpperCase();
    const started = performance.now();

    if (this.mode === "direct_audit_only") {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        try {
          const res = await AUDIT_DIRECT_ALS.run(true, () =>
            this._nativeFetch(url, {
              ...init,
              signal: init.signal || controller.signal,
            })
          );
          this.ledger.record({
            flowName,
            urlHost: parsed.hostname,
            method,
            transport: "diagnostic_clearnet_baseline",
            allowedClearnet: true,
            status: res.status,
            outcome: "OK_BASELINE",
            latencyMs: performance.now() - started,
          });
          return res;
        } finally {
          clearTimeout(timer);
        }
      } catch (err) {
        this.ledger.record({
          flowName,
          urlHost: parsed.hostname,
          method,
          transport: "diagnostic_clearnet_baseline",
          allowedClearnet: true,
          status: null,
          outcome: "ERROR_BASELINE",
          latencyMs: performance.now() - started,
          error: err.message,
        });
        throw err;
      }
    }

    if (this.mode === "mixfetch") {
      const err = new MixnetFailClosedError(
        "Node runtime cannot invoke browser/Wasm @nymproject/mix-fetch directly; start nym-socks5-client and use NYM_MODE=socks5.",
        { flowName, url, socks5Url: null }
      );
      this.ledger.record({
        flowName,
        urlHost: parsed.hostname,
        method,
        transport: "mixfetch",
        allowedClearnet: false,
        status: null,
        outcome: "BLOCKED_FAIL_CLOSED",
        latencyMs: performance.now() - started,
        error: err.message,
      });
      throw err;
    }

    // NYM_MODE === "socks5" (strict fail-closed, remote DNS via loopback socks5h://)
    try {
      const res = await requestViaSocksAgent(url, init, this._agent, this.timeoutMs);
      this.ledger.record({
        flowName,
        urlHost: parsed.hostname,
        method,
        transport: `nym_socks5 (${this.socks5Url})`,
        allowedClearnet: false,
        status: res.status,
        outcome: "OK_MIXNET",
        latencyMs: performance.now() - started,
      });
      return res;
    } catch (cause) {
      if (this.failClosed) {
        const err = new MixnetFailClosedError(
          `Nym SOCKS5 proxy unreachable at ${this.socks5Url} for flow "${flowName}" (${parsed.hostname}). Fail-closed policy aborted request with ZERO clearnet fallback.`,
          { flowName, url, socks5Url: this.socks5Url, cause }
        );
        this.ledger.record({
          flowName,
          urlHost: parsed.hostname,
          method,
          transport: `nym_socks5 (${this.socks5Url})`,
          allowedClearnet: false,
          status: null,
          outcome: "BLOCKED_FAIL_CLOSED",
          latencyMs: performance.now() - started,
          error: cause?.message || String(cause),
        });
        throw err;
      }

      const res = await this._nativeFetch(url, init);
      this.ledger.record({
        flowName,
        urlHost: parsed.hostname,
        method,
        transport: "clearnet_fallback_UNSAFE",
        allowedClearnet: true,
        status: res.status,
        outcome: "FALLBACK_USED",
        latencyMs: performance.now() - started,
      });
      return res;
    }
  }
}
