import { BorshAccountsCoder, utils, type Idl } from "@coral-xyz/anchor";
import { multiplierAtSlot } from "@crash/fairness";
import { ed25519 } from "@noble/curves/ed25519";
import {
  ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction,
  type AccountInfo, type Connection, type TransactionInstruction,
} from "@solana/web3.js";

const U64_MAX = 0xffff_ffff_ffff_ffffn;
const encoder = new TextEncoder();

/** These are public parameters for an owner-wallet authorization transaction. */
export type PlaySessionIntent = {
  owner: PublicKey;
  programId: PublicKey;
  genesisHash: string;
  expiresAtSlot: bigint;
  maxStake: bigint;
  maxCumulativeStake: bigint;
};

/** Normalize a confirmed, program-owned PlaySession account into this shape. */
export type PlaySessionGrant = {
  owner: PublicKey;
  delegate: PublicKey;
  expiresAtSlot: bigint;
  maxStake: bigint;
  maxCumulativeStake: bigint;
  usedStake: bigint;
  active: boolean;
};

export type PlaySessionAction =
  | { kind: "place"; round: PublicKey; roundStartSlot: bigint; roundEndSlot: bigint; stake: bigint; maxCashoutBps: number }
  | { kind: "cashout"; round: PublicKey; roundStartSlot: bigint; roundEndSlot: bigint; betMaxCashoutBps: number; betRequestedBps: number };

export type SponsoredPlayTransactionInput = {
  transaction: Transaction;
  sponsor: PublicKey;
  blockhash: string;
  lastValidBlockHeight: number;
  observedSlot: bigint;
  observedGenesisHash: string;
  grant: PlaySessionGrant;
  action: PlaySessionAction;
  /** Optional safety buffer for a transaction that may land after the observed slot. */
  minRemainingSlots?: bigint;
};

export type PreparedSponsoredPlayTransaction = {
  /** Partially signed bytes. The sponsor must sign these exact message bytes. */
  serializedTransaction: Uint8Array;
  delegateSignature: string;
  messageSha256: string;
  sponsor: string;
  delegate: string;
  sessionAccount: string;
  action: PlaySessionAction["kind"];
  lastValidBlockHeight: number;
};

/** Exact server-issued V4 ticket challenge. The click signature is separate
 * from the pre-signed on-chain cashout transaction and uses the same scoped
 * delegate key without asking the owner wallet to sign again. */
export type V4CashoutClickChallenge = Readonly<{
  nonce: string; message: string; expiresAtMs: number;
  placementKey: string; round: string; playBet: string;
  owner: string; delegate: string; signedTransactionSha256: string;
}>;
export type V4CashoutClickExpected = Readonly<{
  placementKey: string; round: PublicKey; playBet: PublicKey;
  signedTransactionSha256: string;
}>;

function assertU64(value: bigint, label: string, positive = false): void {
  if (typeof value !== "bigint" || value < (positive ? 1n : 0n) || value > U64_MAX) {
    throw new RangeError(`${label} must be a ${positive ? "positive " : ""}u64.`);
  }
}

function same(a: PublicKey, b: PublicKey): boolean { return a.equals(b); }

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function playAccountPda(programId: PublicKey, owner: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([encoder.encode("play"), owner.toBytes()], programId)[0];
}

export function playSessionPda(programId: PublicKey, owner: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([encoder.encode("play_session"), owner.toBytes()], programId)[0];
}

export function playBetPda(programId: PublicKey, round: PublicKey, owner: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([encoder.encode("play_bet"), round.toBytes(), owner.toBytes()], programId)[0];
}

async function anchorDiscriminator(name: "place_play_bet" | "request_play_cashout"): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(`global:${name}`));
  return new Uint8Array(digest).subarray(0, 8);
}

function exactAccounts(instruction: TransactionInstruction, expected: Array<{ address: PublicKey; signer: boolean }>): void {
  if (instruction.keys.length !== expected.length) throw new Error("Play instruction account layout differs from the authorized action.");
  for (let index = 0; index < expected.length; index += 1) {
    const actual = instruction.keys[index];
    const wanted = expected[index];
    if (!same(actual.pubkey, wanted.address) || actual.isSigner !== wanted.signer) {
      throw new Error(`Play instruction has an unexpected account or signer flag at index ${index}.`);
    }
  }
}

