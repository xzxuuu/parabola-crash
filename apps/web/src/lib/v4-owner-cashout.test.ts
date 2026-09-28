import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { BN, BorshAccountsCoder, type Idl } from "@coral-xyz/anchor";
import { Keypair, PublicKey, type AccountInfo, type Connection }
  from "@solana/web3.js";
import { prepareV4OwnerCashout } from "./v4-owner-cashout.ts";

const programId = new PublicKey("9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB");
const genesisHash = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const idlBytes = readFileSync(new URL(
  "../../../../review-candidates/v4-devnet-2026-09-27/crash_bankroll.devnet.json",
  import.meta.url));
const idl = JSON.parse(idlBytes.toString("utf8")) as Idl;
const idlSha256 = createHash("sha256").update(idlBytes).digest("hex");

async function fixture() {
  const owner = Keypair.generate().publicKey;
  const delegate = Keypair.generate().publicKey;
  const sponsor = Keypair.generate().publicKey;
  const referrer = Keypair.generate().publicKey;
  const escrow = Keypair.generate().publicKey;
  const epoch = Keypair.generate().publicKey;
  const roundId = 0n;
  const seed = Buffer.alloc(8);
  seed.writeBigUInt64LE(roundId);
  const [round, roundBump] = PublicKey.findProgramAddressSync([
    Buffer.from("round"), seed,
  ], programId);
  const [bet, betBump] = PublicKey.findProgramAddressSync([
    Buffer.from("play_bet_v4"), round.toBuffer(), owner.toBuffer(),
  ], programId);
  const [session, sessionBump] = PublicKey.findProgramAddressSync([
    Buffer.from("play_session"), owner.toBuffer(),
  ], programId);
  const programData = PublicKey.findProgramAddressSync([
    programId.toBuffer(),
  ], loader)[0];
  const program = Buffer.alloc(36);
  program.writeUInt32LE(2);
  programData.toBuffer().copy(program, 4);
  const data = Buffer.alloc(80);
  data.writeUInt32LE(3);
  data.writeBigUInt64LE(1n, 4);
  data[12] = 1;
  Keypair.generate().publicKey.toBuffer().copy(data, 13);
  const programDataSha256 = createHash("sha256").update(data).digest("hex");
  const r = Buffer.alloc(191);
  createHash("sha256").update("account:Round").digest().copy(r, 0, 0, 8);
  PublicKey.findProgramAddressSync([Buffer.from("vault")], programId)[0]
    .toBuffer().copy(r, 8);
  r.writeBigUInt64LE(roundId, 40);
  r.writeBigUInt64LE(100n, 48);
  r.writeBigUInt64LE(260n, 56);
  r[190] = roundBump;
  const b = Buffer.alloc(298);
  createHash("sha256").update("account:PlayBetV4").digest().copy(b, 0, 0, 8);
  for (const [offset, address] of [
    [8, round], [40, owner], [72, delegate], [104, sponsor],
    [136, referrer], [168, escrow], [200, epoch],
  ] as const) address.toBuffer().copy(b, offset);
  b.writeBigUInt64LE(10_000_000n, 232);
  b.writeUInt32LE(20_000, 240);
  b.writeBigUInt64LE(20_000_000n, 244);
  b.writeBigUInt64LE(90n, 264);
  b.writeBigUInt64LE(1_000n, 280);
  b[297] = betBump;
  const sessionBytes = await new BorshAccountsCoder(idl).encode("PlaySession", {
    owner, delegate, expires_at_slot: new BN(0),
    max_stake: new BN(20_000_000),
    max_cumulative_stake: new BN(100_000_000),
    used_stake: new BN(10_000_000), active: false, bump: sessionBump,
  });
  const account = (bytes: Buffer, accountOwner = programId,
    executable = false): AccountInfo<Buffer> => ({
    data: bytes, owner: accountOwner, executable,
    lamports: 1_000_000, rentEpoch: 0,
  });
  const values: Array<AccountInfo<Buffer> | null> = [
    account(program, loader, true), account(data, loader),
    account(r), account(b), account(sessionBytes)];
  const blockhash = Keypair.generate().publicKey.toBase58();
  let tip = 121;
  let processedBank = 120;
  let advanceOnCodeRead = 0;
  let network = genesisHash;
  const connection = {
    getGenesisHash: async () => network,
    getMultipleAccountsInfoAndContext: async (addresses: PublicKey[]) => {
      const finalized = addresses.length === 2;
      if (finalized && advanceOnCodeRead) {
        tip = advanceOnCodeRead;
        processedBank = tip - 1;
        advanceOnCodeRead = 0;
      }
      assert.deepEqual(addresses.map((address) => address.toBase58()),
        finalized
          ? [programId, programData].map((key) => key.toBase58())
          : [programId, round, bet, session].map((key) => key.toBase58()));
      return { context: { slot: finalized ? 110 : processedBank },
        value: finalized ? values.slice(0, 2)
          : [values[0], values[2], values[3], values[4]] };
    },
    getSlot: async () => tip,
    getBlockHeight: async () => 800,
    getLatestBlockhash: async () => ({ blockhash,
      lastValidBlockHeight: 1_000 }),
  } as unknown as Pick<Connection, "getGenesisHash" |
    "getMultipleAccountsInfoAndContext" | "getSlot" |
    "getBlockHeight" | "getLatestBlockhash">;
  const input = { connection, programId, owner, roundId,
    expectedGenesisHash: genesisHash, programDataSha256,
    idlSha256, idlBytes };
  return { input, values, data, r, b, owner, round, bet, session,
    setTip: (value: number) => { tip = value; },
    advanceOnCodeRead: (value: number) => { advanceOnCodeRead = value; },
    setNetwork: (value: string) => { network = value; } };
}

