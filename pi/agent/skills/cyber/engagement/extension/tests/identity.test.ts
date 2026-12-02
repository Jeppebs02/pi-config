import { test } from "node:test";
import assert from "node:assert/strict";
import { identityHeaders, injectHeaders, injectIntoRawRequest, IdentityError } from "../src/identity.ts";

const withFallback = {
  user_agent: "BugBounty-Research/1.0 (+https://example.com/security-contact)",
  fallback_header: { name: "X-BugBounty", value: "program-researcher" },
  token_env: "TEST_TOKEN",
};
const noFallback = { user_agent: "BugBounty/1.0", fallback_header: null, token_env: "TEST_TOKEN" };
const noToken = { user_agent: "BugBounty/1.0", fallback_header: null, token_env: null };

test("missing token env var fails closed", () => {
  assert.throws(() => identityHeaders(withFallback, {}), IdentityError);
});

test("token goes into the fallback header value when there is one", () => {
  const h = identityHeaders(withFallback, { TEST_TOKEN: "tok123" });
  assert.deepEqual(h.find((x) => x.name === "X-BugBounty"), { name: "X-BugBounty", value: "program-researcher tok123" });
  assert.equal(h.find((x) => x.name === "User-Agent")?.value, withFallback.user_agent);
});

test("token goes into the user agent when there is no fallback header", () => {
  const h = identityHeaders(noFallback, { TEST_TOKEN: "tok123" });
  assert.equal(h.find((x) => x.name === "User-Agent")?.value, "BugBounty/1.0 token/tok123");
});

test("no token configured: plain identity", () => {
  assert.deepEqual(identityHeaders(noToken, {}), [{ name: "User-Agent", value: "BugBounty/1.0" }]);
});

test("token containing control characters is refused", () => {
  assert.throws(() => identityHeaders(noFallback, { TEST_TOKEN: "a\r\nX-Evil: 1" }), IdentityError);
});

test("injectHeaders overwrites caller values for identity names", () => {
  const out = injectHeaders({ "user-agent": "evil", "X-BugBounty": "spoof", Accept: "*/*" }, noToken, {});
  assert.equal(out["User-Agent"], "BugBounty/1.0");
  assert.equal(out.Accept, "*/*");
  assert.equal(Object.keys(out).some((k) => k.toLowerCase() === "user-agent" && k !== "User-Agent"), false);
});

test("raw request: identity inserted after the request line, old UA removed", () => {
  const raw = Buffer.from("GET /a HTTP/1.1\r\nHost: app.example.com\r\nUser-Agent: curl\r\n\r\n", "latin1");
  const out = injectIntoRawRequest(raw, noToken, {}).toString("latin1");
  assert.equal(out, "GET /a HTTP/1.1\r\nHost: app.example.com\r\nUser-Agent: BugBounty/1.0\r\n\r\n");
});

test("raw request with a body keeps the body intact", () => {
  const raw = Buffer.from("POST /a HTTP/1.1\r\nHost: app.example.com\r\nContent-Length: 4\r\n\r\nbody", "latin1");
  const out = injectIntoRawRequest(raw, noToken, {}).toString("latin1");
  assert.ok(out.endsWith("\r\n\r\nbody"));
  assert.ok(out.includes("User-Agent: BugBounty/1.0\r\n"));
});

test("raw payload with two requests is refused (pipelining could change what the server parses)", () => {
  const raw = Buffer.from("GET /a HTTP/1.1\r\nHost: x.example.com\r\n\r\nGET /b HTTP/1.1\r\nHost: x.example.com\r\n\r\n", "latin1");
  assert.throws(() => injectIntoRawRequest(raw, noToken, {}), IdentityError);
});

test("raw payload without a recognizable request line is refused", () => {
  assert.throws(() => injectIntoRawRequest(Buffer.from("hello\r\n\r\n"), noToken, {}), IdentityError);
});
