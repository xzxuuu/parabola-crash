import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Keypair, PublicKey, SystemProgram, Transaction,
  TransactionInstruction, type AccountInfo, type Connection }
  from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "../src/cluster.ts";
import { assertVerifiedV4UnboundQuote, quoteV4UnboundPlacement }
  from "../src/v4-unbound-play-quote.ts";
import { V4SponsorLedger, V4_UNBOUND_CAMPAIGN }
  from "../src/referral-v4-sponsor-ledger.ts";
import { reserveVerifiedV4UnboundPlacement }
  from "../src/v4-unbound-play-admission.ts";

type Account = AccountInfo<Buffer> | null;
const program = new PublicKey(DEVNET_PROGRAM_ID);
const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const sponsor = Keypair.generate();
const delegate = Keypair.generate();
const owner = Keypair.generate().publicKey;
const roundId = 8n;
const stake = 10_000_000n;
const cap = 20_000;
const seed = createHash("sha256").update("unbound seed").digest();
const blockhash = Keypair.generate().publicKey.toBase58();
const floorHash = Keypair.generate().publicKey.toBase58();
const parentHash = Keypair.generate().publicKey.toBase58();
const idlBytes = readFileSync(new URL(
  "../../web/public/idl/crash_bankroll.v4.candidate.json", import.meta.url));
const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const u64 = (value: bigint) => {
  const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(value); return bytes;
};
const pda = (name: string, ...parts: Uint8Array[]) =>
  PublicKey.findProgramAddressSync([Buffer.from(name), ...parts], program);
const vaultAddress = pda("vault")[0];
const roundAddress = pda("round", u64(roundId))[0];
const playAddress = pda("play", owner.toBuffer())[0];
const sessionAddress = pda("play_session", owner.toBuffer())[0];
const betAddress = pda("play_bet", roundAddress.toBuffer(), owner.toBuffer())[0];
const bindingAddress = pda("referral_binding", owner.toBuffer())[0];
const dataAddress = PublicKey.findProgramAddressSync([program.toBuffer()],
  loader)[0];
const addressList = [program, dataAddress, vaultAddress, roundAddress,
  playAddress, sessionAddress, betAddress, bindingAddress,
  sponsor.publicKey];
const writeKey = (data: Buffer, at: number, key: PublicKey) =>
  key.toBuffer().copy(data, at);
const write64 = (data: Buffer, at: number, value: bigint) =>
  data.writeBigUInt64LE(value, at);
const account = (data: Buffer, ownerKey = program,
  lamports = 2_000_000, executable = false): AccountInfo<Buffer> =>
  ({ data, owner: ownerKey, lamports, executable, rentEpoch: 0 });
