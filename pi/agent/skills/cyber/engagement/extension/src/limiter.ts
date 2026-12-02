// Shared global token bucket across all Pi processes working on one engagement.
// - Atomic: state changes happen under an exclusive lock file (open with 'wx').
// - Stale locks: a lock older than LEASE_MS (by mtime) is presumed abandoned.
//   Holders keep the lock for milliseconds only, so the lease is never reached in normal use.
// - Fail closed: any read, parse, write or lock error throws. The caller must not send.

import { promises as fs } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { ScannerSlot } from "./slot.ts";

export class LimiterError extends Error {}

export interface LimiterOptions {
  /** Directory holding limiter.json and limiter.lock (the engagement's .engagement/ folder). */
  dir: string;
  /** Requests per second, from rules.rate_limit_rps. */
  rps: number;
  /** Lock lease. A lock with an mtime older than this is stale. */
  leaseMs?: number;
  /** Longest a single take may wait before failing closed. */
  maxWaitMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface BucketState {
  tokens: number;
  updatedAt: number; // ms epoch
}

const sleepDefault = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class SharedLimiter {
  private readonly lockPath: string;
  private readonly statePath: string;
  private readonly slotPath: string;
  private readonly rps: number;
  private readonly capacity: number;
  private readonly leaseMs: number;
  private readonly maxWaitMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(opts: LimiterOptions) {
    if (!(opts.rps > 0) || !Number.isFinite(opts.rps)) throw new LimiterError("rps must be a positive number");
    this.rps = opts.rps;
    // Capacity 1: no bursts. Requests are at least 1/rps apart, so no sliding window can exceed rps.
    this.capacity = 1;
    this.lockPath = join(opts.dir, "limiter.lock");
    this.statePath = join(opts.dir, "limiter.json");
    this.slotPath = join(opts.dir, "scanner.slot");
    this.leaseMs = opts.leaseMs ?? 5000;
    this.maxWaitMs = opts.maxWaitMs ?? 30000;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? sleepDefault;
  }

  /** Consume n tokens, one at a time, waiting when the bucket is empty. Throws LimiterError to fail closed. */
  async take(n = 1): Promise<void> {
    if (!Number.isInteger(n) || n < 1) throw new LimiterError("take count must be a positive integer");
    for (let i = 0; i < n; i++) await this.takeOne();
  }

  private async takeOne(): Promise<void> {
    const waited = { ms: 0 };
    for (;;) {
      // A live scanner owns all egress until it finishes. Wait for it, within the same budget.
      if (await ScannerSlot.busy(this.slotPath, this.leaseMs, this.now())) {
        waited.ms += 200;
        if (waited.ms > this.maxWaitMs) throw new LimiterError("a scanner holds the egress slot; refusing to send");
        await this.sleep(200);
        continue;
      }
      const wait = await this.withLock(() => this.tryConsume());
      if (wait === 0) return;
      waited.ms += wait;
      if (waited.ms > this.maxWaitMs) throw new LimiterError(`rate budget exhausted: waited over ${this.maxWaitMs} ms`);
      await this.sleep(wait);
    }
  }

  /** Returns 0 when a token was consumed, otherwise the ms to wait before retrying. */
  private async tryConsume(): Promise<number> {
    const state = await this.readState();
    const t = this.now();
    const elapsed = Math.max(0, t - state.updatedAt) / 1000;
    const tokens = Math.min(this.capacity, state.tokens + elapsed * this.rps);
    if (tokens >= 1) {
      await this.writeState({ tokens: tokens - 1, updatedAt: t });
      return 0;
    }
    await this.writeState({ tokens, updatedAt: t });
    return Math.ceil(((1 - tokens) / this.rps) * 1000);
  }

  private async readState(): Promise<BucketState> {
    let raw: string;
    try {
      raw = await fs.readFile(this.statePath, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { tokens: this.capacity, updatedAt: this.now() };
      throw new LimiterError(`cannot read limiter state: ${(e as Error).message}`);
    }
    let s: unknown;
    try {
      s = JSON.parse(raw);
    } catch {
      throw new LimiterError("limiter state is corrupt; refusing to send (remove .engagement/limiter.json to reset)");
    }
    const ok =
      typeof s === "object" && s !== null &&
      typeof (s as BucketState).tokens === "number" && Number.isFinite((s as BucketState).tokens) &&
      typeof (s as BucketState).updatedAt === "number" && Number.isFinite((s as BucketState).updatedAt);
    if (!ok) throw new LimiterError("limiter state has the wrong shape; refusing to send");
    return s as BucketState;
  }

  private async writeState(s: BucketState): Promise<void> {
    const tmp = this.statePath + ".tmp";
    await fs.writeFile(tmp, JSON.stringify(s), "utf8");
    await fs.rename(tmp, this.statePath);
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const token = randomBytes(12).toString("hex");
    await this.acquire(token);
    try {
      return await fn();
    } finally {
      await this.release(token);
    }
  }

  private async acquire(token: string): Promise<void> {
    const deadline = this.now() + this.maxWaitMs;
    for (;;) {
      try {
        const fh = await fs.open(this.lockPath, "wx");
        try {
          await fh.writeFile(JSON.stringify({ token, acquiredAt: this.now(), pid: process.pid }));
        } finally {
          await fh.close();
        }
        return;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== "EEXIST") throw new LimiterError(`cannot take limiter lock: ${(e as Error).message}`);
      }
      if (await this.breakIfStale()) continue;
      if (this.now() > deadline) throw new LimiterError("limiter lock busy too long; refusing to send");
      await this.sleep(10);
    }
  }

  /** Remove a lock whose mtime is past the lease. Renames first so only one breaker can win. */
  private async breakIfStale(): Promise<boolean> {
    let st;
    try {
      st = await fs.stat(this.lockPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return true; // released meanwhile: retry
      throw new LimiterError(`cannot stat limiter lock: ${(e as Error).message}`);
    }
    if (this.now() - st.mtimeMs < this.leaseMs) return false;
    const grave = `${this.lockPath}.stale-${randomBytes(6).toString("hex")}`;
    try {
      await fs.rename(this.lockPath, grave);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw new LimiterError(`cannot break stale lock: ${(e as Error).message}`);
    }
    // We moved whatever was there. If it turns out to be a fresh lock, we raced a legitimate holder: fail closed.
    const moved = await fs.stat(grave).catch(() => null);
    await fs.unlink(grave).catch(() => undefined);
    if (moved && this.now() - moved.mtimeMs < this.leaseMs) {
      throw new LimiterError("lock race while breaking a stale lock; refusing to send");
    }
    return true;
  }

  private async release(token: string): Promise<void> {
    let raw: string;
    try {
      raw = await fs.readFile(this.lockPath, "utf8");
    } catch (e) {
      throw new LimiterError(`lost limiter lock before release: ${(e as Error).message}`);
    }
    let owner: unknown;
    try {
      owner = JSON.parse(raw);
    } catch {
      owner = null;
    }
    if (!owner || (owner as { token?: string }).token !== token) {
      throw new LimiterError("limiter lock was taken over during a critical section; refusing to send");
    }
    await fs.unlink(this.lockPath);
  }
}
