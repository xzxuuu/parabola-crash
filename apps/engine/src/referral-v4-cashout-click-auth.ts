import { createPublicKey, randomBytes, verify } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "./cluster.ts";

/** Source-only, in-memory click authorization. The browser's existing session
 * delegate signs this small message locally at click time; no wallet popup or
 * sponsor signature is involved. A restart invalidates every challenge. */
export type V4CashoutClickScope = Readonly<{
  placementKey: string;
  round: string;
  playBet: string;
  owner: string;
  delegate: string;
  signedTransactionSha256: string;
}>;
export type V4CashoutClickChallenge = Readonly<{
  nonce: string; message: string; expiresAtMs: number;
}>;
type ChallengeRow = { scope: V4CashoutClickScope;
  message: string; expiresAtMs: number };

const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");
const SHA256 = /^[0-9a-f]{64}$/;
const NONCE = /^[A-Za-z0-9_-]{43}$/;
const MAX_CHALLENGES = 8_192;
const MAX_PER_PLACEMENT = 2;
const TTL_MS = 30_000;

function address(value: string): string {
  if (typeof value !== "string" || value.length < 32 || value.length > 44) {
    throw new Error("V4 cashout click identity is invalid");
  }
  try {
    const parsed = new PublicKey(value);
    if (parsed.toBase58() !== value) throw new Error("noncanonical");
    return value;
  } catch { throw new Error("V4 cashout click identity is invalid"); }
}

function checkedScope(value: V4CashoutClickScope): V4CashoutClickScope {
  if (!value || typeof value.placementKey !== "string" ||
      value.placementKey.length === 0 || value.placementKey.length > 512 ||
      !SHA256.test(value.signedTransactionSha256)) {
    throw new Error("V4 cashout click scope is invalid");
  }
  return Object.freeze({ placementKey: value.placementKey,
    round: address(value.round), playBet: address(value.playBet),
    owner: address(value.owner), delegate: address(value.delegate),
    signedTransactionSha256: value.signedTransactionSha256 });
}

function sameScope(a: V4CashoutClickScope, b: V4CashoutClickScope): boolean {
  return a.placementKey === b.placementKey && a.round === b.round &&
    a.playBet === b.playBet && a.owner === b.owner &&
    a.delegate === b.delegate &&
    a.signedTransactionSha256 === b.signedTransactionSha256;
}

export class SourceOnlyV4CashoutClickAuth {
  private readonly challenges = new Map<string, ChallengeRow>();
  private readonly byPlacement = new Map<string, Set<string>>();

  revokeNonce(nonce: string): void {
    const row = this.challenges.get(nonce);
    if (!row) return;
    this.challenges.delete(nonce);
    const nonces = this.byPlacement.get(row.scope.placementKey);
    nonces?.delete(nonce);
    if (nonces?.size === 0) this.byPlacement.delete(row.scope.placementKey);
  }

  issue(input: V4CashoutClickScope,
    nowMs = Date.now()): V4CashoutClickChallenge {
    const scope = checkedScope(input);
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
      throw new Error("V4 cashout click clock is invalid");
    }
    for (const [nonce, row] of this.challenges) {
      if (row.expiresAtMs <= nowMs) {
        this.revokeNonce(nonce);
      }
    }
    const prior = this.byPlacement.get(scope.placementKey);
    if (prior && prior.size >= MAX_PER_PLACEMENT) {
      this.revokeNonce(prior.values().next().value!);
    }
    if (this.challenges.size >= MAX_CHALLENGES) {
      throw new Error("V4 cashout click challenge capacity reached");
    }
    const nonce = randomBytes(32).toString("base64url");
    const expiresAtMs = nowMs + TTL_MS;
    const message = JSON.stringify(["Parabola V4 cashout click", 1,
      DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID, scope.placementKey,
      scope.round, scope.playBet, scope.owner, scope.delegate,
      scope.signedTransactionSha256, nonce, expiresAtMs]);
    this.challenges.set(nonce, { scope, message, expiresAtMs });
    const nonces = this.byPlacement.get(scope.placementKey) ?? new Set<string>();
    nonces.add(nonce);
    this.byPlacement.set(scope.placementKey, nonces);
    return Object.freeze({ nonce, message, expiresAtMs });
  }

  /** Only a valid signature consumes the challenge. The caller must remove
   * the associated ticket before awaiting the sponsor worker. */
  consume(nonce: string, signatureBase64url: string,
    expected: V4CashoutClickScope, nowMs = Date.now()): void {
    const scope = checkedScope(expected);
    if (typeof nonce !== "string" || !NONCE.test(nonce) ||
        typeof signatureBase64url !== "string" ||
        !/^[A-Za-z0-9_-]{86}$/.test(signatureBase64url) ||
        !Number.isSafeInteger(nowMs) || nowMs < 0) {
      throw new Error("V4 cashout click proof is invalid");
    }
    const row = this.challenges.get(nonce);
    if (!row || row.expiresAtMs <= nowMs ||
        !this.byPlacement.get(scope.placementKey)?.has(nonce) ||
        !sameScope(row.scope, scope)) {
      throw new Error("V4 cashout click challenge is stale or mismatched");
    }
    const signature = Buffer.from(signatureBase64url, "base64url");
    if (signature.length !== 64 ||
        signature.toString("base64url") !== signatureBase64url) {
      throw new Error("V4 cashout click signature encoding is invalid");
    }
    const key = createPublicKey({ key: Buffer.concat([
      SPKI_ED25519, new PublicKey(scope.delegate).toBuffer(),
    ]), format: "der", type: "spki" });
    if (!verify(null, Buffer.from(row.message, "utf8"), key, signature)) {
      throw new Error("V4 cashout click delegate signature is invalid");
    }
    this.revoke(scope.placementKey);
  }

  revoke(placementKey: string): void {
    const nonces = this.byPlacement.get(placementKey);
    if (nonces) for (const nonce of nonces) this.challenges.delete(nonce);
    this.byPlacement.delete(placementKey);
  }
}
