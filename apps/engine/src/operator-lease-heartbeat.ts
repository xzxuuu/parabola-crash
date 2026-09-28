/** Keep the operator lease alive while a candidate runtime performs slow
 * startup RPC checks as well as after it begins serving. Losing the lease is
 * terminal for this process; a later successful database read cannot revive it. */
export class OperatorLeaseHeartbeat {
  private timer: NodeJS.Timeout | null = null;
  private lost = false;
  private stopped = false;
  private readonly lease: {
    renewLease(name: string, holder: string, ttlMs: number): boolean;
    ownsLease(name: string, holder: string): boolean;
  };
  private readonly holder: string;
  private readonly onLost: (error: unknown) => void;

  constructor(lease: {
    renewLease(name: string, holder: string, ttlMs: number): boolean;
    ownsLease(name: string, holder: string): boolean;
  }, holder: string, onLost: (error: unknown) => void) {
    this.lease = lease;
    this.holder = holder;
    this.onLost = onLost;
  }

  start(): void {
    if (this.timer || this.stopped || this.lost) {
      throw new Error("operator lease heartbeat cannot be restarted");
    }
    this.timer = setInterval(() => this.renewNow(), 3_000);
    this.timer.unref();
  }

  held(): boolean {
    if (!this.timer || this.stopped || this.lost) return false;
    try { return this.lease.ownsLease("operator", this.holder); }
    catch { return false; }
  }

  renewNow(): void {
    if (!this.timer || this.stopped || this.lost) return;
    try {
      if (this.lease.renewLease("operator", this.holder, 10_000)) return;
      throw new Error("operator lease expired or was taken");
    } catch (error) {
      this.lost = true;
      this.stopTimer();
      this.onLost(error);
    }
  }

  stop(): void {
    this.stopped = true;
    this.stopTimer();
  }

  private stopTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
