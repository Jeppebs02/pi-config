import { test } from "node:test";
import assert from "node:assert/strict";
import { fingerprint, normalizeEndpoint } from "../src/fingerprint.ts";

const base = { vuln_class: "idor", host: "App.Example.com", endpoint: "/api/orders/1234", method: "get", param: "order_id" };

test("numeric and UUID path segments collapse to {id}", () => {
  assert.equal(normalizeEndpoint("/api/orders/1234/items/9"), "/api/orders/{id}/items/{id}");
  assert.equal(normalizeEndpoint("/u/123e4567-e89b-12d3-a456-426614174000/x"), "/u/{id}/x");
});

test("query values, query names and fragments are dropped", () => {
  assert.equal(normalizeEndpoint("/a/b?x=1&y=2#frag"), "/a/b");
  assert.equal(normalizeEndpoint("/a/b?"), "/a/b");
});

test("trailing slash is removed, root is kept, missing leading slash is added", () => {
  assert.equal(normalizeEndpoint("/a/b/"), "/a/b");
  assert.equal(normalizeEndpoint("/"), "/");
  assert.equal(normalizeEndpoint("a/b"), "/a/b");
});

test("same class, host, shape and param collide across different ids and query values", () => {
  const a = fingerprint({ ...base, endpoint: "/api/orders/1234?x=1" });
  const b = fingerprint({ ...base, endpoint: "/api/orders/99" });
  assert.equal(a, b);
});

test("host and method are case-insensitive", () => {
  assert.equal(fingerprint(base), fingerprint({ ...base, host: "app.example.com", method: "GET" }));
});

test("each dimension changes the fingerprint", () => {
  const ref = fingerprint(base);
  const variants = [
    { ...base, vuln_class: "sqli" },
    { ...base, host: "other.example.com" },
    { ...base, method: "POST" },
    { ...base, param: "id" },
    { ...base, endpoint: "/api/users/1234" },
  ];
  const seen = new Set([ref]);
  for (const v of variants) {
    const fp = fingerprint(v);
    assert.ok(!seen.has(fp), `variant should differ: ${JSON.stringify(v)}`);
    seen.add(fp);
  }
});

test("the payload is not an input: extra fields never change the fingerprint", () => {
  const withPayload = { ...base, payload: "' OR 1=1 --", url: "https://app.example.com/api/orders/1234?q=evil" };
  assert.equal(fingerprint(withPayload as typeof base), fingerprint(base));
});

test("a value that is not a plain hostname is refused", () => {
  assert.throws(() => fingerprint({ ...base, host: "not a host!" }), /not a plain hostname/);
});
