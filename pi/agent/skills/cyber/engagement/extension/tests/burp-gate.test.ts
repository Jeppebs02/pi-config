import { test } from "node:test";
import assert from "node:assert/strict";
import { gateBurp, type BurpGateCtx } from "../src/burp-gate.ts";
import { parseScopeTxt, Scope } from "../src/scope.ts";

const scope = new Scope(parseScopeTxt("allow host app.example.com\nallow wildcard api.example.com\n"));
const ctx: BurpGateCtx = {
  scope,
  identity: { user_agent: "BugBounty/1.0", fallback_header: { name: "X-BugBounty", value: "r" }, token_env: "T" },
  env: { T: "tok" },
  rps: 10,
};
const b64 = (s: string) => Buffer.from(s, "latin1").toString("base64");
const gate = (tool: string, args: Record<string, unknown>) => gateBurp(`mcp__burp__${tool}`, args, ctx);

test("class A tools pass through unchanged and cost no tokens", () => {
  const args = { id: 3 };
  const g = gate("proxy_history", args);
  assert.ok(g.allow);
  if (g.allow) {
    assert.deepEqual(g.args, args);
    assert.equal(g.tokens, 0);
  }
});

test("unknown and off-list tools are refused with a reason", () => {
  for (const t of ["brand_new_tool", "active_scan", "intruder_attack", "scope_include", "helper_login", "modify_and_resend", "request_sequence", "send_via_proxy", "render_response"]) {
    const g = gate(t, {});
    assert.equal(g.allow, false, t);
  }
  const g = gate("scope_include", { pattern: "https://evil.example.org/*" });
  assert.equal(g.allow, false);
  if (!g.allow) assert.match(g.reason, /config-editing/);
});

test("send_request: url form, identity injected, redirects forced off, one token", () => {
  const g = gate("send_request", { url: "https://app.example.com/x", headers: { "User-Agent": "evil" }, follow_redirects: true });
  assert.ok(g.allow);
  if (g.allow) {
    assert.equal(g.args.follow_redirects, false);
    const h = g.args.headers as Record<string, string>;
    assert.equal(h["User-Agent"], "BugBounty/1.0");
    assert.equal(h["X-BugBounty"], "r tok");
    assert.equal(g.tokens, 1);
    assert.deepEqual(g.targets, ["https://app.example.com:443"]);
  }
});

test("send_request: connection target out of scope is refused", () => {
  assert.equal(gate("send_request", { url: "https://evil.example.org/" }).allow, false);
});

test("send_request: Host header disagreeing with the connection target is refused", () => {
  const g = gate("send_request", { url: "https://app.example.com/", headers: { Host: "evil.example.org" } });
  assert.equal(g.allow, false);
  if (!g.allow) assert.match(g.reason, /disagrees/);
});

test("send_request: raw form is refused (no checkable connection target)", () => {
  assert.equal(gate("send_request", { request: b64("GET / HTTP/1.1\r\nHost: app.example.com\r\n\r\n") }).allow, false);
});

test("send_request: missing identity token env var fails closed", () => {
  const noTok: BurpGateCtx = { ...ctx, env: {} };
  const g = gateBurp("mcp__burp__send_request", { url: "https://app.example.com/" }, noTok);
  assert.equal(g.allow, false);
});

test("send_raw_request: connection host in scope, exactly one Host header matching it", () => {
  const raw = b64("GET / HTTP/1.1\r\nHost: app.example.com\r\n\r\n");
  const ok = gate("send_raw_request", { host: "app.example.com", port: 443, tls: true, data: raw });
  assert.ok(ok.allow);
  if (ok.allow) assert.equal(Buffer.from(ok.args.data as string, "base64").toString("latin1").includes("User-Agent: BugBounty/1.0\r\n"), true);
  assert.equal(gate("send_raw_request", { host: "evil.example.org", port: 443, tls: true, data: raw }).allow, false);
  assert.equal(gate("send_raw_request", { host: "app.example.com", port: 8443, tls: true, data: raw }).allow, false);
});

test("send_raw_request: two Host headers (smuggling shape) are refused", () => {
  const raw = b64("GET / HTTP/1.1\r\nHost: app.example.com\r\nHost: evil.example.org\r\n\r\n");
  assert.equal(gate("send_raw_request", { host: "app.example.com", port: 443, tls: true, data: raw }).allow, false);
});

test("send_raw_request: Host header differing from the connection host is refused", () => {
  const raw = b64("GET / HTTP/1.1\r\nHost: api.example.com\r\n\r\n");
  assert.equal(gate("send_raw_request", { host: "app.example.com", port: 443, tls: true, data: raw }).allow, false);
});

test("send_batch: url-form items charged one token each, pacing forced inside Burp", () => {
  const g = gate("send_batch", {
    requests: [{ url: "https://app.example.com/1" }, { url: "https://app.example.com/2" }, { url: "https://v2.api.example.com/3" }],
    mode: "parallel",
    concurrency: 50,
    delay_ms: 0,
  });
  assert.ok(g.allow);
  if (g.allow) {
    assert.equal(g.tokens, 3);
    assert.equal(g.args.mode, "sequential");
    assert.equal(g.args.concurrency, 1);
    assert.equal(g.args.delay_ms, 100);
    assert.equal(g.targets.length, 3);
  }
});

test("send_batch: any out-of-scope or raw item refuses the whole batch", () => {
  assert.equal(gate("send_batch", { requests: [{ url: "https://app.example.com/" }, { url: "https://evil.example.org/" }] }).allow, false);
  assert.equal(gate("send_batch", { requests: [{ request: b64("GET / HTTP/1.1\r\nHost: app.example.com\r\n\r\n") }] }).allow, false);
  assert.equal(gate("send_batch", { requests: [] }).allow, false);
});

test("send_to_repeater: scheme in the tab follows the URL", () => {
  const g = gate("send_to_repeater", { url: "http://app.example.com/", use_https: true });
  assert.ok(g.allow);
  if (g.allow) assert.equal(g.args.use_https, false);
});
