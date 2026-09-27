import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  Keypair, PublicKey, SystemProgram,
  type AccountInfo, type ParsedTransactionWithMeta,
} from "@solana/web3.js";
import { SolanaReferralCampaignVerifier, assertIndependentReferralRpc,
  type CampaignChainReader } from "../src/referral-campaign-chain.ts";
import { campaignIdHash, campaignPolicyHash, type CampaignPolicy } from "../src/referral-campaign.ts";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const WALLET_PLACE = "2".repeat(88);
const WALLET_SETTLE = "3".repeat(88);
const PLAY_PLACE = "4".repeat(88);
const PLAY_SETTLE = "5".repeat(88);
const FEE_SIG = "6".repeat(88);
const FUND_SIG = "7".repeat(88);
const PAYOUT_SIG = "8".repeat(88);

function base58(bytes: Buffer): string {
  let number = BigInt("0x" + bytes.toString("hex"));
  let encoded = "";
  while (number > 0n) { encoded = ALPHABET[Number(number % 58n)] + encoded; number /= 58n; }
  const zeros = bytes.findIndex((byte) => byte !== 0);
  return "1".repeat(zeros < 0 ? bytes.length : zeros) + encoded;
}

function disc(name: string): Buffer {
  return createHash("sha256").update(name).digest().subarray(0, 8);
}

function eventLogs(program: PublicKey, event: Buffer): string[] {
  return [
    "Program " + program.toBase58() + " invoke [1]",
    "Program data: " + event.toString("base64"),
    "Program " + program.toBase58() + " success",
  ];
}

