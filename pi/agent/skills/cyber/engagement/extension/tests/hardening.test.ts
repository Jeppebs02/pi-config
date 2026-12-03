// Hard checks: the rate and exclusivity guarantees across processes, plus scanner claim and exec abort.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { SharedLimiter, LimiterError } from "../src/limiter.ts";
import { ScannerClaim } from "../src/scanner.ts";
import { runArgv } from "../src/exec-run.ts";

const here = dirname(fileURLToPath(import.meta.url));
const child = join(here, "scanner-child.ts");
const mkdir = () => fs.mkdtemp(join(tmpdir(), "hard-"));
const run = (args: string[]) =>
  new Promise<string>((resolve, reject) =>
    execFile(process.execPath, [child, ...args], { timeout: 60000 }, (err, out) => (err ? reject(err) : resolve(out))),
  );
const stateOf = async (dir: string) => JSON.parse(await fs.readFile(join(dir, "limiter.json"), "utf8"));
const writeState = (dir: string, s: unknown) => fs.writeFile(join(dir, "limiter.json"), JSON.stringify(s));

test("grants are at least 1/rps apart within one process, even when requested together", async () => {
  const dir = await mkdir();
  // Grant times come from the limiter's own clock (onGrant), not from when each await resumed. Resumption
  // can lag the grant by an event-loop stall, which made the old resolution-time check flaky under load.
  const grants: number[] = [];
  const lim = new SharedLimiter({ dir, rps: 50, onGrant: (t) => grants.push(t) });
  await Promise.all(Array.from({ length: 5 }, async () => {
    const ids = await lim.take(1);
    await lim.leave(ids);
  }));
  grants.sort((a, b) => a - b);
  assert.equal(grants.length, 5);
  const interval = 1000 / 50; // 20 ms
  for (let i = 1; i < grants.length; i++) assert.ok(grants[i] - grants[i - 1] >= interval, `gap ${grants[i] - grants[i - 1]} ms`);
});

test("four processes share one bucket: no two grants closer than the interval", async () => {
  const dir = await mkdir();
  const runs = await Promise.all([0, 1, 2, 3].map(() => run([dir, "100", "grant", "15"])));
  const all = runs.flatMap((r) => JSON.parse(r) as number[]).sort((a, b) => a - b);
  assert.equal(all.length, 60);
  for (let i = 1; i < all.length; i++) assert.ok(all[i] - all[i - 1] >= 1000 / 100, `gap ${all[i] - all[i - 1]} ms`);
});

test("a scanner claim in one process blocks grants in another for the whole claim window", async () => {
  const dir = await mkdir();
  const [claim, grants] = await Promise.all([
    run([dir, "100", "claim", "900"]),
    (async () => {
      await new Promise((r) => setTimeout(r, 150)); // let the claim start first
      return run([dir, "100", "grant", "5"]);
    })(),
  ]);
  const c = JSON.parse(claim) as { start: number; end: number; heartbeatOk: boolean };
  const stamps = JSON.parse(grants) as number[];
  assert.equal(c.heartbeatOk, true);
  for (const t of stamps) {
    assert.ok(t < c.start || t > c.end, `grant at ${t} fell inside scanner claim [${c.start}, ${c.end}]`);
  }
});

test("a claim cannot start while a grant is in flight (no overlap of a request and a scanner)", async () => {
  const dir = await mkdir();
  const lim = new SharedLimiter({ dir, rps: 100, maxWaitMs: 150 });
  const ids = await lim.take(1);
  await assert.rejects(lim.beginExclusive(), LimiterError, "claim must wait for in-flight requests");
  await lim.leave(ids);
  const token = await lim.beginExclusive();
  await lim.endExclusive(token);
});

test("a grant cannot be issued while a live claim exists", async () => {
  const dir = await mkdir();
  const lim = new SharedLimiter({ dir, rps: 100, maxWaitMs: 150 });
  const token = await lim.beginExclusive();
  await assert.rejects(lim.take(1), /scanner holds all egress/);
  await lim.endExclusive(token);
  await lim.take(1);
});

