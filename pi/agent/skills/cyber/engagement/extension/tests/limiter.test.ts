import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { SharedLimiter, LimiterError } from "../src/limiter.ts";

const here = dirname(fileURLToPath(import.meta.url));
const child = join(here, "limiter-child.ts");
const mkdir = () => fs.mkdtemp(join(tmpdir(), "lim-"));

test("single process: consecutive takes are at least 1/rps apart", async () => {
  const dir = await mkdir();
  const lim = new SharedLimiter({ dir, rps: 50 });
  const t0 = Date.now();
  await lim.take(5);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 70, `5 takes at 50 rps need >= 80 ms, got ${elapsed}`);
});

test("four concurrent processes share one bucket: no two grants closer than the interval", async () => {
  const dir = await mkdir();
  const rps = 100;
  const runs = await Promise.all(
    [0, 1, 2, 3].map(
      () =>
        new Promise<number[]>((resolve, reject) =>
          execFile(process.execPath, [child, dir, String(rps), "15"], { timeout: 60000 }, (err, out) => {
            if (err) reject(err);
            else resolve(JSON.parse(out) as number[]);
          }),
        ),
    ),
  );
  const all = runs.flat().sort((a, b) => a - b);
  assert.equal(all.length, 60);
  for (let i = 1; i < all.length; i++) {
    assert.ok(all[i] - all[i - 1] >= 1000 / rps, `grants ${i - 1}->${i} only ${all[i] - all[i - 1]} ms apart`);
  }
});

test("a stale lock (old mtime) is broken and the take succeeds", async () => {
  const dir = await mkdir();
  const lock = join(dir, "limiter.lock");
  await fs.writeFile(lock, JSON.stringify({ token: "dead", acquiredAt: 0, pid: 1 }));
  const old = new Date(Date.now() - 60_000);
  await fs.utimes(lock, old, old);
  const lim = new SharedLimiter({ dir, rps: 10, leaseMs: 5000 });
  await lim.take(1);
  await assert.rejects(fs.stat(lock), /ENOENT/, "lock released after the take");
});

test("a fresh lock held by someone else blocks the take and fails closed", async () => {
  const dir = await mkdir();
  await fs.writeFile(join(dir, "limiter.lock"), JSON.stringify({ token: "live", acquiredAt: Date.now(), pid: 1 }));
  const lim = new SharedLimiter({ dir, rps: 10, leaseMs: 60000, maxWaitMs: 150 });
  await assert.rejects(lim.take(1), LimiterError);
});

test("corrupt limiter state fails closed instead of resetting the bucket", async () => {
  const dir = await mkdir();
  await fs.writeFile(join(dir, "limiter.json"), "{not json");
  const lim = new SharedLimiter({ dir, rps: 10 });
  await assert.rejects(lim.take(1), /corrupt/);
});

test("wrong-shaped limiter state fails closed", async () => {
  const dir = await mkdir();
  await fs.writeFile(join(dir, "limiter.json"), JSON.stringify({ tokens: "lots", updatedAt: 0 }));
  await assert.rejects(new SharedLimiter({ dir, rps: 10 }).take(1), /wrong shape/);
});

test("a take that would wait longer than maxWaitMs fails closed", async () => {
  const dir = await mkdir();
  const lim = new SharedLimiter({ dir, rps: 0.5, maxWaitMs: 100 });
  await lim.take(1);
  await assert.rejects(lim.take(1), /budget exhausted/);
});

test("a non-positive rate is refused at construction", () => {
  assert.throws(() => new SharedLimiter({ dir: "/nonexistent", rps: 0 }), LimiterError);
});
