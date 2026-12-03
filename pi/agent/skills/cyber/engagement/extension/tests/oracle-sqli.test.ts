import { test } from "node:test";
import assert from "node:assert/strict";
import { sqliCanary } from "../src/oracles/sqli-canary.ts";
import type { OutReq, OutRes, Send } from "../src/oracles/types.ts";

// Simulated SQL: the value is spliced into a query. Recognizes the boolean and UNION shapes the oracle sends.
function sqlRows(v: string): string {
  let m = /' AND '(\w+)'='(\w+)$/.exec(v);
  if (m) return m[1] === m[2] ? "rows:alice" : "rows:none";
  m = / AND 1=(\d)$/.exec(v);
  if (m) return m[1] === "1" ? "rows:alice" : "rows:none";
  m = /UNION SELECT '(\w+)'/.exec(v);
  if (m) return `rows:alice ${m[1]}`;
  return "rows:alice";
}

function respond(req: OutReq, body: string): OutRes {
  return { status: 200, headers: {}, body, url: req.url };
}

const spec = (send: Send, canary = "abc123def456") => ({
  request: { method: "GET", url: "https://app.example.com/api/search?q=bar", headers: {} },
  location: "query" as const,
  param: "q",
  baseline: "bar",
  canary,
  send,
});

test("vulnerable parameter: boolean signal confirms, with the TRUE request as the PoC", async () => {
  const send: Send = async (req) => respond(req, sqlRows(new URL(req.url).searchParams.get("q") ?? ""));
  const out = await sqliCanary(send, spec(send));
  assert.equal(out.kind, "sqli");
  assert.equal(out.result, "confirmed");
  assert.match(out.reason, /boolean signal in string context/);
  assert.ok(out.attack);
  assert.ok(out.control);
  assert.equal(out.target?.host, "app.example.com");
  assert.equal(out.target?.endpoint, "/api/search");
  assert.equal(out.target?.param, "q");
});

test("secure parameter: no signal, unverified", async () => {
  const send: Send = async (req) => respond(req, "rows:alice");
  const out = await sqliCanary(send, spec(send));
  assert.equal(out.result, "unverified");
  assert.equal(out.attack, null);
});

test("unstable baseline: unverified, because a noisy response cannot prove a difference", async () => {
  let n = 0;
  const send: Send = async (req) => respond(req, `rows:${n++}`);
  const out = await sqliCanary(send, spec(send));
  assert.equal(out.result, "unverified");
  assert.match(out.reason, /not stable/);
});

test("in-band UNION signal confirms when plain input does not echo the canary", async () => {
  // Boolean never fires here (always the same rows), but the UNION payload leaks the canary.
  const send: Send = async (req) => {
    const q = new URL(req.url).searchParams.get("q") ?? "";
    const m = /UNION SELECT '(\w+)'/.exec(q);
    return respond(req, m ? `rows:alice ${m[1]}` : "rows:alice");
  };
  const out = await sqliCanary(send, spec(send));
  assert.equal(out.result, "confirmed");
  assert.match(out.reason, /in-band signal/);
});

test("reflecting endpoint: never confirmed, because the echo explains a canary in the body", async () => {
  const send: Send = async (req) => {
    const q = new URL(req.url).searchParams.get("q") ?? "";
    return respond(req, `<p>you searched ${q}</p>rows:alice`);
  };
  const out = await sqliCanary(send, spec(send));
  assert.notEqual(out.result, "confirmed");
});

test("request count is bounded (no time-based or unbounded probing)", async () => {
  let count = 0;
  const send: Send = async (req) => {
    count += 1;
    return respond(req, "rows:alice");
  };
  const out = await sqliCanary(send, spec(send));
  assert.equal(out.sends, count);
  assert.ok(count <= 15, `sent ${count} requests`);
});

test("canary must be lowercase alphanumeric", async () => {
  const send: Send = async (req) => respond(req, "x");
  await assert.rejects(sqliCanary(send, spec(send, "ABC; DROP")), /canary/);
});
