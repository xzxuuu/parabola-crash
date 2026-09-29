type ReadAdapter = {
  readonly connected: boolean;
  readonly publicKey: { toBase58(): string } | null;
};
type ReadConnection = { readonly rpcEndpoint: string };

/** A memoized scope associates displayed reads and program initialization with
 * the selected wallet and RPC, including changes before effect cleanup runs. */
export type CrashProgramReadScope = Readonly<{
  owner: string | null;
  adapter: ReadAdapter | undefined;
  connection: ReadConnection;
  rpcEndpoint: string;
  programId: string | null;
  anchorWallet: { readonly publicKey: { toBase58(): string } } | undefined;
}>;

export type CrashProgramReadSnapshot<T> = Readonly<{
  scope: CrashProgramReadScope;
  value: T;
}>;

export function isCrashProgramReadScopeCurrent(expected: CrashProgramReadScope | null,
  current: CrashProgramReadScope): boolean {
  try {
    return expected === current && expected.owner !== null &&
      expected.adapter?.connected === true &&
      expected.adapter.publicKey?.toBase58() === expected.owner &&
      (!expected.anchorWallet || expected.anchorWallet.publicKey.toBase58() === expected.owner) &&
      expected.connection.rpcEndpoint === expected.rpcEndpoint;
  } catch { return false; }
}

/** Render filtering is synchronous: an old scope remains hidden even before
 * its request is cancelled or a replacement read begins. */
export function crashProgramValueForScope<T>(snapshot: CrashProgramReadSnapshot<T> | null,
  current: CrashProgramReadScope): T | null {
  return snapshot && isCrashProgramReadScopeCurrent(snapshot.scope, current)
    ? snapshot.value : null;
}

/** Functional state updates recheck the live scope when React applies them;
 * a late result cannot overwrite a replacement scope's values. */
export function updateCrashProgramReadSnapshot<T extends object>(
  previous: CrashProgramReadSnapshot<T> | null, expected: CrashProgramReadScope,
  current: CrashProgramReadScope, empty: T, update: Partial<T>): CrashProgramReadSnapshot<T> | null {
  if (!isCrashProgramReadScopeCurrent(expected, current)) return previous;
  return { scope: expected, value: { ...(previous?.scope === expected ? previous.value : empty), ...update } };
}

/** A refresh supersedes prior reads only after its scope is accepted. Old
 * receipt callbacks can keep reconciling without cancelling current reads. */
export class CrashProgramReadRequests {
  private revision = 0;

  invalidate(): void { this.revision += 1; }

  begin(scope: CrashProgramReadScope, currentScope: () => CrashProgramReadScope):
    Readonly<{ isCurrent: () => boolean }> | null {
    if (!isCrashProgramReadScopeCurrent(scope, currentScope())) return null;
    const revision = ++this.revision;
    return { isCurrent: () => revision === this.revision &&
      isCrashProgramReadScopeCurrent(scope, currentScope()) };
  }
}
