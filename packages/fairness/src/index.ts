/**
 * Browser and Node verifier for the on-chain Crash V1 outcome formula.
 * All arithmetic is integer arithmetic to match the Anchor program exactly.
 * This module verifies a supplied proof; callers must obtain the commitment,
 * captured slot hash, and crash value from the on-chain round account.
 */

export const HOUSE_FACTOR_BPS = 9_900n;
export const MIN_CRASH_BPS = 10_000n;
export const MAX_CRASH_BPS = 1_000_000n;
/** V4 pilot timing: leave sponsor preflight room before on-chain takeoff. */
export const V4_BET_CLICK_LEAD_SLOTS = 80n;
export const V4_PILOT_ENGINE_LEAD_SLOTS = 140;
const TWO_POW_52 = 1n << 52n;
const DOMAIN = new TextEncoder().encode("CRASH_V1");

export type RoundProof = {
  roundId: bigint | number | string;
  seed: Uint8Array | string;
  commitment: Uint8Array | string;
  slotHash: Uint8Array | string;
  crashBps: bigint | number | string;
  /** Optional commitment stored in the vault after this round's reveal. */
  nextCommitment?: Uint8Array | string;
};

export type Verification = {
  ok: boolean;
  computedCrashBps: number | null;
  computedCommitment: string | null;
  digest: string | null;
  errors: string[];
};

export function bytes32(value: Uint8Array | string, label = "value"): Uint8Array {
  if (typeof value !== "string") {
    if (!(value instanceof Uint8Array) || value.length !== 32) {
      throw new RangeError(`${label} must be 32 bytes`);
    }
    return value;
  }
  const hex = value.startsWith("0x") ? value.slice(2) : value;
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new RangeError(`${label} must be 64 hexadecimal characters`);
  }
  return Uint8Array.from({ length: 32 }, (_, index) =>
    Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16),
  );
}