function setup() {
  const owner = Keypair.generate().publicKey;
  const delegate = Keypair.generate().publicKey;
  const sponsor = Keypair.generate().publicKey;
  const program = Keypair.generate().publicKey;
  const referrer = Keypair.generate().publicKey;
  const [treasury, escrowBump] = PublicKey.findProgramAddressSync(
    [Buffer.from("referral_escrow"), campaignIdHash("devnet-volume")], program);
  const feeRecipient = Keypair.generate().publicKey;
  const payer = Keypair.generate().publicKey;
  const [vault] = PublicKey.findProgramAddressSync([Buffer.from("vault")], program);
  const [exitGuard] = PublicKey.findProgramAddressSync([Buffer.from("exit_guard"), vault.toBuffer()], program);
  const roundId = 7n;
  const roundBytes = Buffer.alloc(8);
  roundBytes.writeBigUInt64LE(roundId);
  const [round] = PublicKey.findProgramAddressSync([Buffer.from("round"), roundBytes], program);
  const [play] = PublicKey.findProgramAddressSync([Buffer.from("play"), owner.toBuffer()], program);
  const [binding, bindingBump] = PublicKey.findProgramAddressSync(
    [Buffer.from("referral_binding"), owner.toBuffer()], program);
  const [session] = PublicKey.findProgramAddressSync([Buffer.from("play_session"), owner.toBuffer()], program);
  const nonce = 3n;
  const nonceBytes = Buffer.alloc(8);
  nonceBytes.writeBigUInt64LE(nonce);
  const [walletBet] = PublicKey.findProgramAddressSync(
    [Buffer.from("bet"), round.toBuffer(), owner.toBuffer(), nonceBytes], program);
  const [playBet] = PublicKey.findProgramAddressSync(
    [Buffer.from("play_bet"), round.toBuffer(), owner.toBuffer()], program);
  const policy: CampaignPolicy = {
    id: "devnet-volume", network: "devnet", playerProgramId: program.toBase58(),
    houseVaultAddress: vault.toBase58(), promotionTreasuryAddress: treasury.toBase58(),
    promotionFunderAddress: feeRecipient.toBase58(), startsAtSlot: 101n, epochLengthSlots: 20n,
    volumeCommissionBps: 1, feeAllocationBps: 2000,
    perPlayerCapLamports: 1_000_000n, minAwardLamports: 10n,
    maxEpochAwardLamports: 2_000_000n, budgetCapLamports: 3_000_000n,
  };
  const walletPlaceData = Buffer.alloc(28);
  disc("global:place_bet").copy(walletPlaceData);
  walletPlaceData.writeBigUInt64LE(nonce, 8);
  walletPlaceData.writeBigUInt64LE(1_000_000n, 16);
  walletPlaceData.writeUInt32LE(20_000, 24);
  const walletPlaced = Buffer.alloc(68);
  disc("event:BetPlaced").copy(walletPlaced);
  walletPlaced.writeBigUInt64LE(roundId, 8);
  owner.toBuffer().copy(walletPlaced, 16);
  walletPlaced.writeBigUInt64LE(nonce, 48);
  walletPlaced.writeBigUInt64LE(1_000_000n, 56);
  walletPlaced.writeUInt32LE(20_000, 64);
  const walletPlaceTx = {
    slot: 102, meta: { err: null, logMessages: eventLogs(program, walletPlaced) },
    transaction: { signatures: [WALLET_PLACE], message: {
      accountKeys: [{ pubkey: owner, signer: true, writable: true }],
      instructions: [{ programId: program, accounts: [vault, round, walletBet, owner, SystemProgram.programId],
        data: base58(walletPlaceData) }],
    } },
  } as unknown as ParsedTransactionWithMeta;
  const walletSettled = Buffer.alloc(68);
  disc("event:BetSettled").copy(walletSettled);
  walletSettled.writeBigUInt64LE(roundId, 8);
  owner.toBuffer().copy(walletSettled, 16);
  walletSettled.writeBigUInt64LE(nonce, 48);
  walletSettled.writeBigUInt64LE(0n, 56);
  walletSettled.writeUInt32LE(18_000, 64);
  const walletSettleTx = {
    slot: 110, meta: { err: null, innerInstructions: [], logMessages: eventLogs(program, walletSettled) },
    transaction: { signatures: [WALLET_SETTLE], message: {
      accountKeys: [{ pubkey: payer, signer: true, writable: true }],
      instructions: [{ programId: program, accounts: [vault, exitGuard, round, walletBet, owner],
        data: base58(disc("global:settle_bet")) }],
    } },
  } as unknown as ParsedTransactionWithMeta;
  const playPlaceData = Buffer.alloc(20);
  disc("global:place_play_bet").copy(playPlaceData);
  playPlaceData.writeBigUInt64LE(1_000_000n, 8);
  playPlaceData.writeUInt32LE(20_000, 16);
  const playPlaced = Buffer.alloc(92);
  disc("event:PlayBetPlaced").copy(playPlaced);
  playPlaced.writeBigUInt64LE(roundId, 8);
  owner.toBuffer().copy(playPlaced, 16);
  delegate.toBuffer().copy(playPlaced, 48);
  playPlaced.writeBigUInt64LE(1_000_000n, 80);
  playPlaced.writeUInt32LE(20_000, 88);
  const playPlaceTx = {
    slot: 103, meta: { err: null, logMessages: eventLogs(program, playPlaced) },
    transaction: { signatures: [PLAY_PLACE], message: {
      accountKeys: [
        { pubkey: sponsor, signer: true, writable: true },
        { pubkey: delegate, signer: true, writable: false },
      ],
      instructions: [{ programId: program,
        accounts: [vault, round, play, session, playBet, delegate, sponsor, SystemProgram.programId],
        data: base58(playPlaceData) }],
    } },
  } as unknown as ParsedTransactionWithMeta;
  const playSettled = Buffer.alloc(60);
  disc("event:PlayBetSettled").copy(playSettled);
  playSettled.writeBigUInt64LE(roundId, 8);
  owner.toBuffer().copy(playSettled, 16);
  playSettled.writeBigUInt64LE(1_200_000n, 48);
  playSettled.writeUInt32LE(18_000, 56);
  const playSettleTx = {
    slot: 111, meta: { err: null, innerInstructions: [], logMessages: eventLogs(program, playSettled) },
    transaction: { signatures: [PLAY_SETTLE], message: {
      accountKeys: [{ pubkey: payer, signer: true, writable: true }],
      instructions: [{ programId: program, accounts: [vault, exitGuard, round, playBet, play],
        data: base58(disc("global:settle_play_bet")) }],
    } },
  } as unknown as ParsedTransactionWithMeta;
  const roundData = Buffer.alloc(191);
  disc("account:Round").copy(roundData);
  vault.toBuffer().copy(roundData, 8);
  roundData.writeBigUInt64LE(roundId, 40);
  roundData.writeUInt32LE(18_000, 160);
  roundData[189] = 1;
  const roundAccount: AccountInfo<Buffer> = {
    executable: false, lamports: 10_000_000, owner: program, rentEpoch: 0, data: roundData,
  };
  const vaultData = Buffer.alloc(198);
  disc("account:Vault").copy(vaultData);
  feeRecipient.toBuffer().copy(vaultData, 72);
  vaultData.writeUInt16LE(50, 192);
  const vaultAccount: AccountInfo<Buffer> = {
    executable: false, lamports: 10_000_000, owner: program, rentEpoch: 0, data: vaultData,
  };
  const escrowData = Buffer.alloc(266);
  disc("account:ReferralEscrow").copy(escrowData);
  vault.toBuffer().copy(escrowData, 8);
  SystemProgram.programId.toBuffer().copy(escrowData, 40); // zeroed test Vault admin
  feeRecipient.toBuffer().copy(escrowData, 72);
  campaignIdHash(policy.id).copy(escrowData, 104);
  campaignPolicyHash(policy).copy(escrowData, 136);
  escrowData.writeBigUInt64LE(policy.startsAtSlot, 168);
  escrowData.writeBigUInt64LE(policy.epochLengthSlots, 176);
  escrowData.writeBigUInt64LE(policy.perPlayerCapLamports, 184);
  escrowData.writeBigUInt64LE(policy.minAwardLamports, 192);
  escrowData.writeBigUInt64LE(policy.maxEpochAwardLamports, 200);
  escrowData.writeBigUInt64LE(policy.budgetCapLamports, 208);
  escrowData.writeBigUInt64LE(1n, 216);
  escrowData.writeBigUInt64LE(1_000_000n, 224);
  escrowData.writeBigUInt64LE(1_000_000n, 232);
  escrowData[264] = 1;
  escrowData[265] = escrowBump;
  const escrowAccount: AccountInfo<Buffer> = {
    executable: false, lamports: 2_000_000, owner: program, rentEpoch: 0, data: escrowData,
  };
  const bindingData = Buffer.alloc(81);
  disc("account:ReferralBinding").copy(bindingData);
  owner.toBuffer().copy(bindingData, 8);
  referrer.toBuffer().copy(bindingData, 40);
  bindingData.writeBigUInt64LE(100n, 72);
  bindingData[80] = bindingBump;
  const bindingAccount: AccountInfo<Buffer> = {
    executable: false, lamports: 1_000_000, owner: program, rentEpoch: 0, data: bindingData,
  };
  const feeData = Buffer.alloc(16);
  disc("global:collect_fees").copy(feeData);
  feeData.writeBigUInt64LE(5_000n, 8);
  const feeTx = {
    slot: 115, meta: { err: null, fee: 5_000, innerInstructions: [],
      logMessages: ["Program " + program.toBase58() + " invoke [1]", "Program " + program.toBase58() + " success"],
      preBalances: [100_000, 1_000_000, 0],
      postBalances: [95_000, 995_000, 5_000] },
    transaction: { signatures: [FEE_SIG], message: {
      accountKeys: [
        { pubkey: payer, signer: true, writable: true },
        { pubkey: vault, signer: false, writable: true },
        { pubkey: feeRecipient, signer: false, writable: true },
      ],
      instructions: [{ programId: program, accounts: [vault, feeRecipient], data: base58(feeData) }],
    } },
  } as unknown as ParsedTransactionWithMeta;
  const fundData = Buffer.alloc(16);
  disc("global:fund_referral_escrow").copy(fundData);
  fundData.writeBigUInt64LE(1_000_000n, 8);
  const fundTx = {
    slot: 101, meta: { err: null, fee: 5_000,
      preBalances: [2_000_000, 500_000, 0], postBalances: [995_000, 1_500_000, 0] },
    transaction: { signatures: [FUND_SIG], message: {
      accountKeys: [
        { pubkey: feeRecipient, signer: true, writable: true },
        { pubkey: treasury, signer: false, writable: true },
        { pubkey: SystemProgram.programId, signer: false, writable: false },
      ],
      instructions: [{ programId: program, accounts: [treasury, feeRecipient, SystemProgram.programId],
        data: base58(fundData) }],
    } },
  } as unknown as ParsedTransactionWithMeta;
  const epochBytes = Buffer.alloc(8);
  epochBytes.writeBigUInt64LE(0n);
  const [epochPda, epochBump] = PublicKey.findProgramAddressSync(
    [Buffer.from("referral_epoch"), treasury.toBuffer(), epochBytes], program);
  const epochData = Buffer.alloc(105);
  disc("account:ReferralEpoch").copy(epochData);
  treasury.toBuffer().copy(epochData, 8);
  epochData.writeBigUInt64LE(0n, 40);
  epochData.writeBigUInt64LE(120n, 48);
  Buffer.alloc(32, 0xaa).copy(epochData, 56);
  epochData.writeBigUInt64LE(200_000n, 88);
  epochData.writeBigUInt64LE(100_000n, 96);
  epochData[104] = epochBump;
  const epochAccount: AccountInfo<Buffer> = {
    executable: false, lamports: 1_000_000, owner: program, rentEpoch: 0, data: epochData,
  };
  const [award, awardBump] = PublicKey.findProgramAddressSync(
    [Buffer.from("referral_award"), treasury.toBuffer(), epochBytes, owner.toBuffer()], program);
  const awardData = Buffer.alloc(170);
  disc("account:ReferralAward").copy(awardData);
  treasury.toBuffer().copy(awardData, 8);
  awardData.writeBigUInt64LE(0n, 40);
  owner.toBuffer().copy(awardData, 48);
  referrer.toBuffer().copy(awardData, 80);
  awardData.writeBigUInt64LE(1_000_000n, 112);
  awardData.writeBigUInt64LE(100_000n, 120);
  createHash("sha256").update("PARABOLA_REFERRAL_AWARD_V1", "ascii")
    .update(campaignIdHash(policy.id)).update(campaignPolicyHash(policy))
    .update(epochBytes).update(owner.toBuffer()).update(referrer.toBuffer())
    .update(awardData.subarray(112, 128)).update(epochData.subarray(56, 88))
    .digest().copy(awardData, 128);
  awardData[160] = 1;
  awardData.writeBigUInt64LE(130n, 161);
  awardData[169] = awardBump;
  const awardAccount: AccountInfo<Buffer> = {
    executable: false, lamports: 2_000_000, owner: program, rentEpoch: 0, data: awardData,
  };
  const payoutTx = {
    slot: 130, meta: { err: null, fee: 5_000,
      logMessages: ["Program " + program.toBase58() + " invoke [1]", "Program " + program.toBase58() + " success"],
      preBalances: [100_000, 2_000_000, 2_000_000, 0],
      postBalances: [95_000, 1_900_000, 2_000_000, 100_000] },
    transaction: { signatures: [PAYOUT_SIG], message: {
      accountKeys: [
        { pubkey: payer, signer: true, writable: true },
        { pubkey: treasury, signer: false, writable: true },
        { pubkey: award, signer: false, writable: true },
        { pubkey: referrer, signer: false, writable: true },
      ],
      instructions: [{ programId: program, accounts: [treasury, award, referrer],
        data: base58(disc("global:claim_referral_award")) }],
    } },
  } as unknown as ParsedTransactionWithMeta;
  const txs = new Map([
    [WALLET_PLACE, walletPlaceTx], [WALLET_SETTLE, walletSettleTx],
    [PLAY_PLACE, playPlaceTx], [PLAY_SETTLE, playSettleTx],
    [FEE_SIG, feeTx], [FUND_SIG, fundTx], [PAYOUT_SIG, payoutTx],
  ]);
  const reads: string[] = [];
  const reader: CampaignChainReader = {
    async getSlot() { return 130; },
    async getParsedTransaction(signature, options) {
      assert.equal(options.maxSupportedTransactionVersion, 1,
        "finalized campaign receipts must accept current versioned transactions");
      reads.push(options.commitment);
      return txs.get(signature) ?? null;
    },
    async getAccountInfoAndContext(address, commitment) {
      reads.push(commitment);
      return { context: { slot: 130 }, value: address.equals(round) ? roundAccount
        : address.equals(vault) ? vaultAccount : address.equals(binding) ? bindingAccount
          : address.equals(award) ? awardAccount : address.equals(treasury) ? escrowAccount
            : address.equals(epochPda) ? epochAccount : null };
    },
  };
  return { owner, delegate, sponsor, program, referrer, treasury, feeRecipient, payer, vault, round,
    walletBet, playBet, policy, walletPlaceTx, walletSettleTx, playPlaceTx, playSettleTx, feeTx,
    fundTx, payoutTx, roundAccount, vaultAccount, binding, bindingAccount,
    award, awardAccount, escrowAccount, epochAccount, reader, reads };
}