function anchored(name: string, size: number, bump: number,
  lamports = 2_000_000): AccountInfo<Buffer> {
  const data = Buffer.alloc(size);
  createHash("sha256").update(`account:${name}`).digest()
    .copy(data, 0, 0, 8);
  data[size - 1] = bump;
  return account(data, program, lamports);
}
function fixture() {
  const code = Buffer.alloc(46);
  code.writeUInt32LE(3, 0); write64(code, 4, 10n);
  const executable = Buffer.alloc(36);
  executable.writeUInt32LE(2, 0); writeKey(executable, 4, dataAddress);
  const vault = anchored("Vault", 198, pda("vault")[1],
    10_000_000_000);
  write64(vault.data, 144, roundId);
  write64(vault.data, 176, 5_000_000_000n);
  vault.data[194] = 1;
  const round = anchored("Round", 191, pda("round", u64(roundId))[1]);
  writeKey(round.data, 8, vaultAddress);
  write64(round.data, 40, roundId);
  write64(round.data, 48, 130n);
  write64(round.data, 56, 250n);
  seed.copy(round.data, 64);
  const play = anchored("PlayAccount", 81,
    pda("play", owner.toBuffer())[1]);
  writeKey(play.data, 8, owner);
  write64(play.data, 40, 1_000_000_000n);
  const session = anchored("PlaySession", 106,
    pda("play_session", owner.toBuffer())[1]);
  writeKey(session.data, 8, owner);
  writeKey(session.data, 40, delegate.publicKey);
  write64(session.data, 72, 300n);
  write64(session.data, 80, 1_000_000_000n);
  write64(session.data, 88, 1_000_000_000n);
  session.data[104] = 1;
  const accounts: Account[] = [account(executable, loader, 1_000_000, true),
    account(code, loader), vault, round, play, session, null, null,
    account(Buffer.alloc(0), SystemProgram.programId, 50_000_000)];
  const data = Buffer.alloc(20);
  createHash("sha256").update("global:place_play_bet").digest()
    .copy(data, 0, 0, 8);
  write64(data, 8, stake);
  data.writeUInt32LE(cap, 16);
  const keys = [
    [vaultAddress, true, false], [roundAddress, true, false],
    [playAddress, true, false], [sessionAddress, true, false],
    [betAddress, true, false], [delegate.publicKey, false, true],
    [sponsor.publicKey, true, true], [SystemProgram.programId, false, false],
  ] as const;
  const tx = new Transaction({ feePayer: sponsor.publicKey,
    recentBlockhash: blockhash });
  tx.add(new TransactionInstruction({ programId: program, data,
    keys: keys.map(([pubkey, isWritable, isSigner]) =>
      ({ pubkey, isWritable, isSigner })) }));
  tx.partialSign(delegate);
  return { accounts, raw: tx.serialize({ requireAllSignatures: false,
    verifySignatures: true }), pins: {
    genesisHash: DEVNET_GENESIS_HASH, programId: program,
    programDataSha256: sha(code), idlSha256: sha(idlBytes), idlBytes,
  }, expected: { sponsor: sponsor.publicKey, owner,
    delegate: delegate.publicKey, roundId, stake, maxCashoutBps: cap },
    review: { roundStartSlot: 130n, roundEndSlot: 250n,
      seedCommitment: seed } };
}
type Rpc = Parameters<typeof quoteV4UnboundPlacement>[4][number];
let serial = 0;
function rpc(f: ReturnType<typeof fixture>, changes: {
  accountIndex?: number; value?: Account; genesis?: string;
  fee?: number | null; rent?: number; currentSlot?: number;
  blockhash?: string; slot?: number; endpoint?: string;
} = {}): Rpc {
  const accounts = f.accounts.slice();
  if (changes.accountIndex !== undefined) {
    accounts[changes.accountIndex] = changes.value ?? null;
  }
  return {
    rpcEndpoint: changes.endpoint ?? `https://unbound-${++serial}.example/rpc`,
    getGenesisHash: async () => changes.genesis ?? DEVNET_GENESIS_HASH,
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[]) => {
      if (keys.length === 2) return { context: { slot: 90 },
        value: accounts.slice(0, 2) };
      assert.deepEqual(keys.map((key) => key.toBase58()),
        addressList.map((key) => key.toBase58()));
      return { context: { slot: changes.slot ?? 100 }, value: accounts };
    },
    getMinimumBalanceForRentExemption: async (size: number) => changes.rent ??
      (size === 198 ? 2_000_000 : 2_500_000),
    getLatestBlockhashAndContext: async () => ({ context: { slot: 100 },
      value: { blockhash: changes.blockhash ?? blockhash,
        lastValidBlockHeight: 200 } }),
    isBlockhashValid: async () => ({ context: { slot: 100 }, value: true }),
    getFeeForMessage: async () => ({ context: { slot: 100 },
      value: changes.fee === undefined ? 10_000 : changes.fee }),
    getSlot: async (commitment: string) => commitment === "finalized" ? 91
      : changes.currentSlot ?? 100,
    getBlockHeight: async () => 100,
    getBlocks: async () => [88, 90],
    getBlock: async () => ({ blockhash: floorHash,
      previousBlockhash: parentHash, parentSlot: 88,
      blockHeight: 89 }),
  } as unknown as Rpc;
}

test("unbound quote matches V4 code, accounts, fees, rent, and floor on two providers", async () => {
  const f = fixture();
  const result = await quoteV4UnboundPlacement(f.raw, f.pins,
    f.expected, f.review, [rpc(f), rpc(f)]);
  assertVerifiedV4UnboundQuote(result);
  assert.equal(result.playBetRentLamports, 2_500_000n);
  assert.equal(result.quotedNetworkFeeLamports, 10_000n);
  assert.equal(result.finalizedFloor.finalizedFloorSlot, 90n);
  assert.equal(result.inspected.playBet, betAddress.toBase58());
  assert.throws(() => assertVerifiedV4UnboundQuote({ ...result }),
    /did not come/);
});

