// Shared egress limiter across all Pi processes working on one engagement.
//
// ONE state file (limiter.json) guarded by ONE lock (limiter.lock). Under that lock:
//   - tokens:     a bucket with capacity 1 (no bursts; grants are >= 1/rps apart)
//   - inflight:   request ids that were granted and have not yet finished (with an expiry)
//   - exclusive:  a scanner's claim on ALL egress, kept alive by a heartbeat
//
// A grant is refused while a live scanner claim exists. A scanner claim is refused while any
// inflight request is live. Because both checks happen under the same lock, a request and a
// scanner cannot overlap. That makes the global rate cap hold across every path: a scanner
// subprocess fires its own requests, so while one runs it is the only egress.
//
// Fail closed: any read, parse, write or lock error throws. The caller must not send.

import { promises as fs } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

export class LimiterError extends Error {}

export interface LimiterOptions {
  /** The engagement's .engagement/ folder. */
  dir: string;
  /** rules.rate_limit_rps. */
  rps: number;
  /** Lock and heartbeat lease. A lock or heartbeat older than this is presumed abandoned. */
  leaseMs?: number;
  /** Longest a single wait may last before failing closed. */
  maxWaitMs?: number;
  /** An inflight entry older than this is presumed leaked (its caller died without leaving). */
  inflightTtlMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Observability only: called with the limiter's own clock reading for each grant, after it is persisted. */
  onGrant?: (grantedAt: number) => void;
}

interface Exclusive {
  token: string;
  heartbeatAt: number;
}

interface State {
  tokens: number;
  updatedAt: number;
  inflight: Record<string, number>; // id -> expiresAt
  exclusive: Exclusive | null;
}

const sleepDefault = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type Step = { ok: true; id: string } | { ok: false; waitMs: number; reason: "tokens" | "exclusive" };

export class SharedLimiter {
  private readonly lockPath: string;
  private readonly statePath: string;
  private readonly rps: number;
  private readonly leaseMs: number;
  private readonly maxWaitMs: number;
  private readonly inflightTtlMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly onGrant: ((grantedAt: number) => void) | undefined;

  constructor(opts: LimiterOptions) {
    if (!(opts.rps > 0) || !Number.isFinite(opts.rps)) throw new LimiterError("rps must be a positive number");
    this.rps = opts.rps;
    this.lockPath = join(opts.dir, "limiter.lock");
    this.statePath = join(opts.dir, "limiter.json");
    this.leaseMs = opts.leaseMs ?? 5000;
    this.maxWaitMs = opts.maxWaitMs ?? 30000;
    this.inflightTtlMs = opts.inflightTtlMs ?? 15 * 60_000;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? sleepDefault;
    this.onGrant = opts.onGrant;
  }

  /**
   * Grant n requests. Returns one id per request; the caller MUST call leave(ids) when the request
   * has finished (in finally). Waits for tokens and for any scanner claim, up to maxWaitMs.
   */
  async take(n = 1): Promise<string[]> {
    if (!Number.isInteger(n) || n < 1) throw new LimiterError("take count must be a positive integer");
    const ids: string[] = [];
    try {
      for (let i = 0; i < n; i++) ids.push(await this.grantOne());
      return ids;
    } catch (e) {
      await this.leave(ids).catch(() => undefined);
      throw e;
    }
  }

  /** Mark granted requests finished. Safe to call with ids that already expired. */
  async leave(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.withLock(async () => {
      const s = await this.readState();
      for (const id of ids) delete s.inflight[id];
      await this.writeState(s);
    });
  }

  /**
   * Claim ALL egress for a scanner. Waits for in-flight requests to finish and for any other claim.
   * Returns a token for heartbeat() and end(). Fails closed on timeout.
   */
  async beginExclusive(): Promise<string> {
    const token = randomBytes(12).toString("hex");
    const deadline = this.now() + this.maxWaitMs;
    for (;;) {
      const done = await this.withLock(async () => {
        const s = await this.readState();
        this.prune(s);
        if (s.exclusive && this.live(s.exclusive.heartbeatAt)) return false;
        if (Object.keys(s.inflight).length > 0) return false;
        s.exclusive = { token, heartbeatAt: this.now() };
        await this.writeState(s);
        return true;
      });
      if (done) return token;
      if (this.now() > deadline) throw new LimiterError("egress is busy (scanner or in-flight requests); refusing to start");
      await this.sleep(100);
    }
  }

