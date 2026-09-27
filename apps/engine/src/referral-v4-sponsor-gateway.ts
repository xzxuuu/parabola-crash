import { createHash } from "node:crypto";
import { ComputeBudgetProgram, PublicKey, SystemProgram, Transaction,
  type TransactionInstruction } from "@solana/web3.js";
import { V4SponsorLedger, type V4SponsorAdmission,
  type V4SponsorIntent } from "./referral-v4-sponsor-ledger.ts";

/** Source-only V4 placement boundary. It never signs, broadcasts, reads RPC,
 * or runs in the live V2 relay. A future caller must independently establish
 * the chain facts in V4SponsorPlacementQuote with two canonical RPCs. */
export type V4SponsorPlacementPins = Readonly<{
  genesisHash: string;
  programId: PublicKey;
  /** SHA-256 of the complete finalized ProgramData account, not the ELF. */
  programDataSha256: string;
  /** SHA-256 of the exact deployment-specific candidate IDL bytes. */
  idlSha256: string;
  idlBytes: Uint8Array;
}>;

export type V4SponsorPlacementExpected = Readonly<{
  sponsor: PublicKey;
  owner: PublicKey;
  referrer: PublicKey;
  delegate: PublicKey;
  roundId: bigint;
  campaignIdHash: Uint8Array;
  epochIndex: bigint;
  stake: bigint;
  maxCashoutBps: number;
}>;

export type InspectedV4SponsorPlacement = Readonly<{
  message: Buffer;
  recentBlockhash: string;
  genesisHash: string;
  programId: string;
  programDataSha256: string;
  idlSha256: string;
  sponsor: string;
  owner: string;
  referrer: string;
  delegate: string;
  round: string;
  escrow: string;
  epoch: string;
  ownerVolume: string;
  playBet: string;
  epochIndex: bigint;
  stake: bigint;
  maxCashoutBps: number;
  maximumFeeLamports: bigint;
}>;

/** Externally verified same-context facts. Passing this shape alone does not
 * prove them; only a separately audited finalized/dual-RPC quote worker may
 * provide it to the future signing route. */
export type V4SponsorPlacementQuote = Readonly<{
  genesisHash: string;
  programDataSha256: string;
  idlSha256: string;
  observedBlockhash: string;
  observedSlot: bigint;
  observedBlockHeight: bigint;
  /** A produced finalized block witnessed by both providers before signing. */
  finalizedFloorSlot: bigint;
  finalizedFloorBlockHeight: bigint;
  finalizedFloorBlockhash: string;
  lastValidBlockHeight: bigint;
  observedSponsorBalanceLamports: bigint;
  /** Both RPCs' getFeeForMessage result for this exact message. */
  quotedNetworkFeeLamports: bigint;
  firstOwnerInEpoch: boolean;
  ownerRentLamports: bigint;
  playBetRentLamports: bigint;
  round: string;
  escrow: string;
  epoch: string;
  ownerVolume: string;
  playBet: string;
  owner: string;
  referrer: string;
  delegate: string;
}>;

export class V4SponsorGatewayError extends Error {}

const MAX_TRANSACTION_BYTES = 1_232;
const MAX_COMPUTE_UNITS = 400_000;
const MAX_PRICE_MICROLAMPORTS = 10_000n;
const BASE_SIGNATURE_FEE_LAMPORTS = 5_000n;
const U64_MAX = (1n << 64n) - 1n;
const DISC = createHash("sha256").update("global:place_referral_play_bet_v4")
  .digest().subarray(0, 8);
const ACCOUNT_ABI = [
  ["vault", true, false], ["round", true, false], ["play", true, false],
  ["session", true, false], ["router", false, false],
  ["escrow", true, false], ["epoch", true, false],
  ["binding", false, false], ["referrer", false, false],
  ["owner_volume", true, false], ["play_bet_v4", true, false],
  ["delegate", false, true], ["sponsor", true, true],
  ["system_program", false, false],
] as const;
const inspectedMessages = new WeakMap<InspectedV4SponsorPlacement, string>();

