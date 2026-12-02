import { test } from "node:test";
import assert from "node:assert/strict";
import { parseScopeTxt, Scope, cidrWithin, ScopeParseError } from "../src/scope.ts";

const SCOPE_TXT = `# header
allow host app.example.com
allow wildcard api.example.com
allow host backend.example.net
allow cidr 10.0.0.0/24
allow cidr 2001:db8::/32
deny host admin.example.com
deny wildcard staging.example.com
`;
const scope = new Scope(parseScopeTxt(SCOPE_TXT));

test("default deny for unlisted hosts", () => {
  assert.equal(scope.decideHost("evil.example.org").allowed, false);
});

test("exact host allows only that host", () => {
  assert.equal(scope.decideHost("app.example.com").allowed, true);
  assert.equal(scope.decideHost("evilapp.example.com").allowed, false);
  assert.equal(scope.decideHost("app.example.com.evil.net").allowed, false);
});

test("wildcard matches subdomains only, never the apex", () => {
  assert.equal(scope.decideHost("v2.api.example.com").allowed, true);
  assert.equal(scope.decideHost("a.b.api.example.com").allowed, true);
  assert.equal(scope.decideHost("api.example.com").allowed, false);
  assert.equal(scope.decideHost("evilapi.example.com").allowed, false);
});

test("deny always wins over allow", () => {
  const s = new Scope(parseScopeTxt("allow wildcard example.com\ndeny host admin.example.com\n"));
  assert.equal(s.decideHost("admin.example.com").allowed, false);
  assert.equal(s.decideHost("www.example.com").allowed, true);
});

test("deny wildcard covers its subdomains", () => {
  assert.equal(scope.decideHost("x.staging.example.com").allowed, false);
});

test("host normalization: case and trailing dot", () => {
  assert.equal(scope.decideHost("APP.Example.COM.").allowed, true);
});

test("unparseable hosts are denied", () => {
  for (const h of ["", "a b", "x..y", "-bad.example.com", "exa_mple.com", "app.example.com:443"]) {
    assert.equal(scope.decideHost(h).allowed, false, h);
  }
});

test("IPv4 and IPv6 literals match cidr entries", () => {
  assert.equal(scope.decideHost("10.0.0.77").allowed, true);
  assert.equal(scope.decideHost("10.0.1.1").allowed, false);
  assert.equal(scope.decideHost("2001:db8::1").allowed, true);
  assert.equal(scope.decideHost("2001:db9::1").allowed, false);
  assert.equal(scope.decideHost("[2001:db8::1]").allowed, true);
});

test("cidr containment for scanner ranges", () => {
  assert.equal(scope.decideCidrRange("10.0.0.0/25").allowed, true);
  assert.equal(scope.decideCidrRange("10.0.0.0/23").allowed, false, "range wider than the allowed cidr");
  assert.equal(cidrWithin("10.0.0.128/25", "10.0.0.0/24"), true);
  assert.equal(cidrWithin("10.0.0.0/24", "10.0.0.128/25"), false);
});

test("a deny inside an allowed range blocks the whole range", () => {
  const s = new Scope(parseScopeTxt("allow cidr 10.0.0.0/24\ndeny cidr 10.0.0.128/25\n"));
  assert.equal(s.decideCidrRange("10.0.0.0/24").allowed, false);
  assert.equal(s.decideCidrRange("10.0.0.0/25").allowed, true);
});

test("malformed scope.txt is a parse error (fail closed)", () => {
  assert.throws(() => parseScopeTxt("allow host"), ScopeParseError);
  assert.throws(() => parseScopeTxt("permit host a.example.com"), ScopeParseError);
  assert.throws(() => parseScopeTxt("allow host bad_name.example.com"), ScopeParseError);
  assert.throws(() => parseScopeTxt("allow cidr 10.0.0.1/33"), ScopeParseError);
});
