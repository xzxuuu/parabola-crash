import { createHash } from "node:crypto";
import { ComputeBudgetProgram, PublicKey, Transaction,
  type TransactionInstruction } from "@solana/web3.js";
import type { V4SponsorPlacementPins } from "./referral-v4-sponsor-gateway.ts";

/** Source-only cashout policy. It inspects delegate-signed bytes but never
 * signs or broadcasts them. A future sender must still quote live chain state,
 * budget fees, journal the exact signed bytes, and reconcile ambiguous sends. */
export type V4CashoutExpected = Readonly<{
  sponsor: PublicKey; owner: PublicKey; delegate: PublicKey; roundId: bigint;
  /** Omitted for existing referral callers. */
  routeKind?: "referral" | "unbound";
}>;
export type InspectedV4Cashout = Readonly<{
  routeKind: "referral" | "unbound";
  message: Buffer; recentBlockhash: string; owner: string; delegate: string;
  round: string; playBet: string; session: string;
  maximumFeeLamports: bigint;
  programDataSha256: string; idlSha256: string;
}>;

export class V4CashoutPolicyError extends Error {}
const fail = (reason: string): never => { throw new V4CashoutPolicyError(`V4 cashout: ${reason}`); };
const DISC = createHash("sha256").update("global:request_referral_play_cashout_v4")
  .digest().subarray(0, 8);
const UNBOUND_DISC = createHash("sha256").update("global:request_play_cashout")
  .digest().subarray(0, 8);
const ABI = [
  ["round", false, false], ["play_bet_v4", true, false],
  ["session", false, false], ["authority", false, true],
  ["sponsor", true, true],
] as const;
const UNBOUND_ABI = [
  ["round", false, false], ["play_bet", true, false],
  ["session", false, false], ["authority", false, true],
  ["sponsor", true, true],
] as const;
const U64_MAX = (1n << 64n) - 1n;

function assertIdl(pins: V4SponsorPlacementPins,
  routeKind: "referral" | "unbound"): void {
  if (!(pins.programId instanceof PublicKey) || pins.programId.equals(PublicKey.default) ||
      !/^[0-9a-f]{64}$/.test(pins.programDataSha256) ||
      !/^[0-9a-f]{64}$/.test(pins.idlSha256) ||
      !(pins.idlBytes instanceof Uint8Array) ||
      createHash("sha256").update(pins.idlBytes).digest("hex") !== pins.idlSha256) {
    fail("reviewed candidate pins are invalid");
  }
  let idl: { address?: unknown; metadata?: { name?: unknown };
    instructions?: Array<Record<string, unknown>> };
  try { idl = JSON.parse(Buffer.from(pins.idlBytes).toString("utf8")); }
  catch { return fail("candidate IDL is invalid JSON"); }
  if (!idl || typeof idl !== "object" ||
      idl.address !== pins.programId.toBase58() ||
      idl.metadata?.name !== "crash_bankroll" || !Array.isArray(idl.instructions)) {
    return fail("candidate IDL identity differs");
  }
  const name = routeKind === "unbound" ? "request_play_cashout"
    : "request_referral_play_cashout_v4";
  const discriminator = routeKind === "unbound" ? UNBOUND_DISC : DISC;
  const abi = routeKind === "unbound" ? UNBOUND_ABI : ABI;
  const matches = idl.instructions!.filter((ix) => ix && typeof ix === "object" &&
    ix.name === name);
  const ix = matches[0];
  if (matches.length !== 1 || !Array.isArray(ix?.discriminator) ||
      !Buffer.from(ix.discriminator).equals(discriminator) ||
      !Array.isArray(ix.accounts) || ix.accounts.length !== abi.length ||
      ix.accounts.some((entry, index) => {
        const [name, writable, signer] = abi[index]!;
        const actual = entry as { name?: unknown; writable?: unknown; signer?: unknown };
        return !actual || typeof actual !== "object" ||
          actual.name !== name || Boolean(actual.writable) !== writable ||
          Boolean(actual.signer) !== signer;
      }) || !Array.isArray(ix.args) || ix.args.length !== 0) {
    fail("candidate cashout ABI differs");
  }
}