  /** Refresh the claim. Returns false if the claim was taken over: the holder must stop its scanner. */
  async heartbeat(token: string): Promise<boolean> {
    return this.withLock(async () => {
      const s = await this.readState();
      if (!s.exclusive || s.exclusive.token !== token) return false;
      // A claim that lapsed is gone: grants may have been issued during the gap. Never revive it.
      if (!this.live(s.exclusive.heartbeatAt)) return false;
      s.exclusive.heartbeatAt = this.now();
      await this.writeState(s);
      return true;
    });
  }

  /** Release the claim. Only the holder can release it. */
  async endExclusive(token: string): Promise<void> {
    await this.withLock(async () => {
      const s = await this.readState();
      if (s.exclusive && s.exclusive.token === token) {
        s.exclusive = null;
        await this.writeState(s);
      }
    });
  }

  // ---- internals ----

  private live(heartbeatAt: number): boolean {
    return this.now() - heartbeatAt < this.leaseMs;
  }

  private prune(s: State): void {
    const t = this.now();
    for (const [id, exp] of Object.entries(s.inflight)) if (exp <= t) delete s.inflight[id];
  }

  private async grantOne(): Promise<string> {
    const waited = { ms: 0 };
    for (;;) {
      const step = await this.withLock(() => this.tryGrant());
      if (step.ok) return step.id;
      waited.ms += step.waitMs;
      if (waited.ms > this.maxWaitMs) {
        throw new LimiterError(
          step.reason === "exclusive"
            ? "a scanner holds all egress; refusing to send"
            : `rate budget exhausted: waited over ${this.maxWaitMs} ms`,
        );
      }
      await this.sleep(step.waitMs);
    }
  }

  private async tryGrant(): Promise<Step> {
    const s = await this.readState();
    const t = this.now();
    this.prune(s);
    if (s.exclusive && this.live(s.exclusive.heartbeatAt)) {
      await this.writeState(s);
      return { ok: false, waitMs: 200, reason: "exclusive" };
    }
    // Capacity 1: a grant is at least 1/rps after the previous one.
    const tokens = Math.min(1, s.tokens + (Math.max(0, t - s.updatedAt) / 1000) * this.rps);
    if (tokens < 1) {
      s.tokens = tokens;
      s.updatedAt = t;
      await this.writeState(s);
      return { ok: false, waitMs: Math.ceil(((1 - tokens) / this.rps) * 1000), reason: "tokens" };
    }
    const id = randomBytes(8).toString("hex");
    s.tokens = tokens - 1;
    s.updatedAt = t;
    s.inflight[id] = t + this.inflightTtlMs;
    await this.writeState(s);
    this.onGrant?.(t);
    return { ok: true, id };
  }

  private async readState(): Promise<State> {
    let raw: string;
    try {
      raw = await fs.readFile(this.statePath, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { tokens: 1, updatedAt: this.now(), inflight: {}, exclusive: null };
      throw new LimiterError(`cannot read limiter state: ${(e as Error).message}`);
    }
    let s: unknown;
    try {
      s = JSON.parse(raw);
    } catch {
      throw new LimiterError("limiter state is corrupt; refusing to send (remove .engagement/limiter.json to reset)");
    }
    if (!this.validState(s)) throw new LimiterError("limiter state has the wrong shape; refusing to send");
    return s;
  }

  private validState(s: unknown): s is State {
    if (typeof s !== "object" || s === null) return false;
    const o = s as Record<string, unknown>;
    if (typeof o.tokens !== "number" || !Number.isFinite(o.tokens)) return false;
    if (typeof o.updatedAt !== "number" || !Number.isFinite(o.updatedAt)) return false;
    if (typeof o.inflight !== "object" || o.inflight === null || Array.isArray(o.inflight)) return false;
    for (const v of Object.values(o.inflight as object)) if (typeof v !== "number") return false;
    if (o.exclusive !== null) {
      const e = o.exclusive as Record<string, unknown>;
      if (typeof e !== "object" || e === null || typeof e.token !== "string" || typeof e.heartbeatAt !== "number") return false;
    }
    return true;
  }

  private async writeState(s: State): Promise<void> {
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

  /** Remove a lock past its lease. Renames first so only one breaker can win; verifies what it moved. */
  private async breakIfStale(): Promise<boolean> {
    let st;
    try {
      st = await fs.stat(this.lockPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return true;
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
