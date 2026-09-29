type Ref<T> = { current: T };
type Disposable = { dispose(): void };
type SessionIdentity = Disposable & {
  owner: { toBase58(): string };
  programId: { toBase58(): string };
  genesisHash: string;
};

export type PlayMemoryScope = Readonly<{
  owner: string | null;
  programId: string;
  network: string;
  rpcEndpoint: string;
}>;

/** One tab's exact signer and signed flow. Routes may detach their UI without
 * discarding either object. Queues and submission callbacks are never stored
 * here; returning to a route cannot place a wager or repeat a cashout click. */
export class InMemoryPlayLifecycle<Session extends SessionIdentity,
  Flow extends Disposable> {
  readonly session: Ref<Session | null> = { current: null };
  readonly flow: Ref<Flow | null> = { current: null };
  readonly flowRound: Ref<bigint | null> = { current: null };
  readonly actionLock = { current: false };
  readonly busy: Ref<string | null> = { current: null };
  readonly refreshEpoch = { current: 0 };
  readonly ticketPreparing = { current: false };
  private active = true;
  private generation = 0;
  private revision = 0;
  private readonly listeners = new Set<() => void>();

  readonly scope: PlayMemoryScope;
  constructor(scope: PlayMemoryScope) { this.scope = Object.freeze({ ...scope }); }

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  readonly snapshot = () => this.revision;
  private changed(): void {
    this.revision += 1;
    for (const listener of this.listeners) listener();
  }
  notify(): void { this.changed(); }
  readonly setBusy = (busy: string | null): void => {
    this.busy.current = busy;
    this.changed();
  };

  /** React development effect replay may resume a scope, with no old resources
   * or valid old leases. A real wallet/network change receives a new scope. */
  resume(): void {
    if (!this.active) { this.active = true; this.generation += 1; }
  }
  lease(): number { return this.generation; }
  isCurrent(lease: number): boolean {
    return this.active && this.scope.owner !== null && lease === this.generation;
  }
  assertCurrent(lease: number): void {
    if (!this.isCurrent(lease)) {
      throw new Error("The wallet or network changed. Return to Crash and check the on-chain position.");
    }
  }
  canApplyObservation(lease: number, epoch: number, session?: Session): boolean {
    return this.isCurrent(lease) && epoch === this.refreshEpoch.current &&
      (session === undefined || this.session.current === session);
  }

  /** A fresh deployment review must agree with the retained key before use. */
  retainForReview(programId: string, genesisHash: string): void {
    const session = this.session.current;
    if (session && (session.programId.toBase58() !== programId ||
        session.genesisHash !== genesisHash)) this.clearResources();
  }

  adoptSession(session: Session, lease: number): void {
    if (!this.isCurrent(lease) || session.owner.toBase58() !== this.scope.owner ||
        session.programId.toBase58() !== this.scope.programId ||
        this.flow.current !== null) {
      session.dispose();
      throw new Error("The play context changed or a previous bet is unresolved. Check the on-chain position before authorizing again.");
    }
    if (this.session.current !== session) this.session.current?.dispose();
    this.session.current = session;
    this.changed();
  }

  adoptFlow(flow: Flow, roundId: bigint, session: Session, lease: number): void {
    if (!this.isCurrent(lease) || this.session.current !== session ||
        this.flow.current !== null) {
      flow.dispose();
      throw new Error("The play context changed or a previous bet is unresolved. No new bet was sent.");
    }
    this.flow.current = flow;
    this.flowRound.current = roundId;
    this.changed();
  }

  releaseFlow(flow: Flow): void {
    if (this.flow.current !== flow) return;
    flow.dispose();
    this.flow.current = null;
    this.flowRound.current = null;
    this.ticketPreparing.current = false;
    this.changed();
  }

  clearResources(): void {
    this.generation += 1;
    this.refreshEpoch.current += 1;
    this.flow.current?.dispose();
    this.flow.current = null;
    this.flowRound.current = null;
    this.session.current?.dispose();
    this.session.current = null;
    this.ticketPreparing.current = false;
    this.changed();
  }

  dispose(): void {
    this.active = false;
    this.clearResources();
    this.actionLock.current = false;
    this.setBusy(null);
  }
}
