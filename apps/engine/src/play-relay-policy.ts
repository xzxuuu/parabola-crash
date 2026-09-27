import { createHash } from "node:crypto";
import { ComputeBudgetProgram, PublicKey, Transaction, type TransactionInstruction } from "@solana/web3.js";

/**
 * A fee sponsor must never sign arbitrary browser-supplied transactions. This
 * validator accepts only one session-authorized Crash action and a tightly
 * bounded compute budget. The caller must additionally check the on-chain
 * PlaySession, rate/budget limits, and the current network before sponsoring.
 */
export type SponsoredPlayAction = "place_play_bet" | "request_play_cashout";

export type InspectedPlayTransaction = {
  transaction: Transaction;
  delegate: PublicKey;
  action: SponsoredPlayAction;
  estimatedMaximumFeeLamports: number;
};

export class PlayRelayPolicyError extends Error {}

const MAX_LEGACY_TRANSACTION_BYTES = 1_232;
const MAX_COMPUTE_UNITS = 400_000;
const MAX_PRICE_MICROLAMPORTS = 10_000;
const MAX_INSTRUCTIONS = 3;
const BASE_SIGNATURE_FEE_LAMPORTS = 5_000;

function discriminator(name: SponsoredPlayAction): Buffer {
  return createHash("sha256").update(`global:${name}`).digest().subarray(0, 8);
}

const ACTIONS: readonly SponsoredPlayAction[] = ["place_play_bet", "request_play_cashout"];

function actionFor(instruction: TransactionInstruction): SponsoredPlayAction | null {
  if (instruction.data.length < 8) return null;
  for (const name of ACTIONS) {
    if (instruction.data.subarray(0, 8).equals(discriminator(name))) return name;
  }
  return null;
}

function boundedComputeBudget(instructions: TransactionInstruction[]): { units: number; price: number } {
  let units = 200_000;
  let price = 0;
  let seenUnits = false;
  let seenPrice = false;
  for (const instruction of instructions) {
    if (!instruction.programId.equals(ComputeBudgetProgram.programId)) continue;
    const data = instruction.data;
    if (data.length === 5 && data[0] === 2 && !seenUnits) {
      units = data.readUInt32LE(1);
      seenUnits = true;
      if (units < 1 || units > MAX_COMPUTE_UNITS) throw new PlayRelayPolicyError("compute limit exceeds sponsor policy");
      continue;
    }
    if (data.length === 9 && data[0] === 3 && !seenPrice) {
      const microLamports = data.readBigUInt64LE(1);
      seenPrice = true;
      if (microLamports > BigInt(MAX_PRICE_MICROLAMPORTS)) throw new PlayRelayPolicyError("priority fee exceeds sponsor policy");
      price = Number(microLamports);
      continue;
    }
    throw new PlayRelayPolicyError("unsupported or duplicate compute budget instruction");
  }
  return { units, price };
}

export function inspectSponsoredPlayTransaction(
  raw: Uint8Array,
  sponsor: PublicKey,
  programId: PublicKey,
): InspectedPlayTransaction {
  if (raw.length === 0 || raw.length > MAX_LEGACY_TRANSACTION_BYTES) {
    throw new PlayRelayPolicyError("invalid sponsored transaction size");
  }
  let transaction: Transaction;
  try { transaction = Transaction.from(Buffer.from(raw)); }
  catch { throw new PlayRelayPolicyError("invalid sponsored transaction encoding"); }
  if (!transaction.feePayer?.equals(sponsor)) throw new PlayRelayPolicyError("unexpected fee payer");
  if (!transaction.recentBlockhash) throw new PlayRelayPolicyError("missing recent blockhash");
  if (transaction.instructions.length < 1 || transaction.instructions.length > MAX_INSTRUCTIONS) {
    throw new PlayRelayPolicyError("invalid sponsored instruction count");
  }
  if (transaction.signatures.length !== 2 || !transaction.signatures[0]?.publicKey.equals(sponsor)) {
    throw new PlayRelayPolicyError("only sponsor and one delegate may sign");
  }
  if (transaction.signatures[0].signature !== null) throw new PlayRelayPolicyError("sponsor signature must be empty");
  const delegateEntry = transaction.signatures[1];
  if (!delegateEntry?.signature || !transaction.verifySignatures(false)) {
    throw new PlayRelayPolicyError("missing or invalid delegate signature");
  }
  const delegate = delegateEntry.publicKey;
  if (delegate.equals(sponsor)) throw new PlayRelayPolicyError("delegate must differ from sponsor");

  const gameInstructions = transaction.instructions.filter((instruction) => instruction.programId.equals(programId));
  if (gameInstructions.length !== 1) throw new PlayRelayPolicyError("exactly one Crash instruction is required");
  if (transaction.instructions.some((instruction) =>
    !instruction.programId.equals(programId) && !instruction.programId.equals(ComputeBudgetProgram.programId))) {
    throw new PlayRelayPolicyError("external instructions are not sponsored");
  }
  const gameInstruction = gameInstructions[0];
  const action = actionFor(gameInstruction);
  if (!action) throw new PlayRelayPolicyError("Crash instruction is not eligible for sponsorship");
  if (!gameInstruction.keys.some((key) => key.pubkey.equals(delegate) && key.isSigner)) {
    throw new PlayRelayPolicyError("session delegate is not the Crash signer");
  }
  if (gameInstruction.keys.some((key) => key.isSigner && !key.pubkey.equals(delegate) && !key.pubkey.equals(sponsor))) {
    throw new PlayRelayPolicyError("unexpected Crash signer");
  }
  const budget = boundedComputeBudget(transaction.instructions);
  const priorityFee = Math.ceil(budget.units * budget.price / 1_000_000);
  return {
    transaction,
    delegate,
    action,
    estimatedMaximumFeeLamports: 2 * BASE_SIGNATURE_FEE_LAMPORTS + priorityFee,
  };
}
