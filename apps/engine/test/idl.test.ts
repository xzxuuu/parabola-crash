import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { assertOperatorCanFundRound, assertProgramDeployment, decodeBet, decodeExitGuard, decodePlayBet, decodeRound, decodeVault, DEFAULT_PROGRAM_ID, INITIALIZER_SEPARATE_RENT_PAYER, initializerHasSeparatePayer, MAX_BETS_PER_ROUND, OPERATOR_FEE_RESERVE_LAMPORTS, PLAY_BET_ACCOUNT_BYTES, quoteDepositShares, ROUND_ACCOUNT_BYTES, SETTLEMENT_FEE_BUFFER_MULTIPLIER, settlementPayoutLamports, validateProtocolFeeBps } from "../src/solana.ts";

const idl = JSON.parse(readFileSync(new URL("../../../packages/idl/crash_bankroll.json", import.meta.url), "utf8"));
const previewIdl = JSON.parse(readFileSync(new URL("../../../packages/idl/crash_bankroll.v2.preview.json", import.meta.url), "utf8"));
const shaDisc = (kind: string, name: string) =>
  [...createHash("sha256").update(`${kind}:${name}`).digest().subarray(0, 8)];

test("initializer account metas select V2 or governed ABI without guessing", () => {
  assert.equal(INITIALIZER_SEPARATE_RENT_PAYER, false);
  assert.equal(initializerHasSeparatePayer(idl), false);
  const governed = structuredClone(idl);
  for (const name of ["initialize_vault", "initialize_exit_guard"]) {
    const instruction = governed.instructions.find((item: { name: string }) => item.name === name);
    const admin = instruction.accounts.find((item: { name: string }) => item.name === "admin");
    delete admin.writable;
    instruction.accounts.splice(instruction.accounts.length - 1, 0,
      { name: "payer", writable: true, signer: true });
  }
  assert.equal(initializerHasSeparatePayer(governed), true);
  governed.instructions.find((item: { name: string }) => item.name === "initialize_exit_guard")
    .accounts.pop();
  assert.throws(() => initializerHasSeparatePayer(governed), /neither the deployed V2 nor reviewed governed layout/);
});

test("manual relayer instruction and account codec matches tracked Anchor IDL", () => {
  assert.equal(idl.address, DEFAULT_PROGRAM_ID);
  const expected: Record<string, string[]> = {
    initialize_vault: ["vault", "program_data", "admin", "system_program"],
    initialize_exit_guard: ["vault", "exit_guard", "admin", "system_program"],
    set_paused: ["vault", "admin"],
    open_round: ["vault", "exit_guard", "round", "operator", "system_program"],
    capture_entropy: ["round", "slot_hashes"],
    reveal_round: ["vault", "round"],
    cancel_round: ["vault", "round"],
    settle_bet: ["vault", "exit_guard", "round", "bet", "player"],
    refund_bet: ["vault", "exit_guard", "round", "bet", "player"],
  };
  for (const [name, accounts] of Object.entries(expected)) {
    const instruction = idl.instructions.find((item: { name: string }) => item.name === name);
    assert.ok(instruction, `${name} must exist`);
    assert.deepEqual(instruction.accounts.map((item: { name: string }) => item.name), accounts);
    assert.deepEqual(instruction.discriminator, shaDisc("global", name));
  }
  const vault = idl.types.find((item: { name: string }) => item.name === "Vault");
  assert.deepEqual(vault.type.fields.map((field: { name: string }) => field.name), [
    "admin", "operator", "fee_recipient", "next_seed_commitment", "next_round_id", "active_round_id",
    "total_shares", "unsettled_stakes", "reserved_payout", "operator_bond", "accrued_fees",
    "protocol_fee_bps", "active", "paused", "chain_requires_rotation", "bump",
  ]);
  const round = idl.types.find((item: { name: string }) => item.name === "Round");
  assert.deepEqual(round.type.fields.map((field: { name: string }) => field.name), [
    "vault", "id", "start_slot", "end_slot", "seed_commitment", "entropy_hash", "revealed_seed",
    "crash_bps", "total_stakes", "reserved_payout", "outstanding_bets", "entropy_captured", "state", "bump",
  ]);
  const bet = idl.types.find((item: { name: string }) => item.name === "Bet");
  assert.deepEqual(bet.type.fields.map((field: { name: string }) => field.name), [
    "round", "player", "nonce", "stake", "max_cashout_bps", "max_payout", "requested_bps",
    "cashout_slot", "payout", "settled", "bump",
  ]);
  const sizes: Record<string, number> = { pubkey: 32, u64: 8, u32: 4, bool: 1, u8: 1 };
  let settledOffset = 8;
  for (const field of bet.type.fields) {
    if (field.name === "settled") break;
    settledOffset += sizes[field.type as string];
  }
  assert.equal(settledOffset, 120);
  const exitGuard = idl.types.find((item: { name: string }) => item.name === "ExitGuard");
  assert.deepEqual(exitGuard.type.fields.map((field: { name: string }) => field.name), [
    "vault", "next_round_earliest_slot", "bump",
  ]);
  for (const name of ["Vault", "Round", "ExitGuard"]) {
    const account = idl.accounts.find((item: { name: string }) => item.name === name);
    assert.deepEqual(account.discriminator, shaDisc("account", name));
  }
});

