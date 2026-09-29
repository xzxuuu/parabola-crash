import { readReferralService } from "./referral-service-read.ts";

/** The caller memoizes this object for its wallet and service context. Extra
 * adapter, connection, or network fields may make that context more specific. */
export type ReferralHandleReadScope = Readonly<{
  owner: string | null;
  serviceUrl: string | null;
}>;
export type ReferralHandleSnapshot = Readonly<{
  scope: ReferralHandleReadScope;
  handle: string | null;
  revision: number;
}>;

/** Hide an old wallet's handle during render, before effect cleanup runs. */
export function handleForReadScope(snapshot: ReferralHandleSnapshot | null,
  scope: ReferralHandleReadScope): string | null {
  return scope.owner && scope.serviceUrl && snapshot?.scope === scope
    ? snapshot.handle : null;
}

/** One read-only lookup at a time. A refresh, claim, or page cleanup can
 * invalidate older results even if the underlying transport ignores abort. */
export class ReferralHandleReads {
  private revision = 0;
  private scope: ReferralHandleReadScope | null = null;
  private active: AbortController | null = null;

  invalidate(): void {
    this.revision += 1;
    this.scope = null;
    const previous = this.active;
    this.active = null;
    previous?.abort();
  }

  isCurrent(snapshot: ReferralHandleSnapshot): boolean {
    return snapshot.revision === this.revision && snapshot.scope === this.scope;
  }

  async refresh(scope: ReferralHandleReadScope,
    read: (signal: AbortSignal) => Promise<unknown>, timeoutMs = 12_000):
    Promise<ReferralHandleSnapshot | null> {
    this.invalidate();
    if (!scope.owner || !scope.serviceUrl) return null;
    this.scope = scope;
    const revision = this.revision;
    const controller = new AbortController();
    this.active = controller;
    const current = () => !controller.signal.aborted &&
      revision === this.revision && scope === this.scope;
    try {
      const value = await readReferralService(read, controller.signal, timeoutMs);
      if (!current()) return null;
      if (!value || typeof value !== "object") {
        throw new Error("Handle lookup did not match this wallet.");
      }
      const result = value as { wallet?: unknown; handle?: unknown };
      if (result.wallet !== scope.owner || result.handle !== null &&
          (typeof result.handle !== "string" || result.handle.length < 3 ||
          result.handle.length > 24 ||
          !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(result.handle))) {
        throw new Error("Handle lookup did not match this wallet.");
      }
      return Object.freeze({ scope, handle: result.handle as string | null, revision });
    } catch (error) {
      if (!current()) return null;
      throw error;
    } finally {
      if (this.active === controller) this.active = null;
    }
  }
}
