import { PublicKey } from "@solana/web3.js";

// BorshAccountsCoder.decode returns IDL field names verbatim (snake_case).
// Program.account.fetch applies Anchor's camelCase namespace conversion itself.
// Keep this boundary for direct coder reads only, such as the fairness verifier.
function unsigned(raw: Record<string, unknown>, key: string, bits: number): string {
  const text = String(raw[key]);
  if (!/^(0|[1-9]\d*)$/.test(text)) throw new Error(`On-chain ${key} is missing or invalid.`);
  const value = BigInt(text);
  if (value >= 1n << BigInt(bits)) throw new Error(`On-chain ${key} is outside u${bits}.`);
  return text;
}

function smallUnsigned(raw: Record<string, unknown>, key: string, bits: number): number {
  return Number(unsigned(raw, key, bits));
}

function boolean(raw: Record<string, unknown>, key: string): boolean {
  if (typeof raw[key] !== "boolean") throw new Error(`On-chain ${key} is missing or invalid.`);
  return raw[key];
}

function key(raw: Record<string, unknown>, field: string): PublicKey {
  if (!(raw[field] instanceof PublicKey)) throw new Error(`On-chain ${field} is missing or invalid.`);
  return raw[field];
}

function bytes32(raw: Record<string, unknown>, field: string): Uint8Array {
  const value = raw[field];
  if (!Array.isArray(value) && !(value instanceof Uint8Array)) throw new Error(`On-chain ${field} is missing or invalid.`);
  const bytes = Uint8Array.from(value as number[]);
  if (bytes.length !== 32) throw new Error(`On-chain ${field} must be 32 bytes.`);
  return bytes;
}

export function normalizeDecodedRound(raw: Record<string, unknown>) {
  return {
    vault: key(raw, "vault"),
    id: unsigned(raw, "id", 64),
    startSlot: unsigned(raw, "start_slot", 64),
    endSlot: unsigned(raw, "end_slot", 64),
    seedCommitment: bytes32(raw, "seed_commitment"),
    entropyHash: bytes32(raw, "entropy_hash"),
    revealedSeed: bytes32(raw, "revealed_seed"),
    crashBps: smallUnsigned(raw, "crash_bps", 32),
    entropyCaptured: boolean(raw, "entropy_captured"),
    state: smallUnsigned(raw, "state", 8),
  };
}

export function normalizeDecodedBet(raw: Record<string, unknown>) {
  return {
    round: key(raw, "round"),
    player: key(raw, "player"),
    nonce: unsigned(raw, "nonce", 64),
    stake: unsigned(raw, "stake", 64),
    maxCashoutBps: smallUnsigned(raw, "max_cashout_bps", 32),
    maxPayout: unsigned(raw, "max_payout", 64),
    requestedBps: smallUnsigned(raw, "requested_bps", 32),
    cashoutSlot: unsigned(raw, "cashout_slot", 64),
    payout: unsigned(raw, "payout", 64),
    settled: boolean(raw, "settled"),
  };
}

export function normalizeDecodedVault(raw: Record<string, unknown>) {
  return {
    totalShares: unsigned(raw, "total_shares", 64),
    unsettledStakes: unsigned(raw, "unsettled_stakes", 64),
    reservedPayout: unsigned(raw, "reserved_payout", 64),
    accruedFees: unsigned(raw, "accrued_fees", 64),
    operatorBond: unsigned(raw, "operator_bond", 64),
    active: boolean(raw, "active"),
  };
}