function fail(reason: string): never { throw new V4SponsorGatewayError(`V4 sponsor placement: ${reason}`); }
function sha256(bytes: Uint8Array): string { return createHash("sha256").update(bytes).digest("hex"); }
function u64(value: bigint, name: string): Buffer {
  if (typeof value !== "bigint" || value < 0n || value > U64_MAX) fail(`${name} is not u64`);
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(value);
  return bytes;
}
function pda(programId: PublicKey, seed: string, ...parts: Uint8Array[]): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from(seed), ...parts], programId)[0];
}
function digest(value: string, name: string): string {
  if (!/^[0-9a-f]{64}$/.test(value)) fail(`${name} SHA-256 pin is invalid`);
  return value;
}
function nondefault(value: PublicKey, name: string): void {
  if (!(value instanceof PublicKey) || value.equals(PublicKey.default)) fail(`${name} key is invalid`);
}

function reviewPlacementIdl(pins: V4SponsorPlacementPins): void {
  if (!pins.genesisHash || typeof pins.genesisHash !== "string" ||
      pins.genesisHash.length > 128) fail("genesis pin is invalid");
  nondefault(pins.programId, "program");
  digest(pins.programDataSha256, "ProgramData");
  digest(pins.idlSha256, "IDL");
  if (!(pins.idlBytes instanceof Uint8Array) || pins.idlBytes.length === 0 ||
      sha256(pins.idlBytes) !== pins.idlSha256) fail("candidate IDL raw bytes differ from pin");
  let idl: Record<string, unknown>;
  try { idl = JSON.parse(Buffer.from(pins.idlBytes).toString("utf8")) as Record<string, unknown>; }
  catch { fail("candidate IDL is invalid JSON"); }
  if (idl.address !== pins.programId.toBase58() ||
      !idl.metadata || typeof idl.metadata !== "object" ||
      (idl.metadata as { name?: unknown }).name !== "crash_bankroll" ||
      !Array.isArray(idl.instructions)) fail("candidate IDL identity differs");
  const matching = idl.instructions.filter((item: unknown) =>
    item && typeof item === "object" && (item as { name?: unknown }).name === "place_referral_play_bet_v4");
  if (matching.length !== 1) fail("candidate IDL placement instruction is missing or duplicated");
  const instruction = matching[0] as { discriminator?: unknown; accounts?: unknown; args?: unknown };
  if (!Array.isArray(instruction.discriminator) ||
      !Buffer.from(instruction.discriminator).equals(DISC) ||
      !Array.isArray(instruction.accounts) ||
      instruction.accounts.length !== ACCOUNT_ABI.length ||
      instruction.accounts.some((item: unknown, index: number) => {
        const row = item as { name?: unknown; writable?: unknown; signer?: unknown; address?: unknown };
        const [name, writable, signer] = ACCOUNT_ABI[index]!;
        return !row || row.name !== name || Boolean(row.writable) !== writable ||
          Boolean(row.signer) !== signer || (name === "system_program" &&
            row.address !== SystemProgram.programId.toBase58());
      }) || !Array.isArray(instruction.args) || instruction.args.length !== 2 ||
      JSON.stringify(instruction.args.map((item: { name?: string; type?: unknown }) =>
        [item.name, item.type])) !== JSON.stringify([
          ["stake", "u64"], ["max_cashout_bps", "u32"],
        ])) fail("candidate IDL placement ABI differs");
}

function boundedComputeBudget(instructions: TransactionInstruction[]): bigint {
  let units = 200_000;
  let price = 0n;
  let seenUnits = false, seenPrice = false;
  for (const instruction of instructions) {
    if (!instruction.programId.equals(ComputeBudgetProgram.programId)) {
      fail("unexpected non-compute instruction before Crash placement");
    }
    if (instruction.keys.length !== 0) fail("compute instruction has account metas");
    if (instruction.data.length === 5 && instruction.data[0] === 2 && !seenUnits) {
      units = instruction.data.readUInt32LE(1);
      seenUnits = true;
      if (units < 1 || units > MAX_COMPUTE_UNITS) fail("compute limit exceeds sponsor policy");
      continue;
    }
    if (instruction.data.length === 9 && instruction.data[0] === 3 && !seenPrice) {
      price = instruction.data.readBigUInt64LE(1);
      seenPrice = true;
      if (price > MAX_PRICE_MICROLAMPORTS) fail("priority fee exceeds sponsor policy");
      continue;
    }
    fail("unsupported or duplicate compute instruction");
  }
  return 2n * BASE_SIGNATURE_FEE_LAMPORTS +
    (BigInt(units) * price + 999_999n) / 1_000_000n;
}

