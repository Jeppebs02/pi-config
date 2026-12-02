// DNS guard: an in-scope name must not resolve to an internal or metadata address.
import { test } from "node:test";
import assert from "node:assert/strict";
import { guardHost, DnsGuardError, internalRange } from "../src/dns-guard.ts";
import { parseScopeTxt, Scope } from "../src/scope.ts";

const scope = new Scope(parseScopeTxt("allow host app.example.com\nallow host lab.example.com\nallow cidr 10.9.0.0/24\n"));
const resolvesTo = (...addrs: string[]) => async () => addrs.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));

test("public addresses are allowed and returned for the audit", async () => {
  const r = await guardHost("app.example.com", scope, resolvesTo("93.184.216.34"));
  assert.deepEqual(r.addresses, ["93.184.216.34"]);
});

test("in-scope name pointing at the cloud metadata address is refused", async () => {
  await assert.rejects(guardHost("app.example.com", scope, resolvesTo("169.254.169.254")), DnsGuardError);
});

test("loopback, RFC1918, CGNAT, link-local and ULA answers are refused", async () => {
  for (const a of ["127.0.0.1", "10.1.2.3", "172.16.5.5", "192.168.1.1", "100.64.0.1", "169.254.10.10", "0.0.0.0", "224.0.0.1",
    "::1", "fc00::1", "fd00:ec2::254", "fe80::1"]) {
    await assert.rejects(guardHost("app.example.com", scope, resolvesTo(a)), DnsGuardError, a);
  }
});

test("IPv4-mapped IPv6 cannot dodge the IPv4 list", async () => {
  await assert.rejects(guardHost("app.example.com", scope, resolvesTo("::ffff:169.254.169.254")), DnsGuardError);
  await assert.rejects(guardHost("app.example.com", scope, resolvesTo("::ffff:127.0.0.1")), DnsGuardError);
});

test("one internal answer among public ones still refuses the whole name", async () => {
  await assert.rejects(guardHost("app.example.com", scope, resolvesTo("93.184.216.34", "10.0.0.7")), DnsGuardError);
});

test("an internal address that the manifest explicitly allows is accepted", async () => {
  const r = await guardHost("lab.example.com", scope, resolvesTo("10.9.0.5"));
  assert.deepEqual(r.addresses, ["10.9.0.5"]);
});

test("no records, or a lookup error, fails closed", async () => {
  await assert.rejects(guardHost("app.example.com", scope, async () => []), DnsGuardError);
  await assert.rejects(guardHost("app.example.com", scope, async () => { throw new Error("ENOTFOUND"); }), DnsGuardError);
});

test("IP literals are vetted without a lookup", async () => {
  await assert.rejects(guardHost("169.254.169.254", scope, async () => { throw new Error("should not look up"); }), DnsGuardError);
  await guardHost("10.9.0.5", scope, async () => { throw new Error("should not look up"); });
});

test("internalRange names the range that matched", () => {
  assert.equal(internalRange("169.254.169.254"), "169.254.0.0/16");
  assert.equal(internalRange("93.184.216.34"), null);
});