function decodedU64(value: unknown, field: string): bigint {
  const text = String(value);
  if (!/^(0|[1-9]\d*)$/.test(text)) throw new Error(`On-chain ${field} is missing or invalid.`);
  const parsed = BigInt(text);
  assertU64(parsed, `On-chain ${field}`);
  return parsed;
}

/**
 * Decode only an account at the expected PDA and owned by the selected program.
 * The caller must get `account` from Solana RPC and separately check cluster
 * genesis and the current slot before preparing a transaction.
 */
export function decodePlaySessionGrant(
  idl: Idl,
  programId: PublicKey,
  owner: PublicKey,
  accountAddress: PublicKey,
  account: AccountInfo<Buffer> | null,
): PlaySessionGrant {
  const [expectedAddress, bump] = PublicKey.findProgramAddressSync([encoder.encode("play_session"), owner.toBytes()], programId);
  if (!same(accountAddress, expectedAddress)) throw new Error("Play session account is not the expected owner PDA.");
  if (!account || !same(account.owner, programId) || account.executable) throw new Error("Play session account is absent or not owned by the selected program.");
  const raw = new BorshAccountsCoder(idl).decode("PlaySession", account.data) as Record<string, unknown>;
  if (!(raw.owner instanceof PublicKey) || !same(raw.owner, owner) || !(raw.delegate instanceof PublicKey) ||
    raw.bump !== bump || typeof raw.active !== "boolean") {
    throw new Error("Play session account contents do not match the expected owner and PDA.");
  }
  return {
    owner: raw.owner,
    delegate: raw.delegate,
    expiresAtSlot: decodedU64(raw.expires_at_slot, "expires_at_slot"),
    maxStake: decodedU64(raw.max_stake, "max_stake"),
    maxCumulativeStake: decodedU64(raw.max_cumulative_stake, "max_cumulative_stake"),
    usedStake: decodedU64(raw.used_stake, "used_stake"),
    active: raw.active,
  };
}

/** Read a current, program-owned grant and a recent slot from the same RPC. */
export async function readVerifiedPlaySessionGrant(
  connection: Pick<Connection, "getGenesisHash" | "getAccountInfoAndContext" | "getSlot">,
  idl: Idl,
  programId: PublicKey,
  owner: PublicKey,
  expectedGenesisHash: string,
): Promise<{ grant: PlaySessionGrant; observedSlot: bigint; genesisHash: string }> {
  const address = playSessionPda(programId, owner);
  const [genesisHash, result, slot] = await Promise.all([
    connection.getGenesisHash(),
    connection.getAccountInfoAndContext(address, "confirmed"),
    connection.getSlot("processed"),
  ]);
  if (genesisHash !== expectedGenesisHash) throw new Error("The active RPC network differs from the authorized session network.");
  if (!Number.isSafeInteger(slot) || slot < result.context.slot) throw new Error("RPC returned inconsistent play session slots.");
  return {
    grant: decodePlaySessionGrant(idl, programId, owner, address, result.value),
    observedSlot: BigInt(slot),
    genesisHash,
  };
}

async function validateActionInstruction(
  instruction: TransactionInstruction,
  programId: PublicKey,
  owner: PublicKey,
  delegate: PublicKey,
  sponsor: PublicKey,
  action: PlaySessionAction,
): Promise<void> {
  if (!same(instruction.programId, programId)) throw new Error("The play instruction targets a different program.");
  const data = Uint8Array.from(instruction.data);
  const discriminator = await anchorDiscriminator(action.kind === "place" ? "place_play_bet" : "request_play_cashout");
  if (data.length < 8 || !discriminator.every((byte, index) => data[index] === byte)) {
    throw new Error("The play instruction does not match the requested action.");
  }
  const session = playSessionPda(programId, owner);
  const playBet = playBetPda(programId, action.round, owner);
  if (action.kind === "place") {
    // Anchor u64 stake + u32 max_cashout_bps follow the 8-byte discriminator.
    if (data.length !== 20) throw new Error("Play bet instruction arguments have an unexpected layout.");
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (view.getBigUint64(8, true) !== action.stake || view.getUint32(16, true) !== action.maxCashoutBps) {
      throw new Error("The play bet instruction differs from the reviewed stake or cap.");
    }
    exactAccounts(instruction, [
      { address: PublicKey.findProgramAddressSync([encoder.encode("vault")], programId)[0], signer: false },
      { address: action.round, signer: false },
      { address: playAccountPda(programId, owner), signer: false },
      { address: session, signer: false },
      { address: playBet, signer: false },
      { address: delegate, signer: true },
      { address: sponsor, signer: true },
      { address: SystemProgram.programId, signer: false },
    ]);
  } else {
    if (data.length !== 8) throw new Error("Play cashout instruction arguments have an unexpected layout.");
    exactAccounts(instruction, [
      { address: action.round, signer: false },
      { address: playBet, signer: false },
      { address: session, signer: false },
      { address: delegate, signer: true },
      { address: sponsor, signer: true },
    ]);
  }
}

