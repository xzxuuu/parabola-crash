import { BorshAccountsCoder, utils, type Idl } from "@coral-xyz/anchor";
import { multiplierAtSlot } from "@crash/fairness";
import { ed25519 } from "@noble/curves/ed25519";
import {
  ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction,
  TransactionInstruction, type AccountInfo, type Connection,
} from "@solana/web3.js";
import type { V4WagerCandidate } from "./referral-v4-wager-candidate.ts";
import type { V4RouteReview } from "./referral-v4-route-preflight.ts";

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
export type V4SponsoredCashoutInput = Readonly<{
  sponsor: PublicKey;
  roundId: bigint;
  roundAccount: AccountInfo<Buffer> | null;
  playBetAccount: AccountInfo<Buffer> | null;
  accountContextSlot: number;
  grant: PlaySessionGrant;
  observedSlot: bigint;
  observedBlockHeight: number;
  observedGenesisHash: string;
  blockhash: string;
  lastValidBlockHeight: number;
  /** Leave time for quote, click, relay, and inclusion. */
  minRemainingSlots?: bigint;
}>;
export type V4SponsoredPlacementInput = Readonly<{
  candidate: V4WagerCandidate;
  review: V4RouteReview;
  grant: PlaySessionGrant;
  sponsor: PublicKey;
  roundId: bigint;
  roundStartSlot: bigint;
  roundEndSlot: bigint;
  stake: bigint;
  maxCashoutBps: number;
  observedSlot: bigint;
  observedGenesisHash: string;
  blockhash: string;
  lastValidBlockHeight: number;
  minRemainingSlots?: bigint;
}>;
export type V4PreparedSponsoredPlacement = Readonly<{
  kind: "source-only-v4-placement-candidate";
  serializedTransaction: Uint8Array;
  transactionBase64: string;
  owner: PublicKey;
  delegate: PublicKey;
  sponsor: PublicKey;
  round: PublicKey;
  roundId: bigint;
  playBet: PublicKey;
  escrow: PublicKey;
  stake: bigint;
  maxCashoutBps: number;
  programDataSha256: string;
  idlSha256: string;
  lastValidBlockHeight: number;
}>;
export type V4PreparedSponsoredCashout = Readonly<{
  kind: "source-only-v4-cashout-candidate";
  serializedTransaction: Uint8Array;
  transactionBase64: string;
  signedTransactionSha256: string;
  round: PublicKey;
  playBet: PublicKey;
  sponsor: PublicKey;
  owner: PublicKey;
  delegate: PublicKey;
  lastValidBlockHeight: number;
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

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function readU64(data: Uint8Array, at: number): bigint {
  return new DataView(data.buffer, data.byteOffset + at, 8).getBigUint64(0, true);
}
function readU32(data: Uint8Array, at: number): number {
  return new DataView(data.buffer, data.byteOffset + at, 4).getUint32(0, true);
}
function readKey(data: Uint8Array, at: number): PublicKey {
  return new PublicKey(data.slice(at, at + 32));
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
  const [genesisHash, result] = await Promise.all([
    connection.getGenesisHash(),
    connection.getAccountInfoAndContext(address, "confirmed"),
  ]);
  if (genesisHash !== expectedGenesisHash) throw new Error("The active RPC network differs from the authorized session network.");
  // A parallel slot read can finish before the confirmed account read and
  // falsely appear older. Sample afterwards, allowing a bounded retry when
  // the provider's slot endpoint is briefly behind its account context.
  let slot = -1;
  for (let attempt = 0; attempt < 3; attempt++) {
    slot = await connection.getSlot("processed");
    if (Number.isSafeInteger(slot) && slot >= result.context.slot) break;
  }
  if (!Number.isSafeInteger(result.context.slot) ||
      !Number.isSafeInteger(slot) || slot < result.context.slot) {
    throw new Error("RPC returned inconsistent play session slots.");
  }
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
 * disconnect, account/network change, revoke, and owning scope teardown.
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
    // A fresh rejected observation must not retain a prior signing state.
    this.activated = false;
    this.assertGrant(grant, observedSlot);
    this.activated = true;
  }

  /** Locally stop signing, for example immediately after submitting a revoke. */
  deactivate(): void { this.activated = false; }

  /** Local signing state only. Callers must still verify the current grant,
   * network, and inclusion window; this does not extend on-chain authority. */
  get canSign(): boolean { return this.activated && this.signer !== null; }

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

  /** Sign one reviewed V4 Play Balance wager without involving the wallet.
   * This remains source-only until the matching program and relay are live. */
  async prepareV4SponsoredPlacement(input: V4SponsoredPlacementInput):
      Promise<V4PreparedSponsoredPlacement> {
    if (!this.activated || !this.signer) {
      throw new Error("Authorize and verify the play session before a V4 wager.");
    }
    const { candidate, review, sponsor, roundId, roundStartSlot,
      roundEndSlot, stake, maxCashoutBps, observedSlot } = input;
    const lead = input.minRemainingSlots ?? 3n;
    for (const [label, value] of [["Round ID", roundId],
      ["Round start", roundStartSlot], ["Round end", roundEndSlot],
      ["Stake", stake], ["Observed slot", observedSlot],
      ["Slot lead", lead]] as const) assertU64(value, label, true);
    this.assertGrant(input.grant, observedSlot, lead);
    if (lead < 3n || !same(review.programId, this.programId) ||
        review.genesisHash !== this.genesisHash ||
        input.observedGenesisHash !== this.genesisHash ||
        !/^[a-f0-9]{64}$/.test(review.reviewedProgramDataSha256) ||
        !/^[a-f0-9]{64}$/.test(review.reviewedIdlSha256) ||
        !(review.idlBytes instanceof Uint8Array) ||
        review.idlBytes.length === 0 ||
        !(review.campaignIdHash instanceof Uint8Array) ||
        review.campaignIdHash.length !== 32 ||
        !(review.policyHash instanceof Uint8Array) ||
        review.policyHash.length !== 32 ||
        !candidate || candidate.kind !== "source-only-v4-wager-candidate" ||
        candidate.funding !== "play-balance" ||
        !same(candidate.instruction.programId, this.programId) ||
        !same(sponsor, new PublicKey(candidate.instruction.keys[12]?.pubkey ??
          PublicKey.default)) ||
        same(sponsor, this.owner) || same(sponsor, this.delegate) ||
        candidate.route.kind !== "source-only-v4-account-preflight" ||
        candidate.route.programId !== this.programId.toBase58() ||
        candidate.route.programDataSha256 !== review.reviewedProgramDataSha256 ||
        candidate.route.idlSha256 !== review.reviewedIdlSha256 ||
        candidate.observedSlot > observedSlot ||
        candidate.validBeforeSlot > roundStartSlot ||
        candidate.validBeforeSlot <= observedSlot + lead ||
        observedSlot >= roundStartSlot ||
        roundEndSlot <= roundStartSlot ||
        input.grant.expiresAtSlot < roundEndSlot ||
        stake < 10_000_000n || stake > 10_000_000_000n ||
        stake > input.grant.maxStake ||
        stake > input.grant.maxCumulativeStake - input.grant.usedStake ||
        !Number.isSafeInteger(maxCashoutBps) ||
        maxCashoutBps < 10_103 || maxCashoutBps > 1_000_000 ||
        maxCashoutBps > multiplierAtSlot(String(roundStartSlot),
          String(roundEndSlot), String(roundEndSlot)) ||
        !Number.isSafeInteger(input.lastValidBlockHeight) ||
        input.lastValidBlockHeight <= 0) {
      throw new Error("V4 wager candidate or session window differs from the reviewed route.");
    }
    let blockhash: string;
    try {
      blockhash = new PublicKey(input.blockhash).toBase58();
      if (blockhash !== input.blockhash ||
          blockhash === PublicKey.default.toBase58()) throw new Error("noncanonical");
    } catch { throw new Error("V4 wager blockhash is invalid."); }
    const [idlDigest, discriminator] = await Promise.all([
      crypto.subtle.digest("SHA-256", Uint8Array.from(review.idlBytes)),
      crypto.subtle.digest("SHA-256",
        encoder.encode("global:place_referral_play_bet_v4")),
    ]);
    if (hex(new Uint8Array(idlDigest)) !== review.reviewedIdlSha256) {
      throw new Error("V4 wager IDL differs from the reviewed bytes.");
    }
    const seed = new Uint8Array(8);
    new DataView(seed.buffer).setBigUint64(0, roundId, true);
    const pda = (name: string, ...parts: Uint8Array[]) =>
      PublicKey.findProgramAddressSync([encoder.encode(name), ...parts],
        this.programId)[0];
    const routeKey = (value: string): PublicKey => {
      const parsed = new PublicKey(value);
      if (parsed.toBase58() !== value || same(parsed, PublicKey.default)) {
        throw new Error("V4 wager route contains an invalid address.");
      }
      return parsed;
    };
    const vault = pda("vault");
    const round = pda("round", seed);
    const escrow = pda("referral_escrow_v4", review.campaignIdHash);
    const epochIndex = BigInt(candidate.route.epochIndex);
    assertU64(epochIndex, "Referral epoch");
    const epochSeed = new Uint8Array(8);
    new DataView(epochSeed.buffer).setBigUint64(0, epochIndex, true);
    const epoch = pda("referral_epoch_v4", escrow.toBytes(), epochSeed);
    const playBet = pda("play_bet_v4", round.toBytes(), this.owner.toBytes());
    const referrer = routeKey(candidate.route.referrer);
    const expected = [
      [vault, true, false], [round, true, false],
      [playAccountPda(this.programId, this.owner), true, false],
      [playSessionPda(this.programId, this.owner), true, false],
      [pda("referral_router_v4", vault.toBytes()), false, false],
      [escrow, true, false], [epoch, true, false],
      [pda("referral_binding", this.owner.toBytes()), false, false],
      [referrer, false, false],
      [pda("referral_owner_epoch_v4", escrow.toBytes(), epochSeed,
        this.owner.toBytes()), true, false],
      [playBet, true, false], [this.delegate, false, true],
      [sponsor, true, true], [SystemProgram.programId, false, false],
    ] as const;
    const keys = candidate.instruction.keys;
    const data = candidate.instruction.data;
    if (!same(candidate.positionAddress, playBet) ||
        !same(routeKey(candidate.route.router), expected[4][0]) ||
        !same(routeKey(candidate.route.escrow), escrow) ||
        !same(routeKey(candidate.route.epoch), epoch) ||
        !same(routeKey(candidate.route.binding), expected[7][0]) ||
        !same(routeKey(candidate.route.ownerVolume), expected[9][0]) ||
        same(referrer, this.owner) || same(referrer, sponsor) ||
        data.length !== 20 ||
        !data.subarray(0, 8).equals(Buffer.from(discriminator).subarray(0, 8)) ||
        readU64(data, 8) !== stake || readU32(data, 16) !== maxCashoutBps ||
        keys.length !== expected.length ||
        keys.some((actual, index) => {
          const [address, writable, signer] = expected[index]!;
          return !same(actual.pubkey, address) ||
            actual.isWritable !== writable || actual.isSigner !== signer;
        })) {
      throw new Error("V4 wager instruction differs from the reviewed route.");
    }
    const tx = new Transaction({ feePayer: sponsor,
      recentBlockhash: blockhash });
    tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }));
    tx.add(new TransactionInstruction({ programId: this.programId,
      keys: keys.map((key) => ({ ...key })), data: Buffer.from(data) }));
    tx.partialSign(this.signer);
    if (tx.signatures.length !== 2 ||
        !same(tx.signatures[0]!.publicKey, sponsor) ||
        tx.signatures[0]!.signature !== null ||
        !same(tx.signatures[1]!.publicKey, this.delegate) ||
        !tx.verifySignatures(false)) {
      throw new Error("V4 wager delegate signature is invalid.");
    }
    const serializedTransaction = Uint8Array.from(tx.serialize({
      requireAllSignatures: false, verifySignatures: true }));
    if (serializedTransaction.length > 1_232) {
      throw new Error("V4 wager transaction is too large.");
    }
    return { kind: "source-only-v4-placement-candidate",
      serializedTransaction,
      transactionBase64: Buffer.from(serializedTransaction).toString("base64"),
      owner: this.owner, delegate: this.delegate, sponsor, round, roundId,
      playBet, escrow, stake, maxCashoutBps,
      programDataSha256: review.reviewedProgramDataSha256,
      idlSha256: review.reviewedIdlSha256,
      lastValidBlockHeight: input.lastValidBlockHeight };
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

  /** Source-only V4 candidate preparation. `roundAccount` and
   * `playBetAccount` must come from one RPC account snapshot. The server's
   * independent dual-RPC quote remains mandatory before this is a ticket. */
  async prepareV4SponsoredCashout(input: V4SponsoredCashoutInput):
      Promise<V4PreparedSponsoredCashout> {
    if (!this.activated || !this.signer) {
      throw new Error("Authorize and verify the play session before preparing a V4 cashout.");
    }
    if (input.observedGenesisHash !== this.genesisHash) {
      throw new Error("V4 cashout network differs from the authorized session.");
    }
    assertU64(input.roundId, "V4 round id");
    assertU64(input.observedSlot, "V4 observed slot");
    const lead = input.minRemainingSlots ?? 3n;
    assertU64(lead, "V4 remaining slots", true);
    if (lead < 2n || !Number.isSafeInteger(input.accountContextSlot) ||
        input.accountContextSlot < 0 ||
        BigInt(input.accountContextSlot) > input.observedSlot ||
        !Number.isSafeInteger(input.observedBlockHeight) ||
        input.observedBlockHeight < 0 ||
        !Number.isSafeInteger(input.lastValidBlockHeight) ||
        input.lastValidBlockHeight <= input.observedBlockHeight + 20) {
      throw new Error("V4 cashout account or blockhash observation is stale.");
    }
    this.assertGrant(input.grant, input.observedSlot, lead);
    if (!(input.sponsor instanceof PublicKey) ||
        input.sponsor.equals(PublicKey.default) ||
        input.sponsor.equals(this.owner) ||
        input.sponsor.equals(this.delegate)) {
      throw new Error("V4 cashout sponsor differs from the authorized session.");
    }
    try {
      if (new PublicKey(input.blockhash).toBase58() !== input.blockhash) {
        throw new Error("noncanonical");
      }
    } catch { throw new Error("V4 cashout blockhash is invalid."); }
    const roundSeed = new Uint8Array(8);
    new DataView(roundSeed.buffer).setBigUint64(0, input.roundId, true);
    const [round, roundBump] = PublicKey.findProgramAddressSync([
      encoder.encode("round"), roundSeed,
    ], this.programId);
    const [playBet, betBump] = PublicKey.findProgramAddressSync([
      encoder.encode("play_bet_v4"), round.toBytes(), this.owner.toBytes(),
    ], this.programId);
    const vault = PublicKey.findProgramAddressSync([
      encoder.encode("vault"),
    ], this.programId)[0];
    const r = input.roundAccount;
    const b = input.playBetAccount;
    const [roundDisc, betDisc] = await Promise.all([
      crypto.subtle.digest("SHA-256", encoder.encode("account:Round")),
      crypto.subtle.digest("SHA-256", encoder.encode("account:PlayBetV4")),
    ]);
    if (!r || r.executable || !r.owner.equals(this.programId) ||
        r.data.length !== 191 || r.data[190] !== roundBump ||
        !r.data.subarray(0, 8).every((byte, i) =>
          byte === new Uint8Array(roundDisc)[i]) ||
        !b || b.executable || !b.owner.equals(this.programId) ||
        b.data.length !== 298 || b.data[297] !== betBump ||
        !b.data.subarray(0, 8).every((byte, i) =>
          byte === new Uint8Array(betDisc)[i])) {
      throw new Error("V4 cashout round or PlayBet account is not verified.");
    }
    const startSlot = readU64(r.data, 48);
    const endSlot = readU64(r.data, 56);
    const cap = readU32(b.data, 240);
    const stake = readU64(b.data, 232);
    if (!readKey(r.data, 8).equals(vault) ||
        readU64(r.data, 40) !== input.roundId ||
        r.data[189] !== 0 || startSlot === 0n ||
        endSlot <= startSlot ||
        !readKey(b.data, 8).equals(round) ||
        !readKey(b.data, 40).equals(this.owner) ||
        !readKey(b.data, 72).equals(this.delegate) ||
        !readKey(b.data, 104).equals(input.sponsor) ||
        [136, 168, 200].some((at) =>
          readKey(b.data, at).equals(PublicKey.default)) ||
        readKey(b.data, 136).equals(this.owner) ||
        stake < 10_000_000n || stake > 10_000_000_000n ||
        cap < 10_103 || cap > 1_000_000 ||
        readU64(b.data, 244) !== stake * BigInt(cap) / 10_000n ||
        readU32(b.data, 252) !== 0 ||
        readU64(b.data, 256) !== 0n ||
        readU64(b.data, 264) === 0n ||
        readU64(b.data, 264) > input.observedSlot ||
        readU64(b.data, 272) !== 0n ||
        readU64(b.data, 280) === 0n ||
        readU64(b.data, 288) !== 0n || b.data[296] !== 0) {
      throw new Error("V4 cashout position is not an open delegated wager.");
    }
    const projected = input.observedSlot + lead;
    const quoteSlot = projected > startSlot ? projected : startSlot + 1n;
    if (quoteSlot > input.grant.expiresAtSlot || projected > endSlot ||
        multiplierAtSlot(String(startSlot), String(quoteSlot),
          String(endSlot)) > cap) {
      throw new Error("V4 cashout is too near its on-chain cap or round end.");
    }
    const discriminator = new Uint8Array(await crypto.subtle.digest("SHA-256",
      encoder.encode("global:request_referral_play_cashout_v4"))).slice(0, 8);
    const tx = new Transaction({ feePayer: input.sponsor,
      recentBlockhash: input.blockhash });
    tx.add(new TransactionInstruction({ programId: this.programId,
      data: Buffer.from(discriminator),
      keys: [
        { pubkey: round, isWritable: false, isSigner: false },
        { pubkey: playBet, isWritable: true, isSigner: false },
        { pubkey: playSessionPda(this.programId, this.owner),
          isWritable: false, isSigner: false },
        { pubkey: this.delegate, isWritable: false, isSigner: true },
        { pubkey: input.sponsor, isWritable: true, isSigner: true },
      ] }));
    tx.partialSign(this.signer);
    const serializedTransaction = Uint8Array.from(tx.serialize({
      requireAllSignatures: false, verifySignatures: true,
    }));
    const signedTransactionSha256 = hex(new Uint8Array(await crypto.subtle.digest(
      "SHA-256", serializedTransaction)));
    return Object.freeze({ kind: "source-only-v4-cashout-candidate",
      serializedTransaction, transactionBase64: base64(serializedTransaction),
      signedTransactionSha256, round, playBet,
      sponsor: input.sponsor, owner: this.owner, delegate: this.delegate,
      lastValidBlockHeight: input.lastValidBlockHeight });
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
      if (action.roundEndSlot < action.roundStartSlot ||
        input.observedSlot > action.roundEndSlot) {
        throw new Error("The on-chain cashout window is closed or the round slots are invalid.");
      }
      if (action.betRequestedBps !== 0 || !Number.isInteger(action.betMaxCashoutBps) ||
        action.betMaxCashoutBps < 10_103 || action.betMaxCashoutBps > 1_000_000 ||
        multiplierAtSlot(String(action.roundStartSlot),
          String(input.observedSlot > action.roundStartSlot
            ? input.observedSlot : action.roundStartSlot + 1n),
          String(action.roundEndSlot)) > action.betMaxCashoutBps) {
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
