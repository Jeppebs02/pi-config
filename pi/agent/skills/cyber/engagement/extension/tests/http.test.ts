import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scopedHttp, HttpRefusal } from "../src/http.ts";
import { Audit } from "../src/audit.ts";
import { SharedLimiter } from "../src/limiter.ts";
import { parseScopeTxt, Scope } from "../src/scope.ts";

const TOKEN = "s3cr3t-TOKEN-value";
const scope = new Scope(parseScopeTxt("allow host app.example.com\n"));
const identity = { user_agent: "BugBounty/1.0", fallback_header: { name: "X-BugBounty", value: "r" }, token_env: "TEST_TOKEN" };

async function setup(auditDir?: string) {
  const dir = await fs.mkdtemp(join(tmpdir(), "http-"));
  const file = join(auditDir ?? dir, "audit.jsonl");
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response("hello", { status: 200, headers: { "x-test": "1" } });
  }) as unknown as typeof fetch;
  return {
    dir,
    file,
    calls,
    deps: {
      scope,
      identity,
      env: { TEST_TOKEN: TOKEN },
      limiter: new SharedLimiter({ dir, rps: 100 }),
      audit: new Audit(file, [TOKEN], "abc123"),
      fetchImpl: fakeFetch,
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    },
  };
}

test("in-scope request: identity injected, redirects manual, audited intent and result", async () => {
  const s = await setup();
  const res = await scopedHttp({ url: "https://app.example.com/a", headers: { "User-Agent": "evil" } }, s.deps);
  assert.equal(res.status, 200);
  assert.equal(s.calls.length, 1);
  const sent = s.calls[0].init;
  assert.equal(sent.redirect, "manual");
  const h = sent.headers as Record<string, string>;
  assert.equal(h["User-Agent"], `BugBounty/1.0 token/${TOKEN}`, "the real token goes on the wire, in the UA");
  assert.equal(h["X-BugBounty"], undefined, "no fallback header");
  const log = await fs.readFile(s.file, "utf8");
  const events = log.trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(events.map((e) => e.event), ["intent", "result"]);
  assert.ok(!log.includes(TOKEN), "token never reaches the audit log");
  assert.ok(log.includes("<redacted>"));
});

test("out-of-scope request: refused, nothing sent, refusal audited", async () => {
  const s = await setup();
  await assert.rejects(scopedHttp({ url: "https://evil.example.org/" }, s.deps), HttpRefusal);
  assert.equal(s.calls.length, 0);
  const log = await fs.readFile(s.file, "utf8");
  assert.match(log, /"event":"refuse"/);
});

test("Host header disagreeing with the URL is refused", async () => {
  const s = await setup();
  await assert.rejects(scopedHttp({ url: "https://app.example.com/", headers: { Host: "other.example.com" } }, s.deps), HttpRefusal);
  assert.equal(s.calls.length, 0);
});

test("missing token env var: refused before anything is sent", async () => {
  const s = await setup();
  const deps = { ...s.deps, env: {} };
  await assert.rejects(scopedHttp({ url: "https://app.example.com/" }, deps), HttpRefusal);
  assert.equal(s.calls.length, 0);
});

test("audit write failure fails closed: nothing is sent", async () => {
  const s = await setup();
  const broken = new Audit(join(s.dir, "no-such-dir", "audit.jsonl"), [TOKEN], "abc123");
  await assert.rejects(scopedHttp({ url: "https://app.example.com/" }, { ...s.deps, audit: broken }));
  assert.equal(s.calls.length, 0);
});

test("non-allowed HTTP methods are refused", async () => {
  const s = await setup();
  await assert.rejects(scopedHttp({ url: "https://app.example.com/", method: "CONNECT" }, s.deps), HttpRefusal);
});
