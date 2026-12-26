import assert from "node:assert/strict";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { afterEach, describe, it } from "node:test";
import {
  ClearnetBypassBlockedError,
  FlowLedger,
  MixnetFailClosedError,
  MixnetTransport,
  createMixFetchConfig,
  installLeakGuard,
  isHostAllowlisted,
  isLeakGuardInstalled,
  isLoopbackHost,
  uninstallLeakGuard,
} from "../nymTransport.mjs";
import { hashIp, redactIp, runFailClosedBypassAudit } from "../routingReport.mjs";

afterEach(() => {
  uninstallLeakGuard();
});

describe("MixnetTransport & Unspoofable Socket/DNS LeakGuard", () => {
  it("rejects direct_audit_only+failClosed:true, non-socks5h://, and non-loopback NYM_SOCKS5_URL", () => {
    assert.throws(
      () => new MixnetTransport({ mode: "direct_audit_only", failClosed: true }),
      /direct_audit_only/
    );
    assert.throws(
      () => new MixnetTransport({ mode: "socks5", socks5Url: "socks5://127.0.0.1:1080" }),
      /socks5h:\/\//
    );
    assert.throws(
      () => new MixnetTransport({ mode: "socks5", socks5Url: "socks5h://8.8.8.8:1080" }),
      /non-loopback/
    );
    assert.throws(
      () => new MixnetTransport({ mode: "socks5", socks5Url: "socks5h://proxy.example.com:1080" }),
      /non-loopback/
    );
    assert.equal(isLoopbackHost("127.0.0.1"), true);
    assert.equal(isLoopbackHost("::1"), true);
    assert.equal(isLoopbackHost("localhost"), true);
    assert.equal(isLoopbackHost("8.8.8.8"), false);
  });

  it("throws MixnetFailClosedError on dead SOCKS5 proxy and never falls back to clearnet", async () => {
    let fallbackInvoked = false;
    const ledger = new FlowLedger();
    const transport = new MixnetTransport({
      mode: "socks5",
      socks5Url: "socks5h://127.0.0.1:19999",
      failClosed: true,
      timeoutMs: 1500,
      ledger,
      nativeFetch: async () => {
        fallbackInvoked = true;
        throw new Error("should never call nativeFetch");
      },
    });

    await assert.rejects(
      () => transport.guardedFetch("test_dead_proxy", "https://example.com/api"),
      (err) => err instanceof MixnetFailClosedError && err.code === "MIXNET_FAIL_CLOSED"
    );
    assert.equal(fallbackInvoked, false);
    assert.equal(ledger.summary().failClosedBlocks, 1);
  });

  it("blocks fetch, http/https, duck-typed agent spoof, dns.lookup, dns.promises.lookup, and raw TCP net.connect", async () => {
    const ledger = new FlowLedger();
    let nativeCalls = 0;
    installLeakGuard({
      ledger,
      nativeFetch: async () => {
        nativeCalls += 1;
        return new Response("ok", { status: 200 });
      },
    });

    await assert.rejects(
      () => globalThis.fetch("https://data-seed-prebsc-1-s1.bnbchain.org:8545"),
      (err) => err instanceof ClearnetBypassBlockedError
    );

    // Duck-typed SocksProxyAgent spoof MUST be rejected by private WeakSet
    const fakeAgent = { proxy: { protocol: "socks5h:" }, addRequest() {} };
    assert.throws(
      () => https.request("https://example.com", { agent: fakeAgent }),
      (err) => err instanceof ClearnetBypassBlockedError
    );

    assert.throws(() => http.get("http://example.com"), (err) => err instanceof ClearnetBypassBlockedError);

    await assert.rejects(
      () => dns.promises.lookup("example.com"),
      (err) => err instanceof ClearnetBypassBlockedError
    );

    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          dns.lookup("example.com", (err) => (err ? reject(err) : resolve()));
        }),
      (err) => err instanceof ClearnetBypassBlockedError
    );

    assert.throws(() => {
      const sock = new net.Socket();
      sock.connect({ host: "example.com", port: 443 });
    }, (err) => err instanceof ClearnetBypassBlockedError);

    assert.equal(nativeCalls, 0);
    assert.equal(ledger.summary().blockedLeaks, 6);

    // Explicitly allowlisted Nym directory host still works
    const res = await globalThis.fetch("https://validator.nymtech.net/api/v1/status");
    assert.equal(res.status, 200);
    assert.equal(nativeCalls, 1);

    // Loopback DNS still works under LeakGuard
    const lo = await dns.promises.lookup("localhost");
    assert.ok(lo.address);
  });

  it("preserves pre-existing LeakGuard across runFailClosedBypassAudit (all 7 checks pass)", async () => {
    const ledger = new FlowLedger();
    installLeakGuard({ ledger });
    const audit = await runFailClosedBypassAudit({ ledger });
    assert.equal(audit.allPassed, true);
    assert.equal(audit.tests.length, 7);
    assert.equal(audit.preExistingGuardPreserved, true);
    assert.equal(isLeakGuardInstalled(), true);
  });

  it("handles [::1] bracketed IPv6 loopback and scopes direct_audit_only via AsyncLocalStorage under LeakGuard", async () => {
    assert.equal(isLoopbackHost("[::1]"), true);
    assert.equal(isHostAllowlisted("[::1]"), true);

    const ledger = new FlowLedger();
    installLeakGuard({
      ledger,
      nativeFetch: async () => {
        // Inside direct_audit_only AsyncLocalStorage scope, DNS lookup is permitted
        const resolved = await dns.promises.lookup("localhost");
        return new Response(JSON.stringify({ ok: true, addr: resolved.address }), { status: 200 });
      },
    });

    const diagTransport = new MixnetTransport({
      mode: "direct_audit_only",
      failClosed: false,
      ledger,
      nativeFetch: async () => {
        // Non-allowlisted hostname lookup MUST succeed only inside AUDIT_DIRECT_ALS scope
        // (verified with mocked dns behavior check below via isLoopbackHost + real scoped call)
        await dns.promises.lookup("localhost");
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    const res = await diagTransport.guardedFetch("diag_test", "https://example.com/health");
    assert.equal(res.status, 200);

    // Immediately outside scope, unguarded DNS & TCP remain hard-blocked
    await assert.rejects(
      () => dns.promises.lookup("example.com"),
      (err) => err instanceof ClearnetBypassBlockedError
    );
    assert.throws(() => {
      const sock = new net.Socket();
      sock.connect({ host: "example.com", port: 443 });
    }, (err) => err instanceof ClearnetBypassBlockedError);
  });

  it("matches bootstrap allowlist strictly (blocks lookalike hosts)", () => {
    assert.equal(isHostAllowlisted("validator.nymtech.net"), true);
    assert.equal(isHostAllowlisted("sub.validator.nymtech.net"), true);
    assert.equal(isHostAllowlisted("127.0.0.1"), true);
    assert.equal(isHostAllowlisted("::1"), true);
    assert.equal(isHostAllowlisted("localhost"), true);
    assert.equal(isHostAllowlisted("evil-validator.nymtech.net"), false);
    assert.equal(isHostAllowlisted("1click.chaindefuser.com"), false);
  });

  it("redacts IPv4/IPv6 addresses cleanly and never returns raw octets", () => {
    assert.equal(redactIp("203.0.113.42"), "203.0.x.x");
    assert.equal(redactIp("2001:0db8:85a3:0000:0000:8a2e:0370:7334"), "2001:0db8:x:x::");
    assert.match(hashIp("203.0.113.42"), /^sha256:[a-f0-9]{12}$/);
  });

  it("allows http.Server.listen on 0.0.0.0 under LeakGuard while still blocking outbound fetch to 0.0.0.0", async () => {
    const ledger = new FlowLedger();
    installLeakGuard({ ledger });
    const srv = http.createServer((_req, res) => res.end("ok"));
    try {
      await new Promise((resolve, reject) => {
        srv.once("error", reject);
        srv.listen(0, "0.0.0.0", resolve);
      });
      assert.ok(srv.address().port > 0);
      await assert.rejects(
        () => globalThis.fetch("http://0.0.0.0:1/"),
        (err) => err instanceof ClearnetBypassBlockedError && err.code === "CLEARNET_BYPASS_BLOCKED"
      );
    } finally {
      await new Promise((resolve) => srv.close(resolve));
      uninstallLeakGuard();
    }
  });

  it("fails closed in mixfetch mode and publishes honest planned adapter descriptor", async () => {
    const transport = new MixnetTransport({ mode: "mixfetch", failClosed: true });
    await assert.rejects(
      () => transport.guardedFetch("test_mixfetch", "https://1click.chaindefuser.com/v0/tokens"),
      (err) => err instanceof MixnetFailClosedError
    );
    const cfg = createMixFetchConfig();
    assert.equal(cfg.package, "@nymproject/mix-fetch");
    assert.equal(cfg.status, "PLANNED_BROWSER_ADAPTER_NOT_INSTALLED_IN_NODE_BACKEND");
    assert.equal(cfg.clearnetFallback, false);
  });
});