/** Inspect a delegate-signed, sponsor-unsigned legacy transaction. A v0
 * message or address lookup table cannot bypass exact account inspection. */
export function inspectV4SponsorPlacement(raw: Uint8Array,
  pins: V4SponsorPlacementPins,
  expected: V4SponsorPlacementExpected): InspectedV4SponsorPlacement {
  reviewPlacementIdl(pins);
  for (const [name, key] of [
    ["sponsor", expected.sponsor], ["owner", expected.owner],
    ["referrer", expected.referrer], ["delegate", expected.delegate],
  ] as const) nondefault(key, name);
  if (expected.owner.equals(expected.referrer) || expected.sponsor.equals(expected.delegate) ||
      expected.owner.equals(expected.sponsor) || expected.referrer.equals(expected.sponsor) ||
      expected.referrer.equals(expected.delegate)) fail("placement identities collide");
  if (!(expected.campaignIdHash instanceof Uint8Array) || expected.campaignIdHash.length !== 32 ||
      expected.campaignIdHash.every((byte) => byte === 0)) fail("campaign hash is invalid");
  const roundId = u64(expected.roundId, "round ID");
  const epochIndex = u64(expected.epochIndex, "epoch index");
  const stake = u64(expected.stake, "stake");
  if (expected.stake < 10_000_000n || expected.stake > 10_000_000_000n ||
      !Number.isSafeInteger(expected.maxCashoutBps) || expected.maxCashoutBps < 10_103 ||
      expected.maxCashoutBps > 1_000_000) fail("wager arguments exceed reviewed bounds");
  if (!(raw instanceof Uint8Array) || raw.length === 0 || raw.length > MAX_TRANSACTION_BYTES) {
    fail("serialized transaction size is invalid");
  }
  let tx: Transaction;
  try { tx = Transaction.from(Buffer.from(raw)); }
  catch { fail("serialized legacy transaction is invalid"); }
  const canonical = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
  if (!Buffer.from(raw).equals(canonical)) fail("serialized transaction is not canonical");
  if (!tx.feePayer?.equals(expected.sponsor) || !tx.recentBlockhash) fail("fee payer or blockhash differs");
  if (tx.signatures.length !== 2 || !tx.signatures[0]?.publicKey.equals(expected.sponsor) ||
      tx.signatures[0].signature !== null ||
      !tx.signatures[1]?.publicKey.equals(expected.delegate) ||
      !tx.signatures[1].signature || !tx.verifySignatures(false)) {
    fail("exact sponsor/delegate signatures are required");
  }
  if (tx.instructions.length < 1 || tx.instructions.length > 3) fail("instruction count exceeds policy");
  const game = tx.instructions.at(-1)!;
  if (!game.programId.equals(pins.programId)) fail("last instruction is not reviewed Crash program");
  const fee = boundedComputeBudget(tx.instructions.slice(0, -1));
  if (game.data.length !== 20 || !game.data.subarray(0, 8).equals(DISC) ||
      game.data.readBigUInt64LE(8) !== expected.stake ||
      game.data.readUInt32LE(16) !== expected.maxCashoutBps) {
    fail("Crash placement discriminator or wager arguments differ");
  }
  const program = pins.programId;
  const vault = pda(program, "vault");
  const round = pda(program, "round", roundId);
  const play = pda(program, "play", expected.owner.toBuffer());
  const session = pda(program, "play_session", expected.owner.toBuffer());
  const router = pda(program, "referral_router_v4", vault.toBuffer());
  const escrow = pda(program, "referral_escrow_v4", expected.campaignIdHash);
  const epoch = pda(program, "referral_epoch_v4", escrow.toBuffer(), epochIndex);
  const binding = pda(program, "referral_binding", expected.owner.toBuffer());
  const ownerVolume = pda(program, "referral_owner_epoch_v4",
    escrow.toBuffer(), epochIndex, expected.owner.toBuffer());
  const playBet = pda(program, "play_bet_v4", round.toBuffer(), expected.owner.toBuffer());
  const keys = [vault, round, play, session, router, escrow, epoch, binding,
    expected.referrer, ownerVolume, playBet, expected.delegate, expected.sponsor,
    SystemProgram.programId];
  if (new Set(keys.map((key) => key.toBase58())).size !== keys.length) fail("placement account aliases collide");
  if (game.keys.length !== keys.length || game.keys.some((meta, index) =>
      !meta.pubkey.equals(keys[index]!) || meta.isWritable !== ACCOUNT_ABI[index]![1] ||
      meta.isSigner !== ACCOUNT_ABI[index]![2])) {
    fail("ordered Crash account metas or canonical PDAs differ");
  }
  const inspected = Object.freeze({ message: Buffer.from(tx.serializeMessage()),
    recentBlockhash: tx.recentBlockhash, genesisHash: pins.genesisHash,
    programId: program.toBase58(), programDataSha256: pins.programDataSha256,
    idlSha256: pins.idlSha256, sponsor: expected.sponsor.toBase58(),
    owner: expected.owner.toBase58(), referrer: expected.referrer.toBase58(),
    delegate: expected.delegate.toBase58(), round: round.toBase58(),
    escrow: escrow.toBase58(), epoch: epoch.toBase58(),
    ownerVolume: ownerVolume.toBase58(), playBet: playBet.toBase58(),
    epochIndex: expected.epochIndex, stake: expected.stake,
    maxCashoutBps: expected.maxCashoutBps, maximumFeeLamports: fee });
  inspectedMessages.set(inspected, sha256(inspected.message));
  return inspected;
}