function computeFee(instructions: TransactionInstruction[]): bigint {
  let units = 200_000;
  let price = 0n;
  let seenUnits = false, seenPrice = false;
  for (const instruction of instructions) {
    if (!instruction.programId.equals(ComputeBudgetProgram.programId) ||
        instruction.keys.length !== 0) fail("unexpected instruction before cashout");
    const data = instruction.data;
    if (data.length === 5 && data[0] === 2 && !seenUnits) {
      units = data.readUInt32LE(1);
      seenUnits = true;
      if (units < 1 || units > 400_000) fail("compute limit exceeds sponsor policy");
    } else if (data.length === 9 && data[0] === 3 && !seenPrice) {
      price = data.readBigUInt64LE(1);
      seenPrice = true;
      if (price > 10_000n) fail("priority fee exceeds sponsor policy");
    } else fail("unsupported or duplicate compute instruction");
  }
  return 10_000n + (BigInt(units) * price + 999_999n) / 1_000_000n;
}

export function inspectV4SponsoredCashout(raw: Uint8Array,
  pins: V4SponsorPlacementPins, expected: V4CashoutExpected): InspectedV4Cashout {
  const routeKind = expected?.routeKind ?? "referral";
  if (routeKind !== "referral" && routeKind !== "unbound") {
    fail("cashout route is invalid");
  }
  assertIdl(pins, routeKind);
  if (typeof pins.genesisHash !== "string" || !pins.genesisHash ||
      pins.genesisHash.length > 128 ||
      [expected.sponsor, expected.owner, expected.delegate].some((key) =>
        !(key instanceof PublicKey) || key.equals(PublicKey.default)) ||
      expected.sponsor.equals(expected.owner) || expected.sponsor.equals(expected.delegate) ||
      typeof expected.roundId !== "bigint" || expected.roundId < 0n ||
      expected.roundId > U64_MAX) fail("expected network, identities, or round are invalid");
  if (!(raw instanceof Uint8Array) || raw.length === 0 || raw.length > 1_232) {
    fail("serialized transaction size is invalid");
  }
  let tx: Transaction;
  try { tx = Transaction.from(Buffer.from(raw)); }
  catch { return fail("serialized legacy transaction is invalid"); }
  const canonical = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
  if (!Buffer.from(raw).equals(canonical) ||
      !tx.feePayer?.equals(expected.sponsor) || !tx.recentBlockhash ||
      tx.signatures.length !== 2 ||
      !tx.signatures[0]?.publicKey.equals(expected.sponsor) ||
      tx.signatures[0].signature !== null ||
      !tx.signatures[1]?.publicKey.equals(expected.delegate) ||
      !tx.signatures[1].signature || !tx.verifySignatures(false)) {
    fail("canonical fee payer or sponsor/delegate signatures differ");
  }
  if (tx.instructions.length < 1 || tx.instructions.length > 3) {
    fail("instruction count exceeds sponsor policy");
  }
  const game = tx.instructions.at(-1)!;
  const discriminator = routeKind === "unbound" ? UNBOUND_DISC : DISC;
  const abi = routeKind === "unbound" ? UNBOUND_ABI : ABI;
  if (!game.programId.equals(pins.programId) ||
      !game.data.equals(discriminator) ||
      game.keys.length !== abi.length) fail("cashout instruction or arguments differ");
  const fee = computeFee(tx.instructions.slice(0, -1));
  const roundSeed = Buffer.alloc(8);
  roundSeed.writeBigUInt64LE(expected.roundId);
  const round = PublicKey.findProgramAddressSync([
    Buffer.from("round"), roundSeed,
  ], pins.programId)[0];
  const playBet = PublicKey.findProgramAddressSync([
    Buffer.from(routeKind === "unbound" ? "play_bet" : "play_bet_v4"),
    round.toBuffer(), expected.owner.toBuffer(),
  ], pins.programId)[0];
  const session = PublicKey.findProgramAddressSync([
    Buffer.from("play_session"), expected.owner.toBuffer(),
  ], pins.programId)[0];
  const keys = [round, playBet, session, expected.delegate, expected.sponsor];
  for (const [index, key] of keys.entries()) {
    const actual = game.keys[index];
    const [, writable, signer] = abi[index]!;
    if (!actual.pubkey.equals(key) || actual.isWritable !== writable ||
        actual.isSigner !== signer) fail(`cashout account ${index} differs`);
  }
  return { routeKind, message: tx.serializeMessage(), recentBlockhash: tx.recentBlockhash!,
    owner: expected.owner.toBase58(), delegate: expected.delegate.toBase58(),
    round: round.toBase58(), playBet: playBet.toBase58(), session: session.toBase58(),
    maximumFeeLamports: fee, programDataSha256: pins.programDataSha256,
    idlSha256: pins.idlSha256 };
}