/**
 * Holds an ephemeral signing key only in this JS object. Never put it in browser
 * storage, an API request, telemetry, or an exported key file. Dispose on wallet
 * disconnect, account/network change, revoke, and component teardown.
 *
 * This client is a preflight guard. The on-chain program must independently
 * enforce the grant, account scope, balance, and slot limits.
 */
export class InMemoryPlaySession {
  private signer: Keypair | null;
  private activated = false;
  readonly owner: PublicKey;
  readonly programId: PublicKey;
  readonly genesisHash: string;
  readonly expiresAtSlot: bigint;
  readonly maxStake: bigint;
  readonly maxCumulativeStake: bigint;
  readonly delegate: PublicKey;

  constructor(intent: PlaySessionIntent, observedSlot: bigint) {
    assertU64(observedSlot, "Observed slot");
    assertU64(intent.expiresAtSlot, "Session expiry", true);
    assertU64(intent.maxStake, "Maximum stake", true);
    assertU64(intent.maxCumulativeStake, "Cumulative stake limit", true);
    if (intent.maxCumulativeStake < intent.maxStake) throw new Error("Cumulative stake limit must cover one maximum stake.");
    if (intent.expiresAtSlot <= observedSlot) throw new Error("Session expiry must be after the current slot.");
    if (!intent.genesisHash.trim()) throw new Error("The intended network genesis hash is required.");
    this.signer = Keypair.generate();
    this.delegate = this.signer.publicKey;
    this.owner = intent.owner;
    this.programId = intent.programId;
    this.genesisHash = intent.genesisHash;
    this.expiresAtSlot = intent.expiresAtSlot;
    this.maxStake = intent.maxStake;
    this.maxCumulativeStake = intent.maxCumulativeStake;
  }

  get authorizationArgs() {
    return {
      delegate: this.delegate,
      expiresAtSlot: this.expiresAtSlot,
      maxStake: this.maxStake,
      maxCumulativeStake: this.maxCumulativeStake,
      playAccount: playAccountPda(this.programId, this.owner),
      sessionAccount: playSessionPda(this.programId, this.owner),
    };
  }

  private assertGrant(grant: PlaySessionGrant, observedSlot: bigint, minRemainingSlots = 0n): void {
    if (!this.signer) throw new Error("The session key has been disposed.");
    assertU64(observedSlot, "Observed slot");
    assertU64(minRemainingSlots, "Expiry buffer");
    if (!grant.active || !same(grant.owner, this.owner) || !same(grant.delegate, this.delegate)) {
      throw new Error("The on-chain play session is inactive or belongs to another owner or delegate.");
    }
    for (const [label, value] of [
      ["Grant expiry", grant.expiresAtSlot], ["Grant maximum stake", grant.maxStake],
      ["Grant cumulative stake", grant.maxCumulativeStake], ["Grant used stake", grant.usedStake],
    ] as const) assertU64(value, label);
    if (grant.expiresAtSlot > this.expiresAtSlot || grant.maxStake > this.maxStake ||
      grant.maxCumulativeStake > this.maxCumulativeStake || grant.usedStake > grant.maxCumulativeStake) {
      throw new Error("The on-chain grant is broader or inconsistent with the reviewed session limits.");
    }
    if (observedSlot + minRemainingSlots > grant.expiresAtSlot) throw new Error("The play session has expired or may expire before inclusion.");
  }

  /** Call only after reading and validating the program-owned PlaySession account. */
  activate(grant: PlaySessionGrant, observedSlot: bigint): void {
    this.assertGrant(grant, observedSlot);
    this.activated = true;
  }