function setupV3() {
  const f = setup();
  const [play, playBump] = PublicKey.findProgramAddressSync(
    [Buffer.from("play"), f.owner.toBuffer()], f.program);
  const playData = Buffer.alloc(81);
  disc("account:PlayAccount").copy(playData);
  f.owner.toBuffer().copy(playData, 8);
  playData[80] = playBump;
  const playAccount: AccountInfo<Buffer> = {
    executable: false, lamports: 10_000_000, owner: f.program, rentEpoch: 0, data: playData,
  };
  const originalRead = f.reader.getAccountInfoAndContext.bind(f.reader);
  f.reader.getAccountInfoAndContext = async (address, commitment) =>
    address.equals(play) ? { context: { slot: 130 }, value: playAccount } : originalRead(address, commitment);
  f.roundAccount.data[190] = PublicKey.findProgramAddressSync(
    [Buffer.from("round"), f.roundAccount.data.subarray(40, 48)], f.program)[1];
  f.roundAccount.data.writeBigUInt64LE(105n, 48);
  f.roundAccount.data.writeBigUInt64LE(109n, 56);
  const walletPlace = f.walletPlaceTx.transaction.message.instructions[0] as unknown as { data: string };
  const walletPlaceData = Buffer.alloc(28);
  disc("global:place_bet").copy(walletPlaceData);
  walletPlaceData.writeBigUInt64LE(3n, 8);
  walletPlaceData.writeBigUInt64LE(10_000_000n, 16);
  walletPlaceData.writeUInt32LE(10_103, 24);
  walletPlace.data = base58(walletPlaceData);
  const playPlace = f.playPlaceTx.transaction.message.instructions[0] as unknown as { data: string };
  const playPlaceData = Buffer.alloc(20);
  disc("global:place_play_bet").copy(playPlaceData);
  playPlaceData.writeBigUInt64LE(10_000_000n, 8);
  playPlaceData.writeUInt32LE(10_103, 16);
  playPlace.data = base58(playPlaceData);
  const walletSettle = Buffer.alloc(16);
  disc("global:settle_bet").copy(walletSettle);
  (f.walletSettleTx.transaction.message.instructions[0] as unknown as { data: string }).data = base58(walletSettle);
  const playSettle = Buffer.alloc(16);
  disc("global:settle_play_bet").copy(playSettle);
  playSettle.writeBigUInt64LE(10_103_000n, 8);
  (f.playSettleTx.transaction.message.instructions[0] as unknown as { data: string }).data = base58(playSettle);
  for (const tx of [f.walletPlaceTx, f.walletSettleTx, f.playPlaceTx, f.playSettleTx, f.feeTx]) {
    tx.meta!.logMessages = null;
    tx.meta!.innerInstructions = null;
  }
  return { ...f, play, playAccount };
}

function setupV3WalletEpoch() {
  const f = setupV3();
  f.reader.getSlot = async () => 130;
  f.reader.getFirstAvailableBlock = async () => 100;
  f.reader.getBlocks = async (start) => start > 120 ? [121] : [110];
  f.reader.getParsedBlock = async (slot) => ({ blockhash: f.program.toBase58(),
    parentSlot: slot === 110 ? 100 : 110,
    transactions: slot === 110 ? [{ transaction: f.walletSettleTx.transaction, meta: f.walletSettleTx.meta }] : [],
  });
  return { f, auditReader: { ...f.reader } as CampaignChainReader };
}

function historySignature(index: number): string {
  const bytes = Buffer.alloc(64);
  bytes.writeUInt32LE(index + 1, 60);
  return base58(bytes);
}

function failedHistoryPage(page: number, slot: number): Array<{
  signature: string; slot: number; err: unknown | null;
}> {
  return Array.from({ length: 1000 }, (_, index) => ({
    signature: historySignature(page * 1000 + index), slot, err: { InstructionError: [0, "InvalidArgument"] },
  }));
}

test("volume proof discriminators match the checked-in V2 IDL", () => {
  const idl = JSON.parse(readFileSync(new URL("../../../packages/idl/crash_bankroll.json", import.meta.url), "utf8"));
  for (const name of ["place_bet", "place_play_bet", "settle_bet", "settle_play_bet", "collect_fees"]) {
    assert.deepEqual(idl.instructions.find((item: { name: string }) => item.name === name).discriminator,
      [...disc("global:" + name)]);
  }
  for (const name of ["BetPlaced", "PlayBetPlaced", "BetSettled", "PlayBetSettled"]) {
    assert.deepEqual(idl.events.find((item: { name: string }) => item.name === name).discriminator,
      [...disc("event:" + name)]);
  }
});

test("campaign audit RPC must be a distinct finalized provider endpoint", () => {
  assert.throws(() => assertIndependentReferralRpc(
    "https://same.example/rpc?key=one", "https://same.example/rpc?key=two", "devnet"), /independent endpoint/);
  assert.throws(() => assertIndependentReferralRpc(
    "https://primary.example", "http://audit.example", "devnet"), /independent endpoint/);
  assert.doesNotThrow(() => assertIndependentReferralRpc(
    "https://primary.example", "https://audit.example", "devnet"));
  assert.throws(() => assertIndependentReferralRpc(
    "http://127.0.0.1:8899/a", "http://127.0.0.1:8899/b", "localnet"), /independent endpoint/);
  assert.doesNotThrow(() => assertIndependentReferralRpc(
    "http://127.0.0.1:8899", "http://127.0.0.1:8898", "localnet"));
});

test("finalized wallet and Play bet placement plus revealed settlement produce real volume proofs", async () => {
  const f = setup();
  const verifier = new SolanaReferralCampaignVerifier(f.reader, f.policy);
  const wallet = await verifier.verifySettledWager(WALLET_PLACE, WALLET_SETTLE);
  assert.deepEqual(wallet, {
    network: "devnet", programId: f.program.toBase58(), betKind: "wallet", betAddress: f.walletBet.toBase58(),
    roundAddress: f.round.toBase58(), roundId: 7n, owner: f.owner.toBase58(),
    stakeLamports: 1_000_000n, payoutLamports: 0n,
    placementSignature: WALLET_PLACE, placementInstructionIndex: 0, placementSlot: 102n,
    settlementSignature: WALLET_SETTLE, settlementInstructionIndex: 0, settlementSlot: 110n,
  });
  const play = await verifier.verifySettledWager(PLAY_PLACE, PLAY_SETTLE);
  assert.equal(play?.betKind, "play");
  assert.equal(play?.stakeLamports, 1_000_000n);
  assert.equal(play?.payoutLamports, 1_200_000n);
  assert.ok(f.reads.every((commitment) => commitment === "finalized"));
});

test("V3 proves closed wallet and Play bets from top-level signed data without RPC logs", async () => {
  const f = setupV3();
  assert.equal(await new SolanaReferralCampaignVerifier(f.reader, f.policy)
    .verifySettledWager(WALLET_PLACE, WALLET_SETTLE), null,
  "the V3 proof path requires explicit reviewed deployment selection");
  const verifier = new SolanaReferralCampaignVerifier(f.reader, f.policy, null, "v3-direct");
  const wallet = await verifier.verifySettledWager(WALLET_PLACE, WALLET_SETTLE);
  assert.equal(wallet?.betAddress, f.walletBet.toBase58());
  assert.equal(wallet?.stakeLamports, 10_000_000n);
  assert.equal(wallet?.payoutLamports, 0n);
  const play = await verifier.verifySettledWager(PLAY_PLACE, PLAY_SETTLE);
  assert.equal(play?.betAddress, f.playBet.toBase58());
  assert.equal(play?.owner, f.owner.toBase58());
  assert.equal(play?.stakeLamports, 10_000_000n);
  assert.equal(play?.payoutLamports, 10_103_000n);
  assert.ok(f.reads.every((commitment) => commitment === "finalized"));
});

test("V3 fails closed on a missing PlayAccount, forged owner, malformed payout, or inner-only settlement", async () => {
  const f = setupV3();
  const verifier = new SolanaReferralCampaignVerifier(f.reader, f.policy, null, "v3-direct");
  const originalRead = f.reader.getAccountInfoAndContext.bind(f.reader);
  f.reader.getAccountInfoAndContext = async (address, commitment) => address.equals(f.play)
    ? { context: { slot: 130 }, value: null } : originalRead(address, commitment);
  assert.equal(await verifier.verifySettledWager(PLAY_PLACE, PLAY_SETTLE), null);
  f.reader.getAccountInfoAndContext = originalRead;
  f.playAccount.data[8] ^= 1;
  assert.equal(await verifier.verifySettledWager(PLAY_PLACE, PLAY_SETTLE), null);
  f.playAccount.data[8] ^= 1;
  f.playAccount.executable = true;
  assert.equal(await verifier.verifySettledWager(PLAY_PLACE, PLAY_SETTLE), null,
    "the persistent owner proof must be a data account");
  f.playAccount.executable = false;
  f.roundAccount.data.writeBigUInt64LE(103n, 48);
  assert.equal(await verifier.verifySettledWager(PLAY_PLACE, PLAY_SETTLE), null,
    "the placement slot must precede the signed round's flight");
  f.roundAccount.data.writeBigUInt64LE(105n, 48);
  f.roundAccount.data.writeBigUInt64LE(111n, 56);
  assert.equal(await verifier.verifySettledWager(PLAY_PLACE, PLAY_SETTLE), null,
    "the settlement slot must follow the flight end");
  f.roundAccount.data.writeBigUInt64LE(109n, 56);
  const playInstruction = f.playSettleTx.transaction.message.instructions[0] as unknown as { data: string };
  const valid = playInstruction.data;
  playInstruction.data = base58(disc("global:settle_play_bet"));
  assert.equal(await verifier.verifySettledWager(PLAY_PLACE, PLAY_SETTLE), null);
  playInstruction.data = valid;
  const inflated = Buffer.alloc(16);
  disc("global:settle_play_bet").copy(inflated);
  inflated.writeBigUInt64LE(21_000_000n, 8);
  playInstruction.data = base58(inflated);
  assert.equal(await verifier.verifySettledWager(PLAY_PLACE, PLAY_SETTLE), null,
    "a claimed payout cannot exceed the wager's signed maximum");
  playInstruction.data = valid;
  const only = f.playSettleTx.transaction.message.instructions[0];
  f.playSettleTx.transaction.message.instructions = [{ programId: f.payer, accounts: [],
    data: base58(Buffer.from([1])) }] as typeof f.playSettleTx.transaction.message.instructions;
  f.playSettleTx.meta!.innerInstructions = [{ index: 0, instructions: [only] }];
  assert.equal(await verifier.verifySettledWager(PLAY_PLACE, PLAY_SETTLE), null,
    "a caught CPI cannot be a V3 settlement receipt even if RPC lists an inner instruction");
});