test("owner V4 fallback accepts a revoked session but constructs only one wallet-signed request", async () => {
  const f = await fixture();
  const result = await prepareV4OwnerCashout(f.input);
  assert.equal(result.kind, "source-only-v4-owner-cashout-candidate");
  assert.equal(result.position.kind, "present");
  assert.equal(result.observedSlot, 121);
  assert.equal(result.eligibilityCheckedThroughSlot, 124n);
  assert.equal(result.transaction.feePayer?.toBase58(), f.owner.toBase58());
  assert.equal(result.transaction.instructions.length, 1);
  const instruction = result.transaction.instructions[0]!;
  assert.equal(instruction.programId.toBase58(), programId.toBase58());
  assert.equal(instruction.data.toString("hex"), createHash("sha256")
    .update("global:request_referral_play_cashout_v4")
    .digest().subarray(0, 8).toString("hex"));
  assert.deepEqual(instruction.keys.map((key) => [key.pubkey.toBase58(),
    key.isWritable, key.isSigner]), [
    [f.round.toBase58(), false, false], [f.bet.toBase58(), true, false],
    [f.session.toBase58(), false, false],
    [f.owner.toBase58(), false, true], [f.owner.toBase58(), true, true],
  ]);
});

test("owner fallback accepts a reviewed genesis ProgramData deployment at slot zero", async () => {
  const f = await fixture();
  f.data.writeBigUInt64LE(0n, 4);
  const programDataSha256 = createHash("sha256").update(f.data).digest("hex");
  const result = await prepareV4OwnerCashout({ ...f.input,
    programDataSha256 });
  assert.equal(result.position.roundId, 0n);
});

test("referral owner fallback samples the flight slot after a slow code pin read", async () => {
  const f = await fixture();
  f.advanceOnCodeRead(125);
  const result = await prepareV4OwnerCashout(f.input);
  assert.equal(result.observedSlot, 125);
});

test("owner V4 fallback rejects code, network, session, and bet changes", async () => {
  const f = await fixture();
  f.setNetwork("wrong-genesis");
  await assert.rejects(prepareV4OwnerCashout(f.input), /ProgramData differs/);
  f.setNetwork(genesisHash);
  f.data[50] ^= 1;
  await assert.rejects(prepareV4OwnerCashout(f.input), /ProgramData differs/);
  f.data[50] ^= 1;
  f.b.writeUInt32LE(11_300, 252);
  f.b.writeBigUInt64LE(110n, 256);
  await assert.rejects(prepareV4OwnerCashout(f.input), /open, unrequested/);
  f.b.writeUInt32LE(0, 252);
  f.b.writeBigUInt64LE(0n, 256);
  f.values[4] = null;
  await assert.rejects(prepareV4OwnerCashout(f.input), /Session account is missing/);
});

test("owner V4 fallback rejects cap cutoff and altered reviewed IDL", async () => {
  const f = await fixture();
  f.b.writeUInt32LE(10_103, 240);
  f.b.writeBigUInt64LE(10_103_000n, 244);
  await assert.rejects(prepareV4OwnerCashout(f.input), /too close to its cap/);
  f.b.writeUInt32LE(20_000, 240);
  f.b.writeBigUInt64LE(20_000_000n, 244);
  f.r.writeBigUInt64LE(123n, 56);
  await assert.rejects(prepareV4OwnerCashout(f.input), /too close to its cap or round end/);
  f.setTip(160);
  await assert.rejects(prepareV4OwnerCashout(f.input), /snapshot is stale/);
  const altered = Uint8Array.from(idlBytes);
  altered[0] ^= 1;
  await assert.rejects(prepareV4OwnerCashout({ ...f.input,
    idlBytes: altered }), /IDL differs/);
});
