import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scopedHttp, HttpRefusal } from "../src/http.ts";
import { Audit } from "../src/audit.ts";
import { SharedLimiter } from "../src/limiter.ts";
import { decideOobPoll, parseScopeTxt, Scope } from "../src/scope.ts";

const TOKEN = "poll-TOKEN-value";
const OOB = "collab.example.test";
const POLL = "/poll";

test("poll exemption: GET to the oob host on the poll path is allowed", () => {
  assert.equal(decideOobPoll(OOB, "GET", "/poll/abc", OOB, POLL).allowed, true);
});

test("poll exemption refuses: other hosts, other methods, other paths, traversal, and no configured host", () => {
  assert.equal(decideOobPoll("app.example.com", "GET", "/poll", OOB, POLL).allowed, false);
  assert.equal(decideOobPoll(OOB, "POST", "/poll", OOB, POLL).allowed, false);
  assert.equal(decideOobPoll(OOB, "GET", "/admin", OOB, POLL).allowed, false);
  assert.equal(decideOobPoll(OOB, "GET", "/poll/../admin", OOB, POLL).allowed, false);
  assert.equal(decideOobPoll(OOB, "GET", "/poll", null, POLL).allowed, false);
  assert.equal(decideOobPoll(OOB, "GET", "/poll", OOB, "").allowed, false);
});

const scope = new Scope(parseScopeTxt("allow host app.example.com\n"));
const identity = { user_agent: "BugBounty/1.0", fallback_header: null, token_env: "TEST_TOKEN" };

async function deps(calls: string[]) {
  const dir = await fs.mkdtemp(join(tmpdir(), "scope-oob-"));
  return {
    scope,
    identity,
    env: { TEST_TOKEN: TOKEN },
    limiter: new SharedLimiter({ dir, rps: 100 }),
    audit: new Audit(join(dir, "audit.jsonl"), [TOKEN], "abc123"),
    fetchImpl: (async (url: string) => {
      calls.push(url);
      return new Response("[]", { status: 200 });
    }) as unknown as typeof fetch,
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    oob: { host: OOB, pollPrefix: POLL },
  };
}

test("scopedHttp with purpose oob_poll reaches the oob host's poll path", async () => {
  const calls: string[] = [];
  const res = await scopedHttp({ url: `https://${OOB}/poll/abc`, purpose: "oob_poll" }, await deps(calls));
  assert.equal(res.status, 200);
  assert.deepEqual(calls, [`https://${OOB}/poll/abc`]);
});

test("the same host as a normal target is refused: the exemption is not a target scope entry", async () => {
  const calls: string[] = [];
  await assert.rejects(scopedHttp({ url: `https://${OOB}/poll/abc` }, await deps(calls)), HttpRefusal);
  assert.equal(calls.length, 0);
});

test("oob_poll purpose cannot reach a target host", async () => {
  const calls: string[] = [];
  await assert.rejects(scopedHttp({ url: "https://app.example.com/poll", purpose: "oob_poll" }, await deps(calls)), HttpRefusal);
  assert.equal(calls.length, 0);
});