test("V3 compares placement messages and immutable owner/round fields with the audit provider", async () => {
  const f = setupV3();
  const auditReader: CampaignChainReader = { ...f.reader };
  const verifier = new SolanaReferralCampaignVerifier(f.reader, f.policy, auditReader, "v3-direct");
  assert.equal((await verifier.verifySettledWager(PLAY_PLACE, PLAY_SETTLE))?.owner, f.owner.toBase58());

  const accountRead = auditReader.getAccountInfoAndContext.bind(auditReader);
  auditReader.getAccountInfoAndContext = async (address, commitment) => {
    const response = await accountRead(address, commitment);
    if (!address.equals(f.play) || !response.value) return response;
    const data = Buffer.from(response.value.data);
    data[8] ^= 1;
    return { ...response, value: { ...response.value, data } };
  };
  assert.equal(await verifier.verifySettledWager(PLAY_PLACE, PLAY_SETTLE), null,
    "a provider's conflicting PlayAccount owner cannot determine payable attribution");
  auditReader.getAccountInfoAndContext = accountRead;

  auditReader.getAccountInfoAndContext = async (address, commitment) => {
    const response = await accountRead(address, commitment);
    if (!address.equals(f.round) || !response.value) return response;
    const data = Buffer.from(response.value.data);
    data.writeBigUInt64LE(99n, 172); // reserved payout is mutable after each settlement
    return { ...response, value: { ...response.value, data } };
  };
  assert.equal((await verifier.verifySettledWager(PLAY_PLACE, PLAY_SETTLE))?.payoutLamports, 10_103_000n,
    "different finalized snapshots may have different mutable round counters");
  auditReader.getAccountInfoAndContext = async (address, commitment) => {
    const response = await accountRead(address, commitment);
    if (!address.equals(f.round) || !response.value) return response;
    const data = Buffer.from(response.value.data);
    data.writeUInt32LE(17_999, 160); // immutable revealed crash point
    return { ...response, value: { ...response.value, data } };
  };
  assert.equal(await verifier.verifySettledWager(PLAY_PLACE, PLAY_SETTLE), null);
  auditReader.getAccountInfoAndContext = accountRead;

  const transactionRead = auditReader.getParsedTransaction.bind(auditReader);
  auditReader.getParsedTransaction = async (signature, options) => {
    const tx = await transactionRead(signature, options);
    if (signature !== PLAY_PLACE || !tx) return tx;
    const data = Buffer.alloc(20);
    disc("global:place_play_bet").copy(data);
    data.writeBigUInt64LE(11_000_000n, 8);
    data.writeUInt32LE(10_103, 16);
    return { ...tx, transaction: { ...tx.transaction, message: { ...tx.transaction.message,
      instructions: [{ ...tx.transaction.message.instructions[0], data: base58(data) }],
    } } } as ParsedTransactionWithMeta;
  };
  assert.equal(await verifier.verifySettledWager(PLAY_PLACE, PLAY_SETTLE), null,
    "the two archival providers must agree on the signed placement amount");
});

test("V3 keeps wallet and Play receipts distinct when both instructions share each transaction", async () => {
  const f = setupV3();
  const placementSignature = "A".repeat(88);
  const settlementSignature = "B".repeat(88);
  const placement = {
    slot: 102, transaction: { signatures: [placementSignature], message: {
      accountKeys: [...f.walletPlaceTx.transaction.message.accountKeys,
        ...f.playPlaceTx.transaction.message.accountKeys],
      instructions: [...f.walletPlaceTx.transaction.message.instructions,
        ...f.playPlaceTx.transaction.message.instructions],
    } },
    meta: { err: null, logMessages: null, innerInstructions: null },
  } as unknown as ParsedTransactionWithMeta;
  const settlement = {
    slot: 110, transaction: { signatures: [settlementSignature], message: {
      accountKeys: f.walletSettleTx.transaction.message.accountKeys,
      instructions: [...f.walletSettleTx.transaction.message.instructions,
        ...f.playSettleTx.transaction.message.instructions],
    } },
    meta: { err: null, logMessages: null, innerInstructions: null },
  } as unknown as ParsedTransactionWithMeta;
  const original = f.reader.getParsedTransaction.bind(f.reader);
  f.reader.getParsedTransaction = async (signature, options) => signature === placementSignature ? placement
    : signature === settlementSignature ? settlement : original(signature, options);
  f.reader.getSlot = async () => 130;
  f.reader.getFirstAvailableBlock = async () => 100;
  f.reader.getBlocks = async (start) => start > 120 ? [121] : [110];
  f.reader.getParsedBlock = async (slot) => ({ blockhash: f.program.toBase58(),
    parentSlot: slot === 110 ? 100 : 110,
    transactions: slot === 110 ? [{ transaction: settlement.transaction, meta: settlement.meta }] : [],
  });
  f.reader.getSignaturesForAddress = async (address) =>
    address.equals(f.walletBet) || address.equals(f.playBet)
      ? [{ signature: settlementSignature, slot: 110, err: null },
        { signature: placementSignature, slot: 102, err: null }] : [];
  const verifier = new SolanaReferralCampaignVerifier(f.reader, f.policy, { ...f.reader }, "v3-direct");
  const wallet = await verifier.verifySettledWager(placementSignature, settlementSignature,
    f.walletBet.toBase58());
  const play = await verifier.verifySettledWager(placementSignature, settlementSignature,
    f.playBet.toBase58());
  assert.equal(wallet?.placementInstructionIndex, 0);
  assert.equal(wallet?.settlementInstructionIndex, 0);
  assert.equal(play?.placementInstructionIndex, 1);
  assert.equal(play?.settlementInstructionIndex, 1);
  assert.equal(play?.owner, f.owner.toBase58());
  const indexed = await verifier.verifyEpochComplete(101n, 120n);
  assert.deepEqual(indexed?.betAddresses, [f.walletBet.toBase58(), f.playBet.toBase58()].sort());
  assert.deepEqual(indexed?.settlementProofs, [
    { placementSignature, settlementSignature, betAddress: f.walletBet.toBase58() },
    { placementSignature, settlementSignature, betAddress: f.playBet.toBase58() },
  ]);
});

test("V3 finds a proven placement at the end of a full address-history page", async () => {
  const { f, auditReader } = setupV3WalletEpoch();
  const page = failedHistoryPage(0, 102);
  page[999] = { signature: WALLET_PLACE, slot: 102, err: null };
  let calls = 0;
  f.reader.getSignaturesForAddress = async (address, options, commitment) => {
    assert.ok(address.equals(f.walletBet));
    assert.equal(commitment, "finalized");
    assert.deepEqual(options, { limit: 1000 });
    calls++;
    return page;
  };
  const indexed = await new SolanaReferralCampaignVerifier(f.reader, f.policy, auditReader, "v3-direct")
    .verifyEpochComplete(101n, 120n);
  assert.deepEqual(indexed?.betAddresses, [f.walletBet.toBase58()]);
  assert.equal(calls, 1, "canonical V3 placement need not wait for unrelated older history");
});

test("V3 walks a full address-history page with a before cursor to find placement", async () => {
  const { f, auditReader } = setupV3WalletEpoch();
  const first = failedHistoryPage(0, 104);
  const cursors: Array<string | undefined> = [];
  f.reader.getSignaturesForAddress = async (address, options) => {
    assert.ok(address.equals(f.walletBet));
    cursors.push(options.before);
    return options.before ? [{ signature: WALLET_PLACE, slot: 102, err: null }] : first;
  };
  const indexed = await new SolanaReferralCampaignVerifier(f.reader, f.policy, auditReader, "v3-direct")
    .verifyEpochComplete(101n, 120n);
  assert.deepEqual(indexed?.betAddresses, [f.walletBet.toBase58()]);
  assert.deepEqual(cursors, [undefined, first.at(-1)!.signature]);
});

test("V3 address-history pagination fails closed on duplicate, out-of-order, inconsistent, or exhausted pages", async () => {
  const { f, auditReader } = setupV3WalletEpoch();
  const first = failedHistoryPage(0, 104);
  const verifier = new SolanaReferralCampaignVerifier(f.reader, f.policy, auditReader, "v3-direct");
  f.reader.getSignaturesForAddress = async (_address, options) => options.before
    ? [{ signature: first.at(-1)!.signature, slot: 103, err: null }] : first;
  assert.equal(await verifier.verifyEpochComplete(101n, 120n), null,
    "an inclusive or repeated cursor is not a complete ordered history");

  f.reader.getSignaturesForAddress = async (_address, options) => options.before
    ? [{ signature: historySignature(1000), slot: 105, err: null }] : first;
  assert.equal(await verifier.verifyEpochComplete(101n, 120n), null,
    "a later page cannot jump forward in slot order");

  f.reader.getSignaturesForAddress = async () => [{ signature: WALLET_PLACE, slot: 101, err: null }];
  assert.equal(await verifier.verifyEpochComplete(101n, 120n), null,
    "address history and the finalized transaction must agree on its slot");

  f.reader.getSignaturesForAddress = async () => [...first, {
    signature: historySignature(1000), slot: 104, err: null,
  }];
  assert.equal(await verifier.verifyEpochComplete(101n, 120n), null,
    "a provider cannot return more than the requested page size");

  let pages = 0;
  f.reader.getSignaturesForAddress = async (_address, options) => {
    assert.equal(options.before, pages === 0 ? undefined : historySignature(pages * 1000 - 1));
    return failedHistoryPage(pages++, 104 - pages);
  };
  assert.equal(await verifier.verifyEpochComplete(101n, 120n), null,
    "a bounded scan cannot assert a placement hidden past the archival budget");
  assert.equal(pages, 4);
});