test("only a certified exact unbound quote enters the shared sponsor journal", async () => {
  const f = fixture();
  const quote = await quoteV4UnboundPlacement(f.raw, f.pins,
    f.expected, f.review, [rpc(f), rpc(f)]);
  const ledger = new V4SponsorLedger(":memory:", {
    genesisHash: DEVNET_GENESIS_HASH, programId: program.toBase58(),
    programDataSha256: f.pins.programDataSha256,
    sponsor: sponsor.publicKey.toBase58(),
  }, {
    rollingDayPermanentLamports: 100_000n,
    outstandingPlayBetRentLamports: 3_000_000n,
    minimumWalletReserveLamports: 1_000_000n,
    uniqueOwnersPerEpoch: 10, uniqueOwnersPerReferrerEpoch: 10,
    ownerActionsPerWindow: 3, referrerActionsPerWindow: 3,
    globalActionsPerWindow: 10, actionWindowMs: 60_000,
    campaigns: { [V4_UNBOUND_CAMPAIGN]: { permanentLamports: 100_000n } },
  });
  try {
    assert.throws(() => reserveVerifiedV4UnboundPlacement(ledger,
      { ...quote }), /did not come/);
    const admission = reserveVerifiedV4UnboundPlacement(ledger, quote, 1_000_000);
    assert.equal(admission.status, "reserved_unsigned");
    const row = ledger.db.prepare(`SELECT route_kind, campaign, referrer,
      owner_volume_address FROM v4_sponsor_intents WHERE intent_key = ?`)
      .get(admission.key) as Record<string, string>;
    assert.deepEqual({ ...row }, { route_kind: "unbound",
      campaign: V4_UNBOUND_CAMPAIGN, referrer: owner.toBase58(),
      owner_volume_address: betAddress.toBase58() });
    assert.equal(ledger.snapshot(1_000_000).outstandingPlayBetRentLamports,
      2_500_000n);
    assert.equal(reserveVerifiedV4UnboundPlacement(ledger, quote, 1_000_001).key,
      admission.key);
    quote.inspected.message[0] ^= 1;
    assert.throws(() => reserveVerifiedV4UnboundPlacement(ledger, quote, 1_000_002),
      /did not come/);
  } finally { ledger.close(); }
});

test("unbound quote rejects an existing bet or referral binding", async () => {
  const f = fixture();
  const existing = anchored("PlayBet", 186,
    pda("play_bet", roundAddress.toBuffer(), owner.toBuffer())[1]);
  await assert.rejects(quoteV4UnboundPlacement(f.raw, f.pins,
    f.expected, f.review, [rpc(f), rpc(f, { accountIndex: 6, value: existing })]),
  /snapshots disagree/);
  f.accounts[7] = anchored("ReferralBinding", 81,
    pda("referral_binding", owner.toBuffer())[1]);
  await assert.rejects(quoteV4UnboundPlacement(f.raw, f.pins,
    f.expected, f.review, [rpc(f), rpc(f)]), /referral binding/);
});

test("unbound quote rejects changed code, fee, blockhash, and stale slot", async () => {
  const f = fixture();
  await assert.rejects(quoteV4UnboundPlacement(f.raw, f.pins,
    f.expected, f.review, [rpc(f), rpc(f, { accountIndex: 1 })]),
  /ProgramData/);
  await assert.rejects(quoteV4UnboundPlacement(f.raw, f.pins,
    f.expected, f.review, [rpc(f), rpc(f, { fee: 11_000 })]),
  /fee providers disagree/);
  await assert.rejects(quoteV4UnboundPlacement(f.raw, f.pins,
    f.expected, f.review, [rpc(f), rpc(f, {
      blockhash: Keypair.generate().publicKey.toBase58() })]), /blockhash/);
  await assert.rejects(quoteV4UnboundPlacement(f.raw, f.pins,
    f.expected, f.review, [rpc(f), rpc(f, { currentSlot: 129 })]),
  /tip is stale or disagrees/);
});

test("unbound quote redacts provider errors containing private RPC credentials", async () => {
  const f = fixture();
  const primary = rpc(f);
  const broken = { ...rpc(f), getGenesisHash: async () => {
    throw new Error("https://private.example/rpc?api-key=do-not-leak");
  } } as Rpc;
  await assert.rejects(quoteV4UnboundPlacement(f.raw, f.pins,
    f.expected, f.review, [primary, broken]), (error: Error) =>
      !error.message.includes("do-not-leak") &&
      /provider evidence is unavailable/.test(error.message));
});

test("unbound quote snapshots caller wager before asynchronous provider reads", async () => {
  const f = fixture();
  const mutable = { ...f.expected };
  const primary = rpc(f);
  const audit = rpc(f);
  const slow = { ...primary, getGenesisHash: async () => {
    mutable.roundId = 9n;
    mutable.maxCashoutBps = 999_999;
    return DEVNET_GENESIS_HASH;
  } } as Rpc;
  const result = await quoteV4UnboundPlacement(f.raw, f.pins,
    mutable, f.review, [slow, audit]);
  assert.equal(result.inspected.round, roundAddress.toBase58());
  assert.equal(result.inspected.maxCashoutBps, cap);
});
