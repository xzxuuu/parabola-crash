import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { BN, BorshAccountsCoder, type Idl } from "@coral-xyz/anchor";
import { PublicKey } from "@solana/web3.js";
import { normalizeDecodedBet, normalizeDecodedRound, normalizeDecodedVault } from "./decoded-accounts.ts";

const idl = JSON.parse(readFileSync(new URL("../../../../packages/idl/crash_bankroll.json", import.meta.url), "utf8")) as Idl;
const coder = new BorshAccountsCoder(idl);
const address = new PublicKey("11111111111111111111111111111111");
const zeroHash = Array(32).fill(0);

test("tracked IDL decodes Round snake_case fields into the verifier model", async () => {
  const account = await coder.encode("Round", {
    vault: address, id: new BN(0), start_slot: new BN(100), end_slot: new BN(120),
    seed_commitment: Array(32).fill(7), entropy_hash: Array(32).fill(8), revealed_seed: Array(32).fill(9),
    crash_bps: 12_345, total_stakes: new BN(0), reserved_payout: new BN(0),
    outstanding_bets: new BN(0), entropy_captured: true, state: 1, bump: 255,
  });
  const raw = coder.decode("Round", account) as Record<string, unknown>;
  assert.equal(raw.entropy_captured, true);
  assert.equal(raw.entropyCaptured, undefined);
  const round = normalizeDecodedRound(raw);
  assert.ok(round.vault.equals(address));
  assert.equal(round.id, "0");
  assert.equal(round.startSlot, "100");
  assert.equal(round.endSlot, "120");
  assert.equal(round.entropyCaptured, true);
  assert.equal(round.crashBps, 12_345);
  assert.equal(round.seedCommitment[0], 7);
  assert.equal(round.entropyHash[0], 8);
  assert.equal(round.revealedSeed[0], 9);
});

test("tracked IDL decodes Bet snake_case payout fields", async () => {
  const account = await coder.encode("Bet", {
    round: address, player: address, nonce: new BN(42), stake: new BN(100_000_000),
    max_cashout_bps: 20_000, max_payout: new BN(200_000_000), requested_bps: 12_345,
    cashout_slot: new BN(106), payout: new BN(123_450_000), settled: true, bump: 254,
  });
  const raw = coder.decode("Bet", account) as Record<string, unknown>;
  assert.equal(raw.requested_bps, 12_345);
  const bet = normalizeDecodedBet(raw);
  assert.equal(bet.nonce, "42");
  assert.equal(bet.maxCashoutBps, 20_000);
  assert.equal(bet.requestedBps, 12_345);
  assert.equal(bet.cashoutSlot, "106");
  assert.equal(bet.payout, "123450000");
  assert.equal(bet.settled, true);
});

test("tracked IDL decodes Vault snake_case exposure fields", async () => {
  const account = await coder.encode("Vault", {
    admin: address, operator: address, fee_recipient: address, next_seed_commitment: zeroHash,
    next_round_id: new BN(1), active_round_id: new BN(0), total_shares: new BN(2_000_000_000),
    unsettled_stakes: new BN(100_000_000), reserved_payout: new BN(200_000_000),
    operator_bond: new BN(500_000_000), accrued_fees: new BN(0), protocol_fee_bps: 25,
    active: false, paused: false, chain_requires_rotation: false, bump: 253,
  });
  const raw = coder.decode("Vault", account) as Record<string, unknown>;
  assert.equal(String(raw.unsettled_stakes), "100000000");
  const vault = normalizeDecodedVault(raw);
  assert.equal(vault.totalShares, "2000000000");
  assert.equal(vault.unsettledStakes, "100000000");
  assert.equal(vault.reservedPayout, "200000000");
  assert.equal(vault.operatorBond, "500000000");
  assert.equal(vault.active, false);
});