test("payable binding is the finalized immutable PDA with a valid slot and referrer", async () => {
  const f = setup();
  const verifier = new SolanaReferralCampaignVerifier(f.reader, f.policy);
  assert.deepEqual(await verifier.verifyReferralBinding(f.owner.toBase58()), {
    network: "devnet", programId: f.program.toBase58(), owner: f.owner.toBase58(),
    referrer: f.referrer.toBase58(), boundSlot: 100n,
  });
  f.bindingAccount.data.writeBigUInt64LE(131n, 72);
  assert.equal(await verifier.verifyReferralBinding(f.owner.toBase58()), null,
    "a provider cannot return a binding from a future slot in a finalized snapshot");
  f.bindingAccount.data.writeBigUInt64LE(100n, 72);
  f.bindingAccount.data[8] ^= 1;
  assert.equal(await verifier.verifyReferralBinding(f.owner.toBase58()), null);
});

test("campaign escrow proof binds the full policy and reserved balance on chain", async () => {
  const f = setup();
  const verifier = new SolanaReferralCampaignVerifier(f.reader, f.policy);
  assert.deepEqual(await verifier.verifyCampaignEscrow(), {
    network: "devnet", programId: f.program.toBase58(), address: f.treasury.toBase58(),
    campaignIdHash: campaignIdHash(f.policy.id).toString("hex"),
    policyHash: campaignPolicyHash(f.policy).toString("hex"), active: true, nextEpochIndex: 1n,
    totalFundedLamports: 1_000_000n, availableLamports: 1_000_000n, reservedLamports: 0n,
    totalPaidLamports: 0n, totalWithdrawnLamports: 0n,
    protocolFeeBps: 50, observedSlot: 130n,
  });
  f.escrowAccount.data[136] ^= 1;
  assert.equal(await verifier.verifyCampaignEscrow(), null, "opaque policy hash cannot bless changed terms");
  f.escrowAccount.data[136] ^= 1;
  f.vaultAccount.data.writeUInt16LE(51, 192);
  assert.equal(await verifier.verifyCampaignEscrow(), null, "vault fee rate must obey the pinned program limit");
  f.vaultAccount.data.writeUInt16LE(50, 192);
  f.reader.getSlot = async () => 200;
  assert.equal(await verifier.verifyCampaignEscrow(), null, "stale finalized escrow reads cannot advertise funds");
  f.reader.getSlot = async () => 130;
  assert.deepEqual(await verifier.verifyPublishedEpoch(0n), {
    network: "devnet", programId: f.program.toBase58(), campaignId: f.policy.id,
    epochIndex: 0n, endSlot: 120n, evidenceDigest: "aa".repeat(32),
    poolLamports: 200_000n, approvedLamports: 100_000n,
  });
  assert.deepEqual(await verifier.verifyApprovedAward(0n, f.owner.toBase58()), {
    network: "devnet", programId: f.program.toBase58(), campaignId: f.policy.id,
    epochIndex: 0n, owner: f.owner.toBase58(), referrer: f.referrer.toBase58(),
    settledVolumeLamports: 1_000_000n, amountLamports: 100_000n, claimed: true,
  });
  f.awardAccount.data[128] ^= 1;
  assert.equal(await verifier.verifyApprovedAward(0n, f.owner.toBase58()), null,
    "published evidence and immutable award hash must match");
  f.awardAccount.data[128] ^= 1;
  f.epochAccount.data.writeBigUInt64LE(200_001n, 96);
  assert.equal(await verifier.verifyPublishedEpoch(0n), null, "epoch cannot approve more than its pool");
});

test("independent finalized account reads protect attribution, escrow, epoch, and award proofs", async () => {
  const f = setup();
  const auditReader: CampaignChainReader = { ...f.reader };
  const originalAudit = auditReader.getAccountInfoAndContext.bind(auditReader);
  let alteredAddress: PublicKey | null = null;
  let alterData: ((data: Buffer) => void) | null = null;
  let observedSlot: number | null = null;
  auditReader.getAccountInfoAndContext = async (address, commitment) => {
    const response = await originalAudit(address, commitment);
    if (!alteredAddress || !address.equals(alteredAddress)) return response;
    const data = response.value ? Buffer.from(response.value.data) : null;
    if (data && alterData) alterData(data);
    return { context: { slot: observedSlot ?? response.context.slot },
      value: response.value && data ? { ...response.value, data } : null };
  };
  const verifier = new SolanaReferralCampaignVerifier(f.reader, f.policy, auditReader);
  assert.equal((await verifier.verifyReferralBinding(f.owner.toBase58()))?.referrer, f.referrer.toBase58());
  assert.equal((await verifier.verifyCampaignEscrow())?.availableLamports, 1_000_000n);
  assert.equal((await verifier.verifyPublishedEpoch(0n))?.approvedLamports, 100_000n);
  assert.equal((await verifier.verifyApprovedAward(0n, f.owner.toBase58()))?.claimed, true);

  alteredAddress = f.binding;
  alterData = (data) => { data[40] ^= 1; };
  assert.equal(await verifier.verifyReferralBinding(f.owner.toBase58()), null,
    "one provider cannot redirect an immutable referrer to create payable volume");
  alterData = null;
  observedSlot = 99;
  assert.equal(await verifier.verifyReferralBinding(f.owner.toBase58()), null,
    "the audit snapshot must be at or after the binding slot");
  observedSlot = null;

  alteredAddress = f.treasury;
  alterData = (data) => { data[232] ^= 1; };
  assert.equal(await verifier.verifyCampaignEscrow(), null,
    "a primary-only available balance cannot authorize reward promises");
  alterData = null;
  observedSlot = 95;
  assert.equal(await verifier.verifyCampaignEscrow(), null,
    "a stale audit escrow snapshot cannot attest current solvency");
  observedSlot = null;
  alteredAddress = f.vault;
  alterData = (data) => { data.writeUInt16LE(49, 192); };
  assert.equal(await verifier.verifyCampaignEscrow(), null,
    "both providers must agree on the vault's fee rate used for the reward ceiling");

  alteredAddress = PublicKey.findProgramAddressSync([
    Buffer.from("referral_epoch"), f.treasury.toBuffer(), Buffer.alloc(8),
  ], f.program)[0];
  alterData = (data) => { data.writeBigUInt64LE(50_000n, 96); };
  assert.equal((await verifier.verifyPublishedEpoch(0n))?.approvedLamports, 50_000n,
    "approved allocation is bounded by the lower finalized provider snapshot");
  assert.equal(await verifier.verifyApprovedAward(0n, f.owner.toBase58()), null);
  alterData = (data) => { data[56] ^= 1; };
  assert.equal(await verifier.verifyPublishedEpoch(0n), null,
    "the published digest is immutable and must agree across providers");

  alteredAddress = f.award;
  alterData = (data) => { data[160] = 0; data.writeBigUInt64LE(0n, 161); };
  assert.equal(await verifier.verifyApprovedAward(0n, f.owner.toBase58()), null,
    "conflicting claim status cannot be shown as a verified award");
});

test("refund, failed settlement, wrong PDA, spoofed event, and cancelled round produce no proof", async () => {
  const f = setup();
  const verifier = new SolanaReferralCampaignVerifier(f.reader, f.policy);
  const walletInstruction = f.walletSettleTx.transaction.message.instructions[0] as unknown as { data: string };
  walletInstruction.data = base58(disc("global:refund_bet"));
  assert.equal(await verifier.verifySettledWager(WALLET_PLACE, WALLET_SETTLE), null);
  walletInstruction.data = base58(disc("global:settle_bet"));
  f.walletSettleTx.meta!.err = { InstructionError: [0, "InvalidArgument"] };
  assert.equal(await verifier.verifySettledWager(WALLET_PLACE, WALLET_SETTLE), null);
  f.walletSettleTx.meta!.err = null;
  const placeInstruction = f.walletPlaceTx.transaction.message.instructions[0] as unknown as { accounts: PublicKey[] };
  placeInstruction.accounts[2] = Keypair.generate().publicKey;
  assert.equal(await verifier.verifySettledWager(WALLET_PLACE, WALLET_SETTLE), null);
  placeInstruction.accounts[2] = f.walletBet;
  f.walletSettleTx.meta!.logMessages![1] = "Program log: " + f.walletSettleTx.meta!.logMessages![1];
  assert.equal(await verifier.verifySettledWager(WALLET_PLACE, WALLET_SETTLE), null);
  f.roundAccount.data[189] = 2;
  assert.equal(await verifier.verifySettledWager(PLAY_PLACE, PLAY_SETTLE), null);
});

