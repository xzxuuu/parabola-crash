import { createHash } from "node:crypto";
import { ComputeBudgetProgram, PublicKey, SystemProgram, Transaction,
  type TransactionInstruction } from "@solana/web3.js";
import type { V4SponsorPlacementPins }
  from "./referral-v4-sponsor-gateway.ts";

/** The unbound V4 route uses the existing PlayBet ABI. This inspector has no
 * signer, RPC, journal, or broadcast access. A future dual-provider quote must
 * additionally prove the owner's referral binding is absent before admission. */
export type V4UnboundPlacementExpected = Readonly<{
  sponsor: PublicKey; owner: PublicKey; delegate: PublicKey;
  roundId: bigint; stake: bigint; maxCashoutBps: number;
}>;
export type InspectedV4UnboundPlacement = Readonly<{
  message: Buffer; recentBlockhash: string;
  programId: string; genesisHash: string;
  programDataSha256: string; idlSha256: string;
  sponsor: string; owner: string; delegate: string;
  round: string; playBet: string;
  stake: bigint; maxCashoutBps: number;
  maximumFeeLamports: bigint;
}>;

const DISC = createHash("sha256").update("global:place_play_bet")
  .digest().subarray(0, 8);
const ABI = [
  ["vault", true, false], ["round", true, false],
  ["play", true, false], ["session", true, false],
  ["play_bet", true, false], ["delegate", false, true],
  ["sponsor", true, true], ["system_program", false, false],
] as const;
const U64_MAX = 0xffff_ffff_ffff_ffffn;
const fail = (reason: string): never => {
  throw new Error(`V4 unbound placement: ${reason}`);
};
const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const pda = (program: PublicKey, seed: string, ...parts: Uint8Array[]) =>
  PublicKey.findProgramAddressSync([Buffer.from(seed), ...parts], program)[0];
function u64(value: bigint, name: string): Buffer {
  if (typeof value !== "bigint" || value < 0n || value > U64_MAX) {
    fail(`${name} is outside u64`);
  }
  const data = Buffer.alloc(8);
  data.writeBigUInt64LE(value);
  return data;
}
function reviewIdl(pins: V4SponsorPlacementPins): void {
  if (!(pins.programId instanceof PublicKey) ||
      pins.programId.equals(PublicKey.default) ||
      typeof pins.genesisHash !== "string" || !pins.genesisHash ||
      !/^[0-9a-f]{64}$/.test(pins.programDataSha256) ||
      !/^[0-9a-f]{64}$/.test(pins.idlSha256) ||
      !(pins.idlBytes instanceof Uint8Array) ||
      digest(pins.idlBytes) !== pins.idlSha256) {
    fail("deployment pins differ from the reviewed V4 candidate");
  }
  let idl: { address?: string; metadata?: { name?: string };
    instructions?: Array<{ name: string; discriminator: number[];
      accounts: Array<{ name: string; writable?: boolean; signer?: boolean;
        address?: string }>; args: Array<{ name: string; type: string }> }> };
  try { idl = JSON.parse(Buffer.from(pins.idlBytes).toString("utf8")); }
  catch { return fail("reviewed IDL is invalid JSON"); }
  const matches = idl.instructions?.filter((item) =>
    item.name === "place_play_bet") ?? [];
  const ix = matches[0];
  if (idl.address !== pins.programId.toBase58() ||
      idl.metadata?.name !== "crash_bankroll" || matches.length !== 1 ||
      JSON.stringify(ix?.discriminator) !== JSON.stringify([...DISC]) ||
      JSON.stringify(ix?.accounts?.map((item) => [item.name,
        !!item.writable, !!item.signer,
        item.address ?? null])) !== JSON.stringify(ABI.map((item) => [
        ...item, item[0] === "system_program"
          ? SystemProgram.programId.toBase58() : null])) ||
      JSON.stringify(ix?.args) !== JSON.stringify([
        { name: "stake", type: "u64" },
        { name: "max_cashout_bps", type: "u32" },
      ])) {
    fail("legacy PlayBet instruction differs from the V4 ABI");
  }
}
function computeFee(instructions: readonly TransactionInstruction[]): bigint {
  let units = 200_000;
  let price = 0n;
  let seenUnits = false, seenPrice = false;
  for (const ix of instructions) {
    if (!ix.programId.equals(ComputeBudgetProgram.programId) ||
        ix.keys.length !== 0) fail("extra or malformed pre-bet instruction");
    if (ix.data.length === 5 && ix.data[0] === 2 && !seenUnits) {
      units = ix.data.readUInt32LE(1);
      if (units < 1 || units > 400_000) fail("compute limit exceeds policy");
      seenUnits = true;
    } else if (ix.data.length === 9 && ix.data[0] === 3 && !seenPrice) {
      price = ix.data.readBigUInt64LE(1);
      if (price > 10_000n) fail("priority fee exceeds policy");
      seenPrice = true;
    } else fail("unsupported or repeated compute instruction");
  }
  return 10_000n + (BigInt(units) * price + 999_999n) / 1_000_000n;
}