/** Ledger admission only. The caller must provide a canonical dual-RPC quote
 * immediately before signing and then use recordSigned before any broadcast. */
export function reserveInspectedV4SponsorPlacement(ledger: V4SponsorLedger,
  inspected: InspectedV4SponsorPlacement, quote: V4SponsorPlacementQuote,
  nowMs = Date.now()): V4SponsorAdmission {
  if (inspectedMessages.get(inspected) !== sha256(inspected.message)) {
    fail("inspection result is missing or its exact message changed");
  }
  const identity = ledger.identity;
  if (identity.genesisHash !== inspected.genesisHash ||
      identity.programId !== inspected.programId ||
      identity.programDataSha256 !== inspected.programDataSha256 ||
      identity.sponsor !== inspected.sponsor ||
      quote.genesisHash !== inspected.genesisHash ||
      quote.programDataSha256 !== inspected.programDataSha256 ||
      quote.idlSha256 !== inspected.idlSha256 ||
      quote.observedBlockhash !== inspected.recentBlockhash) {
    fail("ledger, reviewed pins, or quoted chain identity differ");
  }
  for (const name of ["round", "escrow", "epoch", "ownerVolume", "playBet",
    "owner", "referrer", "delegate"] as const) {
    if (quote[name] !== inspected[name]) fail(`quoted ${name} differs from exact transaction`);
  }
  if (typeof quote.quotedNetworkFeeLamports !== "bigint" ||
      quote.quotedNetworkFeeLamports < 1n ||
      quote.quotedNetworkFeeLamports > inspected.maximumFeeLamports) {
    fail("network fee quote exceeds exact compute policy");
  }
  if (quote.firstOwnerInEpoch !== (quote.ownerRentLamports > 0n) ||
      quote.playBetRentLamports <= 0n) fail("quoted sponsor rent is inconsistent");
  const input: V4SponsorIntent = {
    campaign: inspected.escrow, round: inspected.round, owner: inspected.owner,
    referrer: inspected.referrer, epochIndex: inspected.epochIndex,
    playBetAddress: inspected.playBet, ownerVolumeAddress: inspected.ownerVolume,
    message: Buffer.from(inspected.message),
    lastValidBlockHeight: quote.lastValidBlockHeight,
    firstOwnerInEpoch: quote.firstOwnerInEpoch,
    ownerRentLamports: quote.ownerRentLamports,
    playBetRentLamports: quote.playBetRentLamports,
    maximumFeeLamports: inspected.maximumFeeLamports,
    observedSponsorBalanceLamports: quote.observedSponsorBalanceLamports,
    observedSlot: quote.observedSlot,
    observedBlockHeight: quote.observedBlockHeight,
    finalizedFloorSlot: quote.finalizedFloorSlot,
    finalizedFloorBlockHeight: quote.finalizedFloorBlockHeight,
    finalizedFloorBlockhash: quote.finalizedFloorBlockhash,
  };
  return ledger.reserve(input, nowMs);
}