  /** Locally stop signing, for example immediately after submitting a revoke. */
  deactivate(): void { this.activated = false; }

  /** Dispose when the connected wallet, program, or cluster changes. */
  retainOnlyForContext(owner: PublicKey | null, programId: PublicKey, genesisHash: string): boolean {
    const matches = Boolean(owner && same(owner, this.owner) && same(programId, this.programId) && genesisHash === this.genesisHash);
    if (!matches) this.dispose();
    return matches;
  }

  /** Stop and discard the signing key. JavaScript cannot guarantee physical memory erasure. */
  dispose(): void {
    if (this.signer) this.signer.secretKey.fill(0);
    this.signer = null;
    this.activated = false;
  }

  /** Sign only the exact domain-separated challenge for a locally verified
   * V4 position and prepared transaction. The returned proof authorizes one
   * server-side click; it is never a wallet signature or payout receipt. */
  signV4CashoutClick(challenge: V4CashoutClickChallenge,
    expected: V4CashoutClickExpected): Readonly<{
      nonce: string; delegateSignatureBase64url: string }> {
    if (!this.activated || !this.signer) {
      throw new Error("Authorize and verify the play session before a V4 cashout click.");
    }
    const now = Date.now();
    if (!challenge || !expected ||
        typeof challenge.message !== "string" ||
        challenge.message.length > 1_024 ||
        typeof challenge.nonce !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(challenge.nonce) ||
        !Number.isSafeInteger(challenge.expiresAtMs) ||
        challenge.expiresAtMs <= now ||
        challenge.expiresAtMs > now + 31_000 ||
        typeof expected.placementKey !== "string" ||
        expected.placementKey.length === 0 ||
        expected.placementKey.length > 512 ||
        !/^[a-f0-9]{64}$/.test(expected.signedTransactionSha256)) {
      throw new Error("V4 cashout click challenge is invalid or expired.");
    }
    const scope = ["Parabola V4 cashout click", 1,
      this.genesisHash, this.programId.toBase58(), expected.placementKey,
      expected.round.toBase58(), expected.playBet.toBase58(),
      this.owner.toBase58(), this.delegate.toBase58(),
      expected.signedTransactionSha256, challenge.nonce,
      challenge.expiresAtMs];
    let decoded: unknown;
    try { decoded = JSON.parse(challenge.message); }
    catch { throw new Error("V4 cashout click message is malformed."); }
    if (!Array.isArray(decoded) || decoded.length !== scope.length ||
        JSON.stringify(decoded) !== challenge.message ||
        JSON.stringify(decoded) !== JSON.stringify(scope) ||
        challenge.placementKey !== expected.placementKey ||
        challenge.round !== expected.round.toBase58() ||
        challenge.playBet !== expected.playBet.toBase58() ||
        challenge.owner !== this.owner.toBase58() ||
        challenge.delegate !== this.delegate.toBase58() ||
        challenge.signedTransactionSha256 !== expected.signedTransactionSha256) {
      throw new Error("V4 cashout click message differs from the verified position.");
    }
    const signature = ed25519.sign(new TextEncoder().encode(challenge.message),
      this.signer.secretKey.subarray(0, 32));
    return Object.freeze({ nonce: challenge.nonce,
      delegateSignatureBase64url: base64url(signature) });
  }