/** Inspect one canonical delegate-signed, sponsor-unsigned transaction.
 * Account order, flags, PDAs, arguments, fees, and the exact message are
 * fixed before any sponsor key can see it. This is not admission. */
export function inspectV4UnboundPlacement(raw: Uint8Array,
  pins: V4SponsorPlacementPins,
  expected: V4UnboundPlacementExpected): InspectedV4UnboundPlacement {
  reviewIdl(pins);
  if (![expected.sponsor, expected.owner, expected.delegate].every((key) =>
    key instanceof PublicKey && !key.equals(PublicKey.default)) ||
      new Set([expected.sponsor, expected.owner, expected.delegate]
        .map((key) => key.toBase58())).size !== 3) {
    fail("sponsor, owner, or delegate is invalid");
  }
  const roundId = u64(expected.roundId, "round ID");
  if (expected.stake < 10_000_000n ||
      expected.stake > 10_000_000_000n ||
      !Number.isSafeInteger(expected.maxCashoutBps) ||
      expected.maxCashoutBps < 10_103 ||
      expected.maxCashoutBps > 1_000_000) {
    fail("wager arguments exceed policy");
  }
  if (!(raw instanceof Uint8Array) || raw.length === 0 || raw.length > 1_232) {
    fail("transaction size is invalid");
  }
  let tx: Transaction;
  try { tx = Transaction.from(Buffer.from(raw)); }
  catch { return fail("transaction is malformed"); }
  if (!Buffer.from(raw).equals(tx.serialize({ requireAllSignatures: false,
    verifySignatures: false })) ||
      !tx.feePayer?.equals(expected.sponsor) || !tx.recentBlockhash ||
      tx.signatures.length !== 2 ||
      !tx.signatures[0]?.publicKey.equals(expected.sponsor) ||
      tx.signatures[0].signature !== null ||
      !tx.signatures[1]?.publicKey.equals(expected.delegate) ||
      !tx.signatures[1].signature || !tx.verifySignatures(false)) {
    fail("canonical sponsor/delegate message or signature differs");
  }
  if (tx.instructions.length < 1 || tx.instructions.length > 3) {
    fail("instruction count exceeds policy");
  }
  const game = tx.instructions.at(-1)!;
  if (!game.programId.equals(pins.programId) || game.data.length !== 20 ||
      !game.data.subarray(0, 8).equals(DISC) ||
      game.data.readBigUInt64LE(8) !== expected.stake ||
      game.data.readUInt32LE(16) !== expected.maxCashoutBps) {
    fail("only the exact unbound PlayBet instruction is eligible");
  }
  const program = pins.programId;
  const round = pda(program, "round", roundId);
  const playBet = pda(program, "play_bet", round.toBuffer(),
    expected.owner.toBuffer());
  const keys = [pda(program, "vault"), round,
    pda(program, "play", expected.owner.toBuffer()),
    pda(program, "play_session", expected.owner.toBuffer()),
    playBet, expected.delegate, expected.sponsor, SystemProgram.programId];
  if (new Set(keys.map((key) => key.toBase58())).size !== keys.length ||
      game.keys.length !== keys.length || game.keys.some((meta, index) =>
        !meta.pubkey.equals(keys[index]!) ||
        meta.isWritable !== ABI[index]![1] ||
        meta.isSigner !== ABI[index]![2])) {
    fail("PlayBet account metas or canonical PDAs differ");
  }
  const maximumFeeLamports = computeFee(tx.instructions.slice(0, -1));
  return Object.freeze({ message: Buffer.from(tx.serializeMessage()),
    recentBlockhash: tx.recentBlockhash!,
    programId: program.toBase58(), genesisHash: pins.genesisHash,
    programDataSha256: pins.programDataSha256,
    idlSha256: pins.idlSha256,
    sponsor: expected.sponsor.toBase58(),
    owner: expected.owner.toBase58(),
    delegate: expected.delegate.toBase58(),
    round: round.toBase58(), playBet: playBet.toBase58(),
    stake: expected.stake, maxCashoutBps: expected.maxCashoutBps,
    maximumFeeLamports });
}
