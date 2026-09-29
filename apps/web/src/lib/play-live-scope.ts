type LiveAdapter = {
  readonly connected: boolean;
  readonly publicKey: { toBase58(): string } | null;
};
type LiveConnection = { readonly rpcEndpoint: string };
export type PlayLiveScope = Readonly<{
  owner: string | null;
  adapter: LiveAdapter | undefined;
  connection: LiveConnection;
}>;

/** The selected adapter/connection may change before effect cleanup, while
 * the prior adapter still reports connected. Both identity and live fields
 * must agree with the scope that authorized the pending action. */
export function matchesPlayLiveScope(expected: PlayLiveScope & {
  rpcEndpoint: string;
}, current: PlayLiveScope): boolean {
  try {
    return expected.owner !== null && current.owner === expected.owner &&
      current.adapter === expected.adapter &&
      current.connection === expected.connection &&
      expected.adapter?.connected === true &&
      expected.adapter.publicKey?.toBase58() === expected.owner &&
      current.connection.rpcEndpoint === expected.rpcEndpoint;
  } catch { return false; }
}