test("fee collection proof requires successful program invocation and exact campaign accounts", async () => {
  const f = setup();
  const verifier = new SolanaReferralCampaignVerifier(f.reader, f.policy);
  assert.deepEqual(await verifier.verifyFeeCollection(FEE_SIG), {
    signature: FEE_SIG, instructionIndex: 0, network: "devnet", programId: f.program.toBase58(),
    vaultAddress: f.vault.toBase58(), feeRecipientAddress: f.feeRecipient.toBase58(),
    amountLamports: 5_000n, slot: 115n,
  });
  f.feeTx.meta!.postBalances[2] = 4_999;
  assert.equal((await verifier.verifyFeeCollection(FEE_SIG))?.amountLamports, 5_000n,
    "aggregate balance deltas are not instruction-level evidence");
  f.feeTx.meta!.postBalances[2] = 5_000;
  const logs = f.feeTx.meta!.logMessages;
  f.feeTx.meta!.logMessages = null;
  assert.equal((await verifier.verifyFeeCollection(FEE_SIG))?.amountLamports, 5_000n,
    "outer transaction success proves a top-level fee collection despite truncated logs");
  f.feeTx.meta!.logMessages = logs;
  f.feeTx.transaction.message.instructions.push(f.feeTx.transaction.message.instructions[0]);
  assert.deepEqual((await verifier.verifyFeeCollections(FEE_SIG)).map((proof) => proof.instructionIndex), [0, 1],
    "a successful outer transaction proves both top-level collections when logs are truncated");
});

test("escrow funding and claim require finalized program instructions and claimed award PDA", async () => {
  const f = setup();
  const verifier = new SolanaReferralCampaignVerifier(f.reader, f.policy);
  assert.equal((await verifier.verifyCampaignFunding(FUND_SIG))?.amountLamports, 1_000_000n);
  assert.equal((await verifier.verifyCampaignPayout(PAYOUT_SIG))?.awardReference,
    f.policy.id + ":0:" + f.owner.toBase58());
  f.awardAccount.data[160] = 0;
  assert.equal(await verifier.verifyCampaignPayout(PAYOUT_SIG), null);
  f.awardAccount.data[160] = 1;
  const fundingInstruction = f.fundTx.transaction.message.instructions[0] as unknown as { data: string };
  fundingInstruction.data = base58(disc("global:collect_fees"));
  assert.equal(await verifier.verifyCampaignFunding(FUND_SIG), null);
  assert.equal(await verifier.verifyEpochComplete(101n, 120n), null,
    "manual submitted receipts cannot prove every wager in an epoch");
});

test("finalized block replay discovers complete settlement and fee receipts", async () => {
  const f = setup();
  const blocks = new Map([
    [110, [f.walletSettleTx]], [111, [f.playSettleTx]], [115, [f.feeTx]],
  ]);
  f.reader.getSlot = async () => 130;
  f.reader.getFirstAvailableBlock = async () => 100;
  f.reader.getBlocks = async (start) => start > 120 ? [121] : [110, 111, 115];
  f.reader.getParsedBlock = async (slot, options) => {
    assert.equal(options.maxSupportedTransactionVersion, 1,
      "complete epoch replay must accept current versioned transactions");
    return {
      blockhash: f.program.toBase58(),
      parentSlot: slot === 110 ? 100 : slot === 111 ? 110 : slot === 115 ? 111 : 115,
      transactions: (blocks.get(slot) ?? []).map((tx) => ({ transaction: tx.transaction, meta: tx.meta })),
    };
  };
  f.reader.getSignaturesForAddress = async (address) => address.equals(f.walletBet)
    ? [{ signature: WALLET_SETTLE, slot: 110, err: null }, { signature: WALLET_PLACE, slot: 102, err: null }]
    : address.equals(f.playBet)
      ? [{ signature: PLAY_SETTLE, slot: 111, err: null }, { signature: PLAY_PLACE, slot: 103, err: null }]
      : [];
  const auditReader = { ...f.reader };
  const verifier = new SolanaReferralCampaignVerifier(f.reader, f.policy, auditReader);
  const indexed = await verifier.verifyEpochComplete(101n, 120n);
  assert.deepEqual(indexed?.betAddresses, [f.walletBet.toBase58(), f.playBet.toBase58()].sort());
  assert.deepEqual(indexed?.feeCollectionKeys, [FEE_SIG + ":0"]);
  assert.deepEqual(indexed?.settlementProofs, [
    { placementSignature: WALLET_PLACE, settlementSignature: WALLET_SETTLE, betAddress: f.walletBet.toBase58() },
    { placementSignature: PLAY_PLACE, settlementSignature: PLAY_SETTLE, betAddress: f.playBet.toBase58() },
  ]);
  assert.match(indexed?.evidenceDigest ?? "", /^[0-9a-f]{64}$/);
  const auditBlock = auditReader.getParsedBlock;
  auditReader.getParsedBlock = async (slot, options) => slot === 115
    ? { blockhash: f.program.toBase58(), parentSlot: 111, transactions: [{
      transaction: f.feeTx.transaction,
      meta: { ...f.feeTx.meta, err: { InstructionError: [0, "InvalidArgument"] } },
    }] }
    : auditBlock!(slot, options);
  assert.equal(await verifier.verifyEpochComplete(101n, 120n), null,
    "independent providers must agree whether a fee collection succeeded");
  auditReader.getParsedBlock = auditBlock;
  f.reader.getFirstAvailableBlock = async () => 110;
  assert.equal(await verifier.verifyEpochComplete(101n, 120n), null, "pruned provider cannot attest full epoch");
  f.reader.getFirstAvailableBlock = async () => 100;
  auditReader.getBlocks = async (start) => start > 120 ? [121] : [110, 115];
  assert.equal(await verifier.verifyEpochComplete(101n, 120n), null,
    "independent provider catches a missing produced slot");
});

test("V3 epoch replay remains complete with closed bets, missing traces, and unrelated caught CPI", async () => {
  const f = setupV3();
  const wrapper = Keypair.generate().publicKey;
  const unrelated = {
    transaction: { signatures: ["C".repeat(88)], message: {
      accountKeys: [{ pubkey: wrapper, signer: true, writable: false },
        { pubkey: f.program, signer: false, writable: false }],
      instructions: [{ programId: wrapper, accounts: [], data: base58(Buffer.from([1])) }],
    } },
    meta: { err: null, innerInstructions: [{ index: 0,
      instructions: [f.feeTx.transaction.message.instructions[0]] }], logMessages: null },
  } as unknown as ParsedTransactionWithMeta;
  f.reader.getSlot = async () => 130;
  f.reader.getFirstAvailableBlock = async () => 100;
  f.reader.getBlocks = async (start) => start > 120 ? [121] : [110, 111, 115];
  f.reader.getSignaturesForAddress = async (address) => address.equals(f.walletBet)
    ? [{ signature: WALLET_SETTLE, slot: 110, err: null }, { signature: WALLET_PLACE, slot: 102, err: null }]
    : address.equals(f.playBet)
      ? [{ signature: PLAY_SETTLE, slot: 111, err: null }, { signature: PLAY_PLACE, slot: 103, err: null }]
      : [];
  f.reader.getParsedBlock = async (slot) => ({
    blockhash: f.program.toBase58(),
    parentSlot: slot === 110 ? 100 : slot === 111 ? 110 : slot === 115 ? 111 : 115,
    transactions: (slot === 110 ? [unrelated, f.walletSettleTx]
      : slot === 111 ? [f.playSettleTx] : slot === 115 ? [f.feeTx] : [])
      .map((tx) => ({ transaction: tx.transaction, meta: tx.meta })),
  });
  const auditReader = { ...f.reader };
  const verifier = new SolanaReferralCampaignVerifier(f.reader, f.policy, auditReader, "v3-direct");
  const indexed = await verifier.verifyEpochComplete(101n, 120n);
  assert.deepEqual(indexed?.betAddresses, [f.walletBet.toBase58(), f.playBet.toBase58()].sort());
  assert.deepEqual(indexed?.feeCollectionKeys, [FEE_SIG + ":0"]);
  assert.equal(indexed?.settlementProofs?.length, 2);
  assert.equal((await verifier.verifyFeeCollections(FEE_SIG))[0]?.amountLamports, 5_000n);

  const auditTransaction = auditReader.getParsedTransaction.bind(auditReader);
  auditReader.getParsedTransaction = async (signature, options) => {
    const tx = await auditTransaction(signature, options);
    if (signature !== FEE_SIG || !tx) return tx;
    const data = Buffer.alloc(16);
    disc("global:collect_fees").copy(data);
    data.writeBigUInt64LE(6_000n, 8);
    return { ...tx, transaction: { ...tx.transaction, message: { ...tx.transaction.message,
      instructions: [{ ...tx.transaction.message.instructions[0], data: base58(data) }],
    } } } as ParsedTransactionWithMeta;
  };
  assert.deepEqual(await verifier.verifyFeeCollections(FEE_SIG), [],
    "a direct fee receipt must agree with the independent finalized provider");
  auditReader.getParsedTransaction = auditTransaction;

  const originalAudit = auditReader.getParsedBlock!;
  auditReader.getParsedBlock = async (slot, config) => {
    const block = await originalAudit(slot, config) as { blockhash: string; parentSlot: number;
      transactions: Array<{ transaction: ParsedTransactionWithMeta["transaction"]; meta: ParsedTransactionWithMeta["meta"] }> };
    if (slot !== 111) return block;
    const altered = Buffer.alloc(16);
    disc("global:settle_play_bet").copy(altered);
    altered.writeBigUInt64LE(11_000_000n, 8);
    const original = block.transactions[0].transaction;
    return { ...block, transactions: [{ ...block.transactions[0], transaction: { ...original,
      message: { ...original.message, instructions: [
        { ...original.message.instructions[0], data: base58(altered) },
      ] },
    } }] };
  };
  assert.equal(await verifier.verifyEpochComplete(101n, 120n), null,
    "two archival providers must agree on the exact signed payout argument");
});

