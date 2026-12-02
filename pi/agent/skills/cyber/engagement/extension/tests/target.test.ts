import { test } from "node:test";
import assert from "node:assert/strict";
import { parseUrlTarget, parseHostHeader, assertHostMatchesTarget, TargetError } from "../src/target.ts";

test("https default port 443, http default 80", () => {
  assert.deepEqual(parseUrlTarget("https://App.Example.com/x?y=1"), { scheme: "https", host: "app.example.com", port: 443 });
  assert.deepEqual(parseUrlTarget("http://app.example.com"), { scheme: "http", host: "app.example.com", port: 80 });
});

test("explicit web ports allowed, others refused", () => {
  assert.equal(parseUrlTarget("https://a.example.com:443/").port, 443);
  assert.throws(() => parseUrlTarget("https://a.example.com:8443/"), TargetError);
});

test("URLs that are ambiguous are refused", () => {
  assert.throws(() => parseUrlTarget("app.example.com/x"), TargetError, "no scheme");
  assert.throws(() => parseUrlTarget("https://good.example.com@evil.net/"), TargetError, "userinfo");
  assert.throws(() => parseUrlTarget("https://good.example.com\\@evil.net/"), TargetError, "backslash");
  assert.throws(() => parseUrlTarget("ftp://a.example.com/"), TargetError, "scheme");
});

test("IPv6 literal host", () => {
  assert.deepEqual(parseUrlTarget("https://[2001:db8::1]/").host, "2001:db8::1");
});

test("Host header parsing", () => {
  assert.deepEqual(parseHostHeader("App.example.com"), { host: "app.example.com", port: null });
  assert.deepEqual(parseHostHeader("app.example.com:8080"), { host: "app.example.com", port: 8080 });
  assert.deepEqual(parseHostHeader("[2001:db8::1]:443"), { host: "2001:db8::1", port: 443 });
  assert.throws(() => parseHostHeader("a.example.com, evil.net"), TargetError);
  assert.throws(() => parseHostHeader("a.example.com:80:90"), TargetError);
  assert.throws(() => parseHostHeader("a.example.com/x"), TargetError);
});

test("Host header must equal the connection target", () => {
  const conn = parseUrlTarget("https://app.example.com/");
  assertHostMatchesTarget(conn, parseHostHeader("app.example.com"));
  assertHostMatchesTarget(conn, parseHostHeader("app.example.com:443"));
  assert.throws(() => assertHostMatchesTarget(conn, parseHostHeader("other.example.com")), TargetError);
  assert.throws(() => assertHostMatchesTarget(conn, parseHostHeader("app.example.com:80")), TargetError);
});