export function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function u64le(value: bigint | number | string): Uint8Array {
  if (typeof value === "number" && !Number.isSafeInteger(value)) {
    throw new RangeError("roundId number must be a safe integer; pass large IDs as bigint or string");
  }
  const integer = BigInt(value);
  if (integer < 0n || integer > 0xffff_ffff_ffff_ffffn) {
    throw new RangeError("roundId must fit an unsigned 64-bit integer");
  }
  const result = new Uint8Array(8);
  let remaining = integer;
  for (let index = 0; index < 8; index += 1) {
    result[index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return result;
}

async function sha256(input: Uint8Array): Promise<Uint8Array> {
  const result = await globalThis.crypto.subtle.digest("SHA-256", input as BufferSource);
  return new Uint8Array(result);
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

/** Raw SHA-256 seed commitment used by the reverse seed chain. */
export async function seedCommitment(seed: Uint8Array | string): Promise<Uint8Array> {
  return sha256(bytes32(seed, "seed"));
}

/** SHA-256("CRASH_V1" || seed32 || end_plus_one_slot_hash32 || round_id_u64_le). */
export async function roundDigest(
  seed: Uint8Array | string,
  slotHash: Uint8Array | string,
  roundId: bigint | number | string,
): Promise<Uint8Array> {
  return sha256(concat(DOMAIN, bytes32(seed, "seed"), bytes32(slotHash, "slotHash"), u64le(roundId)));
}

/** First 52 SHA-256 bits, interpreted as an unsigned big-endian integer. */
export function top52Bits(digest: Uint8Array): bigint {
  if (digest.length !== 32) throw new RangeError("digest must be 32 bytes");
  let value = 0n;
  for (let index = 0; index < 6; index += 1) value = (value << 8n) | BigInt(digest[index]);
  return (value << 4n) | BigInt(digest[6] >> 4);
}

/** Integer basis points: 10000 = 1.00x; 1000000 = 100.00x. */
export function crashBpsFromDigest(digest: Uint8Array): number {
  const sample = top52Bits(digest);
  const raw = (HOUSE_FACTOR_BPS * TWO_POW_52) / (TWO_POW_52 - sample);
  const bounded = raw < MIN_CRASH_BPS ? MIN_CRASH_BPS : raw > MAX_CRASH_BPS ? MAX_CRASH_BPS : raw;
  return Number(bounded);
}

export async function crashPointBps(
  seed: Uint8Array | string,
  slotHash: Uint8Array | string,
  roundId: bigint | number | string,
): Promise<number> {
  return crashBpsFromDigest(await roundDigest(seed, slotHash, roundId));
}

/** Match the contract's Clock.slot-based cashout curve. */
export function multiplierAtSlot(
  startSlot: bigint | number | string,
  currentSlot: bigint | number | string,
  endSlot: bigint | number | string,
): number {
  for (const [label, value] of [["startSlot", startSlot], ["currentSlot", currentSlot], ["endSlot", endSlot]] as const) {
    if (typeof value === "number" && !Number.isSafeInteger(value)) {
      throw new RangeError(`${label} number must be a safe integer; pass large slots as bigint or string`);
    }
  }
  const start = BigInt(startSlot);
  const current = BigInt(currentSlot);
  const end = BigInt(endSlot);
  if (start < 0n || end < start || current <= start || current > end) {
    throw new RangeError("cashout slot must be within the active flight");
  }
  const elapsed = current - start;
  const raw = MIN_CRASH_BPS + 100n * elapsed + 3n * elapsed * elapsed;
  return Number(raw > MAX_CRASH_BPS ? MAX_CRASH_BPS : raw);
}

export async function verifyRoundProof(proof: RoundProof): Promise<Verification> {
  const errors: string[] = [];
  let computedCrashBps: number | null = null;
  let computedCommitment: string | null = null;
  let digestHex: string | null = null;
  try {
    const seed = bytes32(proof.seed, "seed");
    const commitment = bytes32(proof.commitment, "commitment");
    const calculatedCommitment = await seedCommitment(seed);
    computedCommitment = hex(calculatedCommitment);
    if (hex(calculatedCommitment) !== hex(commitment)) errors.push("seed does not match round commitment");
    if (proof.nextCommitment !== undefined && hex(bytes32(proof.nextCommitment, "nextCommitment")) !== hex(seed)) {
      errors.push("vault next commitment does not link to revealed seed");
    }
    const digest = await roundDigest(seed, proof.slotHash, proof.roundId);
    digestHex = hex(digest);
    computedCrashBps = crashBpsFromDigest(digest);
    if (BigInt(proof.crashBps) !== BigInt(computedCrashBps)) errors.push("on-chain crash multiplier differs from proof");
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  return { ok: errors.length === 0, computedCrashBps, computedCommitment, digest: digestHex, errors };
}

export function verifyBetOutcome(requestedBps: bigint | number | string | null, crashBps: bigint | number | string): "win" | "loss" {
  if (requestedBps === null) return "loss";
  const requested = BigInt(requestedBps);
  const crash = BigInt(crashBps);
  if (requested < MIN_CRASH_BPS || requested > MAX_CRASH_BPS) throw new RangeError("cashout multiplier outside protocol bounds");
  if (crash < MIN_CRASH_BPS || crash > MAX_CRASH_BPS) throw new RangeError("crash multiplier outside protocol bounds");
  return requested <= crash ? "win" : "loss";
}

export type BetSettlementProof = {
  startSlot: bigint | number | string;
  endSlot: bigint | number | string;
  stakeLamports: bigint | number | string;
  maxCashoutBps: bigint | number | string;
  maxPayoutLamports: bigint | number | string;
  requestedBps: bigint | number | string;
  cashoutSlot: bigint | number | string;
  payoutLamports: bigint | number | string;
  settled: boolean;
  roundState: "revealed" | "cancelled";
  crashBps?: bigint | number | string;
};

export type BetSettlementVerification = {
  ok: boolean;
  expectedPayoutLamports: string | null;
  errors: string[];
};

function unsignedInteger(value: bigint | number | string, label: string, maximum = 0xffff_ffff_ffff_ffffn): bigint {
  if (typeof value === "number" && !Number.isSafeInteger(value)) {
    throw new RangeError(`${label} number must be a safe integer`);
  }
  const parsed = BigInt(value);
  if (parsed < 0n || parsed > maximum) throw new RangeError(`${label} is outside its unsigned range`);
  return parsed;
}

/**
 * Recompute a finalized bet account's payout from its on-chain round and bet
 * fields. The caller must fetch both accounts from the intended program ID.
 */
export function verifyBetSettlement(proof: BetSettlementProof): BetSettlementVerification {
  const errors: string[] = [];
  let expectedPayoutLamports: string | null = null;
  try {
    const start = unsignedInteger(proof.startSlot, "startSlot");
    const end = unsignedInteger(proof.endSlot, "endSlot");
    const stake = unsignedInteger(proof.stakeLamports, "stakeLamports");
    const maxBps = unsignedInteger(proof.maxCashoutBps, "maxCashoutBps", 1_000_000n);
    const maxPayout = unsignedInteger(proof.maxPayoutLamports, "maxPayoutLamports");
    const requested = unsignedInteger(proof.requestedBps, "requestedBps", 1_000_000n);
    const cashoutSlot = unsignedInteger(proof.cashoutSlot, "cashoutSlot");
    const payout = unsignedInteger(proof.payoutLamports, "payoutLamports");
    if (!proof.settled) errors.push("bet is not settled");
    if (stake < 10_000_000n || stake > 10_000_000_000n) errors.push("stake is outside protocol bounds");
    if (end < start + 10n || end > start + 300n) errors.push("round duration is outside protocol bounds");
    const reachable = end > start ? BigInt(multiplierAtSlot(start, end, end)) : 0n;
    if (maxBps < 10_103n || maxBps > reachable) errors.push("bet cashout ceiling is unreachable");
    if (maxPayout !== stake * maxBps / 10_000n) errors.push("maximum payout reserve differs from stake and ceiling");
    if (requested === 0n) {
      if (cashoutSlot !== 0n) errors.push("cashout slot is set without a request");
    } else {
      if (requested > maxBps) errors.push("cashout request exceeds bet ceiling");
      const expectedBps = BigInt(multiplierAtSlot(start, cashoutSlot, end));
      if (requested !== expectedBps) errors.push("cashout multiplier differs from recorded slot");
    }
    let expected: bigint;
    if (proof.roundState === "revealed") {
      if (proof.crashBps === undefined) throw new RangeError("revealed round requires crashBps");
      const crash = unsignedInteger(proof.crashBps, "crashBps", 1_000_000n);
      if (crash < MIN_CRASH_BPS) errors.push("crash multiplier is outside protocol bounds");
      expected = requested > 0n && requested <= crash ? stake * requested / 10_000n : 0n;
    } else if (proof.roundState === "cancelled") {
      expected = requested > 0n ? stake * requested / 10_000n : stake;
    } else {
      throw new RangeError("roundState must be revealed or cancelled");
    }
    expectedPayoutLamports = expected.toString();
    if (expected > maxPayout) errors.push("expected payout exceeds bet reserve");
    if (payout !== expected) errors.push("on-chain payout differs from settlement rules");
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  return { ok: errors.length === 0, expectedPayoutLamports, errors };
}
