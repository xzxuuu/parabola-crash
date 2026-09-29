import { assertTransactionCluster } from "./cluster.ts";
import { LatestVerificationRequest } from "./verifier-ui.ts";

type HandleAdapter = { connected: boolean; publicKey: { toBase58(): string } | null };
export type ReferralHandleScope = Readonly<{
  owner: string | null;
  adapter: HandleAdapter | null;
  connection: object;
  network: string;
  programId: string;
  origin: string;
}>;
type HandleRequest = Readonly<{ revision: number; scope: ReferralHandleScope }>;

/** Keep one handle request scoped to the same live wallet and site context.
 * Invalidating a request does not undo a POST already dispatched to the service. */
export class ReferralHandleRequest {
  private readonly latest = new LatestVerificationRequest();
  private active: HandleRequest | null = null;
  private cleanupOwner: HandleRequest | null = null;
  private readonly currentScope: () => ReferralHandleScope;
  constructor(currentScope: () => ReferralHandleScope) { this.currentScope = currentScope; }

  begin(): HandleRequest {
    if (this.active) throw new Error("A handle claim is already being checked.");
    const request = Object.freeze({ revision: this.latest.begin(),
      scope: Object.freeze({ ...this.currentScope() }) });
    this.active = request;
    try { this.assertCurrent(request); }
    catch (error) { this.active = null; throw error; }
    this.cleanupOwner = request;
    return request;
  }
  isCurrent(request: HandleRequest): boolean {
    let matches = false;
    try {
      const scope = this.currentScope();
      const saved = request.scope;
      matches = this.active === request && this.latest.isCurrent(request.revision) &&
        saved.owner !== null && saved.owner === scope.owner &&
        saved.adapter !== null && saved.adapter === scope.adapter &&
        saved.connection === scope.connection && saved.network === scope.network &&
        saved.programId === scope.programId && saved.origin === scope.origin &&
        saved.adapter.connected && saved.adapter.publicKey?.toBase58() === saved.owner;
    } catch { /* A live adapter read failure cannot authorize a signature. */ }
    if (!matches && this.active === request) this.clearAuthorization();
    return matches;
  }
  assertCurrent(request: HandleRequest): void {
    if (!this.isCurrent(request)) {
      throw new Error("The wallet or network changed. Check this wallet's handle before trying again.");
    }
  }
  finish(request: HandleRequest): boolean {
    // Permission can disappear before React observes a disconnect/reconnect.
    // That request still owns its loading state until a newer request or a
    // scope cleanup replaces it; it may release only that ownership.
    if (this.cleanupOwner !== request) return false;
    this.cleanupOwner = null;
    if (this.active === request) this.clearAuthorization();
    return true;
  }
  private clearAuthorization(): void {
    this.latest.invalidate();
    this.active = null;
  }
  invalidate(): void {
    this.clearAuthorization();
    this.cleanupOwner = null;
  }
}

type ClaimBody = { wallet: string; handle: string; nonce: string; signature: string };
export async function claimReferralHandle({ request, requests, handle,
  readChallenge, getGenesisHash, signMessage, postClaim, now = Date.now }:
  { request: HandleRequest; requests: ReferralHandleRequest; handle: string;
    readChallenge(): Promise<Record<string, unknown>>;
    getGenesisHash(): Promise<string>;
    signMessage(message: Uint8Array): Promise<Uint8Array>;
    postClaim(body: ClaimBody): Promise<Record<string, unknown>>;
    now?: () => number }): Promise<string> {
  requests.assertCurrent(request);
  const { owner, origin, programId, network } = request.scope;
  if (!owner || !origin || !programId) throw new Error("The wallet and invite site are not ready.");
  const [challenge, genesisHash] = await Promise.all([readChallenge(), getGenesisHash()]);
  requests.assertCurrent(request);
  // This pilot cannot use a Mainnet RPC even for an off-chain handle signature.
  assertTransactionCluster(genesisHash, network, false, programId);
  const checkedAt = now();
  if (challenge.handle !== handle || typeof challenge.nonce !== "string" ||
      !/^[A-Za-z0-9_-]{32}$/.test(challenge.nonce) ||
      !Number.isSafeInteger(challenge.expiresAt) || Number(challenge.expiresAt) <= checkedAt ||
      Number(challenge.expiresAt) > checkedAt + 5 * 60_000) {
    throw new Error("Handle challenge is invalid or expired.");
  }
  const expected = ["PARABOLA referral handle v1", "Origin: " + origin,
    "Program: " + programId, "Network: " + network, "Action: claim-handle",
    "Wallet: " + owner, "Handle: " + handle, "Nonce: " + challenge.nonce,
    "Expires: " + challenge.expiresAt,
    "This signature does not move funds or authorize a wager."].join("\n");
  if (challenge.message !== expected) throw new Error("Handle challenge did not match this wallet and site.");
  requests.assertCurrent(request);
  const signed = await signMessage(new TextEncoder().encode(expected));
  requests.assertCurrent(request);
  let binary = "";
  for (const byte of signed) binary += String.fromCharCode(byte);
  // Once this POST is dispatched, a later scope change only stops local
  // publication. The service may already have committed the original claim.
  const value = await postClaim({ wallet: owner, handle, nonce: challenge.nonce,
    signature: btoa(binary) });
  requests.assertCurrent(request);
  if (value.wallet !== owner || value.handle !== handle ||
      value.invitePath !== "/?ref=" + handle ||
      (value.status !== "claimed" && value.status !== "already-owned")) {
    throw new Error("Handle claim response did not match your wallet.");
  }
  return handle;
}