test("V2 preview preserves deployed ABI and defines exact play settlement accounts", () => {
  for (const previous of idl.instructions as Array<{ name: string; discriminator: number[]; accounts: unknown[]; args: unknown[] }>) {
    const next = previewIdl.instructions.find((instruction: { name: string }) => instruction.name === previous.name);
    assert.ok(next, `V1 instruction ${previous.name} must remain available`);
    assert.deepEqual(next.discriminator, previous.discriminator);
    assert.deepEqual(next.accounts, previous.accounts);
    assert.deepEqual(next.args, previous.args);
  }
  for (const name of ["Vault", "Round", "Bet", "Position", "ExitGuard"]) {
    assert.deepEqual(previewIdl.types.find((item: { name: string }) => item.name === name)?.type,
      idl.types.find((item: { name: string }) => item.name === name)?.type,
      `${name} layout must remain compatible with deployed V1 accounts`);
  }
  const expected: Record<string, string[]> = {
    fund_and_authorize_play: ["play", "session", "owner", "system_program"],
    fund_play: ["play", "owner", "system_program"],
    authorize_play_session: ["play", "session", "owner", "system_program"],
    revoke_play_session: ["session", "owner"],
    withdraw_play: ["play", "owner"],
    place_play_bet: ["vault", "round", "play", "session", "play_bet", "delegate", "sponsor", "system_program"],
    request_play_cashout: ["round", "play_bet", "session", "authority", "sponsor"],
    settle_play_bet: ["vault", "exit_guard", "round", "play_bet", "play"],
    refund_play_bet: ["vault", "exit_guard", "round", "play_bet", "play"],
    close_play_bet: ["play_bet", "rent_payer"],
  };
  for (const [name, accountNames] of Object.entries(expected)) {
    const instruction = previewIdl.instructions.find((item: { name: string }) => item.name === name);
    assert.ok(instruction, `${name} must exist in V2`);
    assert.deepEqual(instruction.accounts.map((item: { name: string }) => item.name), accountNames);
    assert.deepEqual(instruction.discriminator, shaDisc("global", name));
  }
  const playBet = previewIdl.types.find((item: { name: string }) => item.name === "PlayBet");
  let settledOffset = 8;
  const sizes: Record<string, number> = { pubkey: 32, u64: 8, u32: 4, bool: 1, u8: 1 };
  for (const field of playBet.type.fields as Array<{ name: string; type: string }>) {
    if (field.name === "settled") break;
    settledOffset += sizes[field.type];
  }
  assert.equal(settledOffset, 184, "V2 unsettled scan offset must match the generated account layout");
  assert.equal(previewIdl.events.find((event: { name: string }) => event.name === "PlayFunded")?.name, "PlayFunded");
});

