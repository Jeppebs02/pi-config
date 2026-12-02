import { test } from "node:test";
import assert from "node:assert/strict";
import { planScopeSync } from "../src/burp-sync.ts";
import { parseScopeTxt, Scope } from "../src/scope.ts";
import type { Artifacts } from "../src/manifest.ts";

const scopeTxt = "allow host app.example.com\nallow wildcard api.example.com\nallow cidr 10.0.0.0/24\ndeny host admin.example.com\n";
const art = { scopeEntries: parseScopeTxt(scopeTxt), scope: new Scope(parseScopeTxt(scopeTxt)) } as unknown as Artifacts;

test("plan: includes and excludes derived from scope entries, CIDRs reported as unverified", () => {
  const p = planScopeSync(art);
  assert.deepEqual(p.includes.map((i) => i.pattern), ["https://app.example.com"]);
  assert.deepEqual(p.excludes.map((e) => e.pattern), ["https://admin.example.com"]);
  assert.ok(p.unverified.some((u) => u.includes("wildcard *.api.example.com")));
  assert.ok(p.unverified.some((u) => u.includes("cidr 10.0.0.0/24")));
});

test("plan: probes expect allow hosts in, deny hosts and a canary out", () => {
  const p = planScopeSync(art);
  const by = Object.fromEntries(p.probes.map((x) => [x.url, x.expect]));
  assert.equal(by["https://app.example.com/"], true);
  assert.equal(by["https://probe.api.example.com/"], undefined, "wildcards are not probed as in-scope");
  assert.equal(by["https://admin.example.com/"], false);
  assert.equal(by["https://canary-not-in-scope.invalid/"], false);
});