  async prepareSponsoredTransaction(input: SponsoredPlayTransactionInput): Promise<PreparedSponsoredPlayTransaction> {
    if (!this.activated) throw new Error("Authorize and verify the play session before signing.");
    if (!this.signer) throw new Error("The session key has been disposed.");
    if (input.observedGenesisHash !== this.genesisHash) throw new Error("The active RPC network differs from the authorized session network.");
    this.assertGrant(input.grant, input.observedSlot, input.minRemainingSlots);
    if (same(input.sponsor, this.delegate)) throw new Error("Sponsor and session delegate must be separate keys.");
    if (!input.blockhash || !Number.isSafeInteger(input.lastValidBlockHeight) || input.lastValidBlockHeight <= 0) {
      throw new Error("A fresh blockhash and last valid block height are required.");
    }
    const { transaction, action } = input;
    if (transaction.feePayer && !same(transaction.feePayer, input.sponsor)) throw new Error("The transaction has a different fee payer.");
    if (transaction.recentBlockhash && transaction.recentBlockhash !== input.blockhash) throw new Error("The transaction has a different blockhash.");
    if (transaction.signatures.some((signature) => signature.signature)) throw new Error("The transaction was already signed.");
    const gameInstructions = transaction.instructions.filter((instruction) => !same(instruction.programId, ComputeBudgetProgram.programId));
    if (gameInstructions.length !== 1 || transaction.instructions.length > 3) {
      throw new Error("A sponsored play transaction may contain only one play action and up to two compute-budget instructions.");
    }
    for (const instruction of transaction.instructions) {
      if (same(instruction.programId, ComputeBudgetProgram.programId) && instruction.keys.length !== 0) {
        throw new Error("Compute-budget instructions may not add accounts.");
      }
    }
    if (action.kind === "place") {
      assertU64(action.stake, "Stake", true);
      assertU64(action.roundStartSlot, "Round start slot");
      assertU64(action.roundEndSlot, "Round end slot");
      if (input.observedSlot >= action.roundStartSlot || action.roundEndSlot < action.roundStartSlot) {
        throw new Error("The on-chain betting window is closed or the round slots are invalid.");
      }
      if (input.grant.expiresAtSlot < action.roundEndSlot) throw new Error("Session must remain valid through the round end slot.");
      if (action.stake > input.grant.maxStake || action.stake > input.grant.maxCumulativeStake - input.grant.usedStake) {
        throw new Error("Stake exceeds the authorized per-bet or cumulative session limit.");
      }
      if (!Number.isInteger(action.maxCashoutBps) || action.maxCashoutBps < 10_103 || action.maxCashoutBps > 1_000_000) {
        throw new Error("Cashout cap is outside the contract’s permitted range.");
      }
    } else {
      assertU64(action.roundStartSlot, "Round start slot");
      assertU64(action.roundEndSlot, "Round end slot");
      if (action.roundEndSlot < action.roundStartSlot || input.observedSlot <= action.roundStartSlot ||
        input.observedSlot > action.roundEndSlot) {
        throw new Error("The on-chain cashout window is closed or the round slots are invalid.");
      }
      if (action.betRequestedBps !== 0 || !Number.isInteger(action.betMaxCashoutBps) ||
        action.betMaxCashoutBps < 10_103 || action.betMaxCashoutBps > 1_000_000 ||
        multiplierAtSlot(String(action.roundStartSlot), String(input.observedSlot), String(action.roundEndSlot)) > action.betMaxCashoutBps) {
        throw new Error("Cashout was already requested or the observed quote is past this bet’s cap.");
      }
    }
    await validateActionInstruction(gameInstructions[0], this.programId, this.owner, this.delegate, input.sponsor, action);
    transaction.feePayer = input.sponsor;
    transaction.recentBlockhash = input.blockhash;
    const message = transaction.compileMessage();
    const requiredSigners = message.accountKeys.slice(0, message.header.numRequiredSignatures);
    if (requiredSigners.length !== 2 || !requiredSigners.some((key) => same(key, this.delegate)) ||
      !requiredSigners.some((key) => same(key, input.sponsor))) {
      throw new Error("The play transaction requires a signer beyond the session delegate and sponsor.");
    }
    transaction.partialSign(this.signer);
    const delegateSignature = transaction.signatures.find((signature) => same(signature.publicKey, this.delegate))?.signature;
    if (!delegateSignature) throw new Error("The session delegate did not sign the transaction.");
    const serializedTransaction = transaction.serialize({ requireAllSignatures: false, verifySignatures: true });
    const serializedMessage = message.serialize();
    const messageBytes = new Uint8Array(serializedMessage.length);
    messageBytes.set(serializedMessage);
    const digest = await crypto.subtle.digest("SHA-256", messageBytes);
    return {
      serializedTransaction: Uint8Array.from(serializedTransaction),
      delegateSignature: utils.bytes.bs58.encode(delegateSignature),
      messageSha256: hex(new Uint8Array(digest)),
      sponsor: input.sponsor.toBase58(), delegate: this.delegate.toBase58(),
      sessionAccount: playSessionPda(this.programId, this.owner).toBase58(),
      action: action.kind, lastValidBlockHeight: input.lastValidBlockHeight,
    };
  }
}
