// Exclusive scanner slot. A scanner (ffuf, sqlmap, nmap, feroxbuster) generates its own requests,
// so the bucket cannot see them. While one runs, it holds this slot, and every other egress waits.
// That keeps the global cap true with a native rate flag. The slot is a heartbeat lease, not a PID:
// the holder touches its file every second, and a file older than the lease is presumed dead.

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

export class SlotError extends Error {}

export class ScannerSlot {
  readonly path: string;
  private readonly leaseMs: number;
  private timer: NodeJS.Timeout | null = null;
  private token: string | null = null;

  constructor(dir: string, leaseMs = 5000) {
    this.path = join(dir, "scanner.slot");
    this.leaseMs = leaseMs;
  }

  /** True if a live (heartbeating) scanner holds the slot. */
  static async busy(path: string, leaseMs: number, now = Date.now()): Promise<boolean> {
    try {
      const st = await fs.stat(path);
      return now - st.mtimeMs < leaseMs;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw new SlotError(`cannot read scanner slot: ${(e as Error).message}`);
    }
  }

  /** Take the slot, waiting for any live holder. Starts a heartbeat. */
  async acquire(maxWaitMs: number): Promise<void> {
    const deadline = Date.now() + maxWaitMs;
    const token = randomBytes(12).toString("hex");
    for (;;) {
      try {
        const fh = await fs.open(this.path, "wx");
        try {
          await fh.writeFile(JSON.stringify({ token, pid: process.pid, since: Date.now() }));
        } finally {
          await fh.close();
        }
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw new SlotError(`cannot take scanner slot: ${(e as Error).message}`);
      }
      const st = await fs.stat(this.path).catch(() => null);
      if (st && Date.now() - st.mtimeMs >= this.leaseMs) {
        // Stale: move it aside first, so only one breaker can remove it, then check what we moved.
        const grave = `${this.path}.stale-${randomBytes(6).toString("hex")}`;
        if (await fs.rename(this.path, grave).then(() => true, () => false)) {
          const moved = await fs.stat(grave).catch(() => null);
          await fs.unlink(grave).catch(() => undefined);
          if (moved && Date.now() - moved.mtimeMs < this.leaseMs) throw new SlotError("slot race while breaking a stale slot; refusing to start");
        }
        continue;
      }
      if (Date.now() > deadline) throw new SlotError("another scanner holds the slot; refusing to start");
      await new Promise((r) => setTimeout(r, 200));
    }
    this.token = token;
    this.timer = setInterval(() => {
      const now = new Date();
      fs.utimes(this.path, now, now).catch(() => undefined);
    }, 1000);
    this.timer.unref();
  }

  async release(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.token === null) return;
    const raw = await fs.readFile(this.path, "utf8").catch(() => "");
    if (raw.includes(this.token)) await fs.unlink(this.path).catch(() => undefined);
    this.token = null;
  }
}
