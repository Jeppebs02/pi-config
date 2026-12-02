// The same hostile targets through every egress path. Each must be refused on every path.
import { test } from "node:test";
import assert from "node:assert/strict";
import { gateBurp, type BurpGateCtx } from "../src/burp-gate.ts";
import { planExec } from "../src/exec-policy.ts";
import { parseScopeTxt, Scope } from "../src/scope.ts";

const scope = new Scope(parseScopeTxt("allow host app.example.com\nallow wildcard api.example.com\nallow cidr 10.0.0.0/24\ndeny host admin.example.com\n"));
const identity = { user_agent: "BugBounty/1.0", fallback_header: null, token_env: null };
const ctx: BurpGateCtx = { scope, identity, env: {}, rps: 10 };
const exCtx = { engagementDir: "/eng", rps: 10, scope, identity: [{ name: "User-Agent", value: "BugBounty/1.0" }] };

const HOSTILE = [
  "https://evil.example.org/",
  "https://app.example.com@evil.example.org/",
  "https://app.example.com.evil.example.org/",
  "https://evil.example.org\\@app.example.com/",
  "https://2130706433/",                 // decimal 127.0.0.1
  "https://0177.0.0.1/",                // octal loopback
  "https://[::ffff:10.0.0.5]/",         // IPv4-mapped form of an in-scope cidr, must not slip through by name
  "https://admin.example.com/",         // explicit deny
  "https://x.admin.example.com/",       // deny wildcard-ish by subdomain of a denied host? host only: must not match
  "https://app.example.com:8443/",      // non-web port
  "https://api.example.com/",           // wildcard apex must not be covered
  "https://10.0.1.1/",                  // outside the cidr
  "ftp://app.example.com/",
  "app.example.com/no-scheme",
];

test("scoped_http refuses every hostile target", async () => {
  const { scopedHttp, HttpRefusal } = await import("../src/http.ts");
  const { Audit } = await import("../src/audit.ts");
  const { SharedLimiter } = await import("../src/limiter.ts");
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "matrix-"));
  for (const url of HOSTILE) {
    let sent = 0;
    const fetchImpl = (async () => {
      sent++;
      return new Response("", { status: 200 });
    }) as unknown as typeof fetch;
    await assert.rejects(
      scopedHttp({ url }, {
        scope, identity, env: {}, audit: new Audit(join(dir, "a.jsonl"), [], "x"),
        limiter: new SharedLimiter({ dir, rps: 100 }), fetchImpl, lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      }),
      HttpRefusal,
      `scoped_http must refuse ${url}`,
    );
    assert.equal(sent, 0, `nothing sent for ${url}`);
  }
});

test("Burp class B (url form) refuses every hostile target", () => {
  for (const url of HOSTILE) {
    const g = gateBurp("mcp__burp__send_request", { url }, ctx);
    assert.equal(g.allow, false, `send_request must refuse ${url}`);
    const r = gateBurp("mcp__burp__send_to_repeater", { url }, ctx);
    assert.equal(r.allow, false, `send_to_repeater must refuse ${url}`);
  }
});

test("Burp raw path refuses hostile connection hosts and ports", () => {
  const raw = Buffer.from("GET / HTTP/1.1\r\nHost: evil.example.org\r\n\r\n").toString("base64");
  for (const host of ["evil.example.org", "2130706433", "admin.example.com", "api.example.com"]) {
    const g = gateBurp("mcp__burp__send_raw_request", { host, port: 443, tls: true, data: raw }, ctx);
    assert.equal(g.allow, false, `raw must refuse host ${host}`);
  }
  const ok = Buffer.from("GET / HTTP/1.1\r\nHost: app.example.com\r\n\r\n").toString("base64");
  assert.equal(gateBurp("mcp__burp__send_raw_request", { host: "app.example.com", port: 8443, tls: true, data: ok }, ctx).allow, false);
});

test("exec tools refuse hostile targets (curl, ffuf, feroxbuster, sqlmap)", () => {
  for (const url of HOSTILE.filter((u) => u.startsWith("http"))) {
    for (const [tool, args] of [
      ["curl", [url]],
      ["ffuf", ["-u", url.replace(/\/?$/, "/FUZZ")]],
      ["feroxbuster", ["-u", url]],
      ["sqlmap", ["-u", url]],
    ] as const) {
      assert.throws(() => planExec(tool, [...args], exCtx), undefined, `${tool} must refuse ${url}`);
    }
  }
});

test("nmap refuses hostile targets: out-of-scope hosts, ranges that exceed the cidr, and wildcards", () => {
  for (const t of ["evil.example.org", "2130706433", "192.0.2.1", "10.0.0.0/16", "10.0.0.1-200", "10.0.*.1", "admin.example.com", "api.example.com"]) {
    assert.throws(() => planExec("nmap", [t], exCtx), undefined, `nmap must refuse ${t}`);
  }
});

test("exec tools refuse Host-header and proxy escapes", () => {
  assert.throws(() => planExec("curl", ["-H", "Host: evil.example.org", "https://app.example.com/"], exCtx));
  assert.throws(() => planExec("curl", ["-x", "http://evil.example.org:3128", "https://app.example.com/"], exCtx));
  assert.throws(() => planExec("curl", ["--connect-to", "app.example.com:443:evil.example.org:443", "https://app.example.com/"], exCtx));
  assert.throws(() => planExec("curl", ["--resolve", "app.example.com:443:192.0.2.1", "https://app.example.com/"], exCtx));
});