test("epoch replay ignores transactions that provably cannot settle bets or collect fees", async () => {
  const f = setup();
  const wrapper = Keypair.generate().publicKey;
  const unrelated = {
    slot: 110,
    transaction: { signatures: ["C".repeat(88)], message: {
      accountKeys: [{ pubkey: wrapper, signer: true, writable: false }],
      instructions: [{ programId: wrapper, accounts: [], data: base58(Buffer.from([1])) }],
    } },
    // Neither malformed inner metadata nor truncated logs can hide a Crash
    // invocation when the executable is absent from the signed message.
    meta: { err: null, innerInstructions: [{ index: 99, instructions: [] }],
      logMessages: [`Program ${wrapper} invoke [1]`] },
  } as unknown as ParsedTransactionWithMeta;
  f.reader.getSlot = async () => 130;
  f.reader.getFirstAvailableBlock = async () => 100;
  f.reader.getBlocks = async (start) => start > 120 ? [121] : [110];
  f.reader.getSignaturesForAddress = async () => [];
  f.reader.getParsedBlock = async (slot) => ({ blockhash: f.program.toBase58(),
    parentSlot: slot === 110 ? 100 : 110,
    transactions: slot === 110 ? [{ transaction: unrelated.transaction, meta: unrelated.meta }] : [],
  });
  const auditReader = { ...f.reader };
  const verifier = new SolanaReferralCampaignVerifier(f.reader, f.policy, auditReader);
  assert.deepEqual((await verifier.verifyEpochComplete(101n, 120n))?.betAddresses, []);

  // A complete inner trace also proves that a message mentioning the program
  // did not invoke a settlement or fee collection, despite missing logs.
  unrelated.transaction.message.accountKeys.push({ pubkey: f.program, signer: false, writable: false });
  unrelated.meta!.innerInstructions = [{ index: 0, instructions: [{ programId: f.program,
    accounts: [], data: base58(disc("global:bind_referrer")) }] }];
  assert.deepEqual((await verifier.verifyEpochComplete(101n, 120n))?.feeCollectionKeys, []);

  // With the executable available but no recorded inner trace, a relevant
  // CPI might be missing, so completeness must still fail closed.
  unrelated.meta!.innerInstructions = null;
  assert.equal(await verifier.verifyEpochComplete(101n, 120n), null);
});

test("epoch replay handles a batched wallet and Play settlement transaction", async () => {
  const f = setup();
  const batchSignature = "9".repeat(88);
  const batch = {
    slot: 110,
    transaction: {
      signatures: [batchSignature],
      message: { accountKeys: f.walletSettleTx.transaction.message.accountKeys,
        instructions: [...f.walletSettleTx.transaction.message.instructions,
          ...f.playSettleTx.transaction.message.instructions] },
    },
    meta: { err: null, innerInstructions: [], logMessages: [
      ...f.walletSettleTx.meta!.logMessages!, ...f.playSettleTx.meta!.logMessages!,
    ] },
  } as unknown as ParsedTransactionWithMeta;
  const original = f.reader.getParsedTransaction.bind(f.reader);
  f.reader.getParsedTransaction = async (signature, options) =>
    signature === batchSignature ? batch : original(signature, options);
  f.reader.getSlot = async () => 130;
  f.reader.getFirstAvailableBlock = async () => 100;
  f.reader.getBlocks = async (start) => start > 120 ? [121] : [110, 115];
  f.reader.getParsedBlock = async (slot) => ({
    blockhash: f.program.toBase58(),
    parentSlot: slot === 110 ? 100 : slot === 115 ? 110 : 115,
    transactions: (slot === 110 ? [batch] : slot === 115 ? [f.feeTx] : [])
      .map((tx) => ({ transaction: tx.transaction, meta: tx.meta })),
  });
  f.reader.getSignaturesForAddress = async (address) => address.equals(f.walletBet)
    ? [{ signature: batchSignature, slot: 110, err: null }, { signature: WALLET_PLACE, slot: 102, err: null }]
    : address.equals(f.playBet)
      ? [{ signature: batchSignature, slot: 110, err: null }, { signature: PLAY_PLACE, slot: 103, err: null }]
      : [];
  const indexed = await new SolanaReferralCampaignVerifier(f.reader, f.policy, { ...f.reader })
    .verifyEpochComplete(101n, 120n);
  assert.deepEqual(indexed?.betAddresses, [f.walletBet.toBase58(), f.playBet.toBase58()].sort());
  assert.deepEqual(indexed?.settlementProofs, [
    { placementSignature: WALLET_PLACE, settlementSignature: batchSignature, betAddress: f.walletBet.toBase58() },
    { placementSignature: PLAY_PLACE, settlementSignature: batchSignature, betAddress: f.playBet.toBase58() },
  ]);
});

test("two bets placed in one transaction remain individually attributable when later settled together", async () => {
  const f = setup();
  const placementSignature = "A".repeat(88);
  const settlementSignature = "B".repeat(88);
  const placement = {
    slot: 102, transaction: { signatures: [placementSignature], message: {
      accountKeys: [...f.walletPlaceTx.transaction.message.accountKeys,
        ...f.playPlaceTx.transaction.message.accountKeys],
      instructions: [...f.walletPlaceTx.transaction.message.instructions,
        ...f.playPlaceTx.transaction.message.instructions],
    } },
    meta: { err: null, logMessages: [...f.walletPlaceTx.meta!.logMessages!, ...f.playPlaceTx.meta!.logMessages!] },
  } as unknown as ParsedTransactionWithMeta;
  const settlement = {
    slot: 110, transaction: { signatures: [settlementSignature], message: {
      accountKeys: f.walletSettleTx.transaction.message.accountKeys,
      instructions: [...f.walletSettleTx.transaction.message.instructions,
        ...f.playSettleTx.transaction.message.instructions],
    } },
    meta: { err: null, innerInstructions: [],
      logMessages: [...f.walletSettleTx.meta!.logMessages!, ...f.playSettleTx.meta!.logMessages!] },
  } as unknown as ParsedTransactionWithMeta;
  const original = f.reader.getParsedTransaction.bind(f.reader);
  f.reader.getParsedTransaction = async (signature, options) => signature === placementSignature ? placement
    : signature === settlementSignature ? settlement : original(signature, options);
  const verifier = new SolanaReferralCampaignVerifier(f.reader, f.policy);
  assert.equal((await verifier.verifySettledWager(placementSignature, settlementSignature,
    f.walletBet.toBase58()))?.placementInstructionIndex, 0);
  assert.equal((await verifier.verifySettledWager(placementSignature, settlementSignature,
    f.playBet.toBase58()))?.placementInstructionIndex, 1);
  f.reader.getSlot = async () => 130;
  f.reader.getFirstAvailableBlock = async () => 100;
  f.reader.getBlocks = async (start) => start > 120 ? [121] : [110];
  f.reader.getParsedBlock = async (slot) => ({ blockhash: f.program.toBase58(),
    parentSlot: slot === 110 ? 100 : 110,
    transactions: slot === 110 ? [{ transaction: settlement.transaction, meta: settlement.meta }] : [],
  });
  f.reader.getSignaturesForAddress = async (address) =>
    address.equals(f.walletBet) || address.equals(f.playBet)
      ? [{ signature: settlementSignature, slot: 110, err: null },
        { signature: placementSignature, slot: 102, err: null }] : [];
  const indexed = await new SolanaReferralCampaignVerifier(f.reader, f.policy, { ...f.reader })
    .verifyEpochComplete(101n, 120n);
  assert.deepEqual(indexed?.betAddresses, [f.walletBet.toBase58(), f.playBet.toBase58()].sort());
});