test("relayer decodes known synthetic Borsh account buffers", () => {
  const vault = Buffer.concat([
    Buffer.from(shaDisc("account", "Vault")),
    Buffer.alloc(32, 1), Buffer.alloc(32, 2), Buffer.alloc(32, 3), Buffer.alloc(32, 4),
    le64(9n), le64(8n), le64(7n), le64(6n), le64(5n), le64(4n), le64(3n),
    Buffer.from([0x64, 0x00, 1, 0, 1, 254]),
  ]);
  const decodedVault = decodeVault(vault);
  assert.equal(decodedVault.nextSeedCommitment, "04".repeat(32));
  assert.equal(decodedVault.nextRoundId, 9n);
  assert.equal(decodedVault.protocolFeeBps, 100);
  assert.equal(decodedVault.active, true);
  assert.equal(decodedVault.paused, false);
  assert.equal(decodedVault.chainRequiresRotation, true);

  const guard = Buffer.concat([
    Buffer.from(shaDisc("account", "ExitGuard")), Buffer.alloc(32, 1), le64(123n), Buffer.from([252]),
  ]);
  const decodedGuard = decodeExitGuard(guard);
  assert.equal(decodedGuard.vault.toBuffer().toString("hex"), "01".repeat(32));
  assert.equal(decodedGuard.nextRoundEarliestSlot, 123n);
  assert.equal(decodedGuard.bump, 252);
  assert.throws(() => decodeExitGuard(guard.subarray(0, 48)), /length/);

  const round = Buffer.concat([
    Buffer.from(shaDisc("account", "Round")),
    Buffer.alloc(32, 1), le64(9n), le64(100n), le64(200n),
    Buffer.alloc(32, 4), Buffer.alloc(32, 5), Buffer.alloc(32, 6),
    Buffer.from([0x48, 0x61, 0, 0]), le64(7n), le64(8n), le64(9n), Buffer.from([1, 1, 253]),
  ]);
  assert.equal(round.length, ROUND_ACCOUNT_BYTES, "round rent space matches the tracked account layout");
  const decodedRound = decodeRound(round);
  assert.equal(decodedRound.seedCommitment, "04".repeat(32));
  assert.equal(decodedRound.entropyHash, "05".repeat(32));
  assert.equal(decodedRound.revealedSeed, "06".repeat(32));
  assert.equal(decodedRound.crashBps, 24_904);
  assert.equal(decodedRound.state, 1);

  const bet = Buffer.concat([
    Buffer.from(shaDisc("account", "Bet")), Buffer.alloc(32, 1), Buffer.alloc(32, 2),
    le64(3n), le64(4n), Buffer.from([0x44, 0x27, 0, 0]), le64(5n),
    Buffer.from([0x45, 0x27, 0, 0]), le64(6n), le64(7n), Buffer.from([0, 250]),
  ]);
  const decodedBet = decodeBet(bet);
  assert.equal(decodedBet.nonce, 3n);
  assert.equal(decodedBet.requestedBps, 10_053);
  assert.equal(decodedBet.settled, false);

  const playBet = Buffer.concat([
    Buffer.from(shaDisc("account", "PlayBet")),
    Buffer.alloc(32, 1), Buffer.alloc(32, 2), Buffer.alloc(32, 3), Buffer.alloc(32, 4),
    le64(5n), Buffer.from([0x45, 0x27, 0, 0]), le64(6n),
    Buffer.from([0x46, 0x27, 0, 0]), le64(7n), le64(8n), le64(9n), Buffer.from([0, 249]),
  ]);
  assert.equal(playBet.length, PLAY_BET_ACCOUNT_BYTES, "play bet scan size matches the Anchor account");
  const decodedPlayBet = decodePlayBet(playBet);
  assert.equal(decodedPlayBet.rentPayer.toBuffer().toString("hex"), "04".repeat(32));
  assert.equal(decodedPlayBet.stake, 5n);
  assert.equal(decodedPlayBet.requestedBps, 10_054);
  assert.equal(decodedPlayBet.settledSlot, 9n);
  assert.equal(decodedPlayBet.settled, false);
  assert.throws(() => decodePlayBet(playBet.subarray(0, -1)), /length/);
});

function le64(value: bigint) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(value);
  return bytes;
}

test("setup fee cannot exceed the contract's 50 bps cap", () => {
  assert.equal(validateProtocolFeeBps(25), 25);
  assert.equal(validateProtocolFeeBps(50), 50);
  assert.throws(() => validateProtocolFeeBps(51), /0\.\.50/);
});

test("public fixture program ID is rejected outside loopback RPC", () => {
  assert.doesNotThrow(() => assertProgramDeployment("http://127.0.0.1:8899", DEFAULT_PROGRAM_ID));
  assert.throws(() => assertProgramDeployment("https://api.devnet.solana.com", DEFAULT_PROGRAM_ID), /fixture program ID/);
  assert.doesNotThrow(() => assertProgramDeployment("https://api.devnet.solana.com", "11111111111111111111111111111111"));
});

test("operator must cover round rent and every possible single-bet settlement before opening", () => {
  const rent = 1_620_520;
  const fee = 5_000;
  const settlementFee = 5_000;
  const required = rent + fee + OPERATOR_FEE_RESERVE_LAMPORTS +
    settlementFee * MAX_BETS_PER_ROUND * SETTLEMENT_FEE_BUFFER_MULTIPLIER;
  assert.equal(required, 43_585_520);
  assert.doesNotThrow(() => assertOperatorCanFundRound(required, rent, fee, settlementFee, "operator-test"));
  assert.throws(() => assertOperatorCanFundRound(required - 1, rent, fee, settlementFee, "operator-test"),
    /Operator fee payer operator-test needs at least .* Top up the operator wallet/);
  assert.throws(() => assertOperatorCanFundRound(required, rent, -1, settlementFee, "operator-test"),
    /invalid operator transaction fee quote/);
  assert.throws(() => assertOperatorCanFundRound(required, rent, fee, -1, "operator-test"),
    /invalid operator settlement transaction fee quote/);
});

test("V3 settlement receipt amount matches the contract's integer payout rule", () => {
  assert.equal(settlementPayoutLamports(10_000_001n, 12_345, 12_345), 12_345_001n);
  assert.equal(settlementPayoutLamports(10_000_001n, 12_346, 12_345), 0n);
  assert.equal(settlementPayoutLamports(10_000_001n, 0, 12_345), 0n);
  assert.throws(() => settlementPayoutLamports(1n, 10_000, 9_999), /invalid settlement/);
});

test("bootstrap stake minimum shares follows the upgraded vault's virtual-unit quote", () => {
  assert.equal(quoteDepositShares(1_000n, 0n, 0n), 1_000n);
  assert.equal(quoteDepositShares(1_000n, 0n, 99n), 10n, "a donated empty vault cannot mint at the old 1:1 rate");
  assert.equal(quoteDepositShares(1_000n, 9n, 999n), 10n);
  assert.throws(() => quoteDepositShares(1n, 0n, 999n), /no usable shares/);
});
