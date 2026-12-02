// Scanner claim: holds ALL egress for one scanner subprocess (see limiter.ts). A heartbeat keeps the
// claim live. If a heartbeat cannot refresh the claim (taken over, or the limiter errors), the scanner
// is aborted. A scanner must never keep running without the claim.

import type { SharedLimiter } from "./limiter.ts";

export class ScannerClaim {
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  readonly token: string;
  private readonly limiter: SharedLimiter;
  private readonly onLost: (reason: string) => void;
  private readonly heartbeatMs: number;

  private constructor(limiter: SharedLimiter, token: string, onLost: (reason: string) => void, heartbeatMs: number) {
    this.limiter = limiter;
    this.token = token;
    this.onLost = onLost;
    this.heartbeatMs = heartbeatMs;
  }

  /** Wait for exclusive egress, then start heartbeating. Throws (fail closed) if it cannot be claimed. */
  static async start(
    limiter: SharedLimiter,
    onLost: (reason: string) => void,
    heartbeatMs = 1000,
  ): Promise<ScannerClaim> {
    const token = await limiter.beginExclusive();
    const claim = new ScannerClaim(limiter, token, onLost, heartbeatMs);
    claim.timer = setInterval(() => void claim.beat(), heartbeatMs);
    claim.timer.unref();
    return claim;
  }

  private async beat(): Promise<void> {
    if (this.stopped) return;
    try {
      const ok = await this.limiter.heartbeat(this.token);
      if (!ok) this.lose("claim was taken over");
    } catch (e) {
      this.lose(`heartbeat failed: ${(e as Error).message}`);
    }
  }

  private lose(reason: string): void {
    if (this.stopped) return;
    this.stop();
    this.onLost(reason);
  }

  /** Stop heartbeating and release the claim. Idempotent. */
  async release(): Promise<void> {
    this.stop();
    await this.limiter.endExclusive(this.token).catch(() => undefined);
  }

  private stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