test("two fee collections bundled with an unrelated instruction receive distinct replay keys", async () => {
  const f = setup();
  const wrapper = Keypair.generate().publicKey;
  const original = f.feeTx.transaction.message.instructions[0];
  f.feeTx.transaction.message.instructions = [
    { programId: wrapper, accounts: [], data: base58(Buffer.from([1])) }, original, original,
  ] as typeof f.feeTx.transaction.message.instructions;
  f.feeTx.meta!.logMessages = [
    `Program ${wrapper} invoke [1]`, `Program ${wrapper} success`,
    `Program ${f.program} invoke [1]`, `Program ${f.program} success`,
    `Program ${f.program} invoke [1]`, `Program ${f.program} success`,
  ];
  const verifier = new SolanaReferralCampaignVerifier(f.reader, f.policy);
  assert.deepEqual((await verifier.verifyFeeCollections(FEE_SIG)).map((proof) => proof.instructionIndex), [1, 2]);
  f.reader.getSlot = async () => 130;
  f.reader.getFirstAvailableBlock = async () => 100;
  f.reader.getSignaturesForAddress = async () => [];
  f.reader.getBlocks = async (start) => start > 120 ? [121] : [115];
  f.reader.getParsedBlock = async (slot) => ({
    blockhash: f.program.toBase58(), parentSlot: slot === 115 ? 100 : 115,
    transactions: slot === 115 ? [{ transaction: f.feeTx.transaction, meta: f.feeTx.meta }] : [],
  });
  const indexed = await new SolanaReferralCampaignVerifier(f.reader, f.policy, { ...f.reader })
    .verifyEpochComplete(101n, 120n);
  assert.deepEqual(indexed?.feeCollectionKeys, [FEE_SIG + ":1", FEE_SIG + ":2"]);
});

test("a caught inner fee collection failure is not credited when the wrapper succeeds", async () => {
  const f = setup();
  const wrapper = Keypair.generate().publicKey;
  const feeInstruction = f.feeTx.transaction.message.instructions[0];
  f.feeTx.transaction.message.instructions = [
    { programId: wrapper, accounts: [], data: base58(Buffer.from([1])) },
  ] as typeof f.feeTx.transaction.message.instructions;
  f.feeTx.transaction.message.accountKeys.push({ pubkey: f.program, signer: false, writable: false });
  f.feeTx.meta!.innerInstructions = [{ index: 0, instructions: [feeInstruction] }];
  f.feeTx.meta!.logMessages = [
    `Program ${wrapper} invoke [1]`,
    `Program ${f.program} invoke [2]`,
    `Program ${f.program} failed: custom program error: 0x1`,
    `Program ${wrapper} success`,
  ];
  assert.deepEqual(await new SolanaReferralCampaignVerifier(f.reader, f.policy).verifyFeeCollections(FEE_SIG), []);
  f.reader.getSlot = async () => 130;
  f.reader.getFirstAvailableBlock = async () => 100;
  f.reader.getSignaturesForAddress = async () => [];
  f.reader.getBlocks = async (start) => start > 120 ? [121] : [115];
  f.reader.getParsedBlock = async (slot) => ({
    blockhash: f.program.toBase58(), parentSlot: slot === 115 ? 100 : 115,
    transactions: slot === 115 ? [{ transaction: f.feeTx.transaction, meta: f.feeTx.meta }] : [],
  });
  const indexed = await new SolanaReferralCampaignVerifier(f.reader, f.policy, { ...f.reader })
    .verifyEpochComplete(101n, 120n);
  assert.deepEqual(indexed?.feeCollectionKeys, []);
  const caughtLogs = f.feeTx.meta!.logMessages;
  f.feeTx.meta!.logMessages = null;
  assert.equal(await new SolanaReferralCampaignVerifier(f.reader, f.policy, { ...f.reader })
    .verifyEpochComplete(101n, 120n), null,
  "inner CPI outcome without logs cannot support a complete epoch proof");
  f.feeTx.meta!.logMessages = caughtLogs;
  f.feeTx.meta!.logMessages[2] = `Program ${f.program} success`;
  const successful = new SolanaReferralCampaignVerifier(f.reader, f.policy, { ...f.reader });
  assert.deepEqual((await successful.verifyFeeCollections(FEE_SIG)).map((proof) => proof.instructionIndex), [1]);
  assert.deepEqual((await successful.verifyEpochComplete(101n, 120n))?.feeCollectionKeys, [FEE_SIG + ":1"]);
});

test("a successful inner settlement retains its bet-specific instruction ordinal", async () => {
  const f = setup();
  const wrapper = Keypair.generate().publicKey;
  const settlementInstruction = f.walletSettleTx.transaction.message.instructions[0];
  const event = f.walletSettleTx.meta!.logMessages![1];
  f.walletSettleTx.transaction.message.instructions = [
    { programId: wrapper, accounts: [], data: base58(Buffer.from([1])) },
  ] as typeof f.walletSettleTx.transaction.message.instructions;
  f.walletSettleTx.transaction.message.accountKeys.push({ pubkey: f.program, signer: false, writable: false });
  f.walletSettleTx.meta!.innerInstructions = [{ index: 0, instructions: [settlementInstruction] }];
  f.walletSettleTx.meta!.logMessages = [
    `Program ${wrapper} invoke [1]`, `Program ${f.program} invoke [2]`, event,
    `Program ${f.program} success`, `Program ${wrapper} success`,
  ];
  const verifier = new SolanaReferralCampaignVerifier(f.reader, f.policy);
  assert.equal((await verifier.verifySettledWager(WALLET_PLACE, WALLET_SETTLE))?.settlementInstructionIndex, 1);
  f.reader.getSlot = async () => 130;
  f.reader.getFirstAvailableBlock = async () => 100;
  f.reader.getBlocks = async (start) => start > 120 ? [121] : [110];
  f.reader.getParsedBlock = async (slot) => ({
    blockhash: f.program.toBase58(), parentSlot: slot === 110 ? 100 : 110,
    transactions: slot === 110 ? [{ transaction: f.walletSettleTx.transaction, meta: f.walletSettleTx.meta }] : [],
  });
  f.reader.getSignaturesForAddress = async (address) => address.equals(f.walletBet)
    ? [{ signature: WALLET_SETTLE, slot: 110, err: null }, { signature: WALLET_PLACE, slot: 102, err: null }]
    : [];
  const indexed = await new SolanaReferralCampaignVerifier(f.reader, f.policy, { ...f.reader })
    .verifyEpochComplete(101n, 120n);
  assert.deepEqual(indexed?.betAddresses, [f.walletBet.toBase58()]);
  assert.deepEqual(indexed?.settlementProofs, [{ placementSignature: WALLET_PLACE,
    settlementSignature: WALLET_SETTLE, betAddress: f.walletBet.toBase58() }]);
});

test("multiple claims in one finalized transaction resolve to distinct award instruction receipts", async () => {
  const f = setup();
  const owner2 = Keypair.generate().publicKey;
  const [binding2, bindingBump] = PublicKey.findProgramAddressSync(
    [Buffer.from("referral_binding"), owner2.toBuffer()], f.program);
  const binding2Data = Buffer.from(f.bindingAccount.data);
  owner2.toBuffer().copy(binding2Data, 8);
  binding2Data[80] = bindingBump;
  const [award2, awardBump] = PublicKey.findProgramAddressSync([
    Buffer.from("referral_award"), f.treasury.toBuffer(), Buffer.alloc(8), owner2.toBuffer(),
  ], f.program);
  const award2Data = Buffer.from(f.awardAccount.data);
  owner2.toBuffer().copy(award2Data, 48);
  createHash("sha256").update("PARABOLA_REFERRAL_AWARD_V1", "ascii")
    .update(campaignIdHash(f.policy.id)).update(campaignPolicyHash(f.policy))
    .update(Buffer.alloc(8)).update(owner2.toBuffer()).update(f.referrer.toBuffer())
    .update(award2Data.subarray(112, 128)).update(f.epochAccount.data.subarray(56, 88))
    .digest().copy(award2Data, 128);
  award2Data[169] = awardBump;
  f.epochAccount.data.writeBigUInt64LE(200_000n, 96);
  const readAccount = f.reader.getAccountInfoAndContext.bind(f.reader);
  f.reader.getAccountInfoAndContext = async (address, commitment) =>
    address.equals(award2) ? { context: { slot: 130 }, value: { ...f.awardAccount, data: award2Data } }
      : address.equals(binding2) ? { context: { slot: 130 }, value: { ...f.bindingAccount, data: binding2Data } }
        : readAccount(address, commitment);
  const wrapper = Keypair.generate().publicKey;
  const first = f.payoutTx.transaction.message.instructions[0];
  f.payoutTx.transaction.message.instructions = [
    { programId: wrapper, accounts: [], data: base58(Buffer.from([1])) }, first,
    { programId: f.program, accounts: [f.treasury, award2, f.referrer],
      data: base58(disc("global:claim_referral_award")) },
  ] as typeof f.payoutTx.transaction.message.instructions;
  f.payoutTx.meta!.logMessages = [
    `Program ${wrapper} invoke [1]`, `Program ${wrapper} success`,
    `Program ${f.program} invoke [1]`, `Program ${f.program} success`,
    `Program ${f.program} invoke [1]`, `Program ${f.program} success`,
  ];
  const proofs = await new SolanaReferralCampaignVerifier(f.reader, f.policy).verifyCampaignPayouts(PAYOUT_SIG);
  assert.deepEqual(proofs.map((proof) => [proof.instructionIndex, proof.awardReference]), [
    [1, f.policy.id + ":0:" + f.owner.toBase58()],
    [2, f.policy.id + ":0:" + owner2.toBase58()],
  ]);
});
