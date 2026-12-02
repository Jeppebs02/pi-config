import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScannerSlot, SlotError } from "../src/slot.ts";
import { SharedLimiter, LimiterError } from "../src/limiter.ts";

const mkdir = () => fs.mkdtemp(join(tmpdir(), "slot-"));

test("while a scanner holds the slot, egress takes wait and then fail closed", async () => {
  const dir = await mkdir();
  const slot = new ScannerSlot(dir, 5000);
  await slot.acquire(1000);
  const lim = new SharedLimiter({ dir, rps: 50, maxWaitMs: 400 });
  await assert.rejects(lim.take(1), LimiterError);
  await slot.release();
  await lim.take(1); // free again
});

test("a second scanner cannot take a live slot", async () => {
  const dir = await mkdir();
  const a = new ScannerSlot(dir, 5000);
  await a.acquire(1000);
  const b = new ScannerSlot(dir, 5000);
  await assert.rejects(b.acquire(300), SlotError);
  await a.release();
});

test("a stale slot (holder stopped heartbeating) is broken", async () => {
  const dir = await mkdir();
  const path = join(dir, "scanner.slot");
  await fs.writeFile(path, JSON.stringify({ token: "dead" }));
  const old = new Date(Date.now() - 60_000);
  await fs.utimes(path, old, old);
  const s = new ScannerSlot(dir, 5000);
  await s.acquire(1000);
  await s.release();
  await assert.rejects(fs.stat(path), /ENOENT/);
});

test("release only removes a slot this process owns", async () => {
  const dir = await mkdir();
  const a = new ScannerSlot(dir, 5000);
  await a.acquire(1000);
  await fs.writeFile(join(dir, "scanner.slot"), JSON.stringify({ token: "someone-else" }));
  await a.release();
  assert.ok(await fs.stat(join(dir, "scanner.slot")));
});