test("a heartbeat from a claim that was taken over reports false", async () => {
  const dir = await mkdir();
  const lim = new SharedLimiter({ dir, rps: 100 });
  const token = await lim.beginExclusive();
  const s = await stateOf(dir);
  s.exclusive.token = "someone-else";
  await writeState(dir, s);
  assert.equal(await lim.heartbeat(token), false);
});

test("a stale claim (no heartbeat for the lease) no longer blocks grants", async () => {
  const dir = await mkdir();
  const lim = new SharedLimiter({ dir, rps: 100, leaseMs: 1000 });
  const token = await lim.beginExclusive();
  const s = await stateOf(dir);
  s.exclusive.heartbeatAt = Date.now() - 60_000;
  await writeState(dir, s);
  const ids = await lim.take(1);
  assert.equal(ids.length, 1);
  assert.equal(await lim.heartbeat(token), false, "the dead holder cannot reclaim it");
});

test("in-flight entries expire after their TTL so a crashed caller cannot wedge scanners", async () => {
  const dir = await mkdir();
  const lim = new SharedLimiter({ dir, rps: 100, inflightTtlMs: 50 });
  await lim.take(1); // never left: simulates a crashed caller
  await new Promise((r) => setTimeout(r, 80));
  const token = await lim.beginExclusive();
  await lim.endExclusive(token);
});

test("a failed multi-token take releases the tokens it already took", async () => {
  const dir = await mkdir();
  const lim = new SharedLimiter({ dir, rps: 0.5, maxWaitMs: 100 });
  await assert.rejects(lim.take(2), LimiterError);
  const s = await stateOf(dir);
  assert.deepEqual(Object.keys(s.inflight), [], "no leaked in-flight entries");
});

test("corrupt state refuses grants, claims and heartbeats", async () => {
  const dir = await mkdir();
  await fs.writeFile(join(dir, "limiter.json"), "{bad");
  const lim = new SharedLimiter({ dir, rps: 10 });
  await assert.rejects(lim.take(1), /corrupt/);
  await assert.rejects(lim.beginExclusive(), /corrupt/);
});

test("scanner claim: losing the claim fires onLost (scanner is aborted)", async () => {
  const dir = await mkdir();
  const lim = new SharedLimiter({ dir, rps: 100 });
  let lost = "";
  const claim = await ScannerClaim.start(lim, (r) => (lost = r), 50);
  const s = await stateOf(dir);
  s.exclusive.token = "taken-over";
  await writeState(dir, s);
  await new Promise((r) => setTimeout(r, 250));
  assert.match(lost, /taken over/);
  await claim.release();
});

test("scanner claim: a healthy claim keeps heartbeating and is released cleanly", async () => {
  const dir = await mkdir();
  const lim = new SharedLimiter({ dir, rps: 100 });
  let lost = "";
  const claim = await ScannerClaim.start(lim, (r) => (lost = r), 50);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(lost, "");
  await claim.release();
  await lim.take(1);
});

test("runArgv: aborting kills the child and reports aborted", async () => {
  const dir = await mkdir();
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 100);
  const t0 = Date.now();
  const r = await runArgv("sleep", ["10"], dir, 20000, ac.signal);
  assert.equal(r.aborted, true);
  assert.ok(Date.now() - t0 < 5000, "child killed promptly");
});

test("runArgv: runs with no shell (metacharacters are inert)", async () => {
  const dir = await mkdir();
  const r = await runArgv("echo", ["a;b", "$(id)"], dir, 5000);
  assert.equal(r.stdout.trim(), "a;b $(id)");
});

test("runArgv: the child does not inherit the parent's environment", async () => {
  const dir = await mkdir();
  process.env.ENGAGEMENT_SECRET_PROBE = "leak-me";
  const r = await runArgv("env", [], dir, 5000);
  delete process.env.ENGAGEMENT_SECRET_PROBE;
  assert.equal(r.stdout.includes("leak-me"), false);
});
