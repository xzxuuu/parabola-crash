import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { Keypair, PublicKey, type AccountInfo, type Connection }
  from "@solana/web3.js";
import { readV4AnyPlayPositions } from "./v4-any-play-position.ts";

const programId = Keypair.generate().publicKey;
const owner = Keypair.generate().publicKey;
const keys = Array.from({ length: 5 }, () => Keypair.generate().publicKey);
const [delegate, sponsor, referrer, escrow, epoch] = keys;
const roundId = 17n;
const roundSeed = Buffer.alloc(8);
roundSeed.writeBigUInt64LE(roundId);
const [round, roundBump] = PublicKey.findProgramAddressSync([
  Buffer.from("round"), roundSeed,
], programId);
const [referral, referralBump] = PublicKey.findProgramAddressSync([
  Buffer.from("play_bet_v4"), round.toBytes(), owner.toBytes(),
], programId);
const [unbound, unboundBump] = PublicKey.findProgramAddressSync([
  Buffer.from("play_bet"), round.toBytes(), owner.toBytes(),
], programId);
const genesisHash = "v4-mixed-position-test";
const account = (data: Buffer): AccountInfo<Buffer> => ({ data,
  owner: programId, executable: false, lamports: 1_000_000, rentEpoch: 0 });
function bytes(name: string, length: number, bump: number): Buffer {
  const value = Buffer.alloc(length);
  createHash("sha256").update(`account:${name}`)
    .digest().copy(value, 0, 0, 8);
  value[length - 1] = bump;
  return value;
}
function fixture() {
  const r = bytes("Round", 191, roundBump);
  PublicKey.findProgramAddressSync([Buffer.from("vault")], programId)[0]
    .toBuffer().copy(r, 8);
  r.writeBigUInt64LE(roundId, 40);
  r.writeBigUInt64LE(100n, 48);
  r.writeBigUInt64LE(220n, 56);
  const referralBet = bytes("PlayBetV4", 298, referralBump);
  for (const [offset, key] of [[8, round], [40, owner],
    [72, delegate], [104, sponsor], [136, referrer],
    [168, escrow], [200, epoch]] as const) {
    key.toBuffer().copy(referralBet, offset);
  }
  referralBet.writeBigUInt64LE(10_000_000n, 232);
  referralBet.writeUInt32LE(20_000, 240);
  referralBet.writeBigUInt64LE(20_000_000n, 244);
  referralBet.writeBigUInt64LE(99n, 264);
  referralBet.writeBigUInt64LE(1_000n, 280);
  const legacyBet = bytes("PlayBet", 186, unboundBump);
  for (const [offset, key] of [[8, round], [40, owner],
    [72, delegate], [104, sponsor]] as const) {
    key.toBuffer().copy(legacyBet, offset);
  }
  legacyBet.writeBigUInt64LE(10_000_000n, 136);
  legacyBet.writeUInt32LE(20_000, 144);
  legacyBet.writeBigUInt64LE(20_000_000n, 148);
  return [account(r), account(referralBet), account(legacyBet)] as const;
}
function rpc(values: readonly (AccountInfo<Buffer> | null)[]): Pick<Connection,
  "getGenesisHash" | "getMultipleAccountsInfoAndContext"> {
  return { getGenesisHash: async () => genesisHash,
    getMultipleAccountsInfoAndContext: async (addresses) => {
      assert.deepEqual(addresses.map((address) => address.toBase58()),
        [round, referral, unbound].map((key) => key.toBase58()));
      return { context: { slot: 120 }, value: values };
    } } as Pick<Connection, "getGenesisHash" |
      "getMultipleAccountsInfoAndContext">;
}
const input = (values: readonly (AccountInfo<Buffer> | null)[]) => ({
  connection: rpc(values), programId, owner, roundId,
  expectedGenesisHash: genesisHash,
});

test("one V4 bank recovers both referral and earlier unbound positions", async () => {
  const positions = await readV4AnyPlayPositions(input(fixture()));
  assert.deepEqual(positions.map((value) => [value.route, value.kind]), [
    ["referral", "present"], ["unbound", "present"],
  ]);
  assert.equal(positions[1]?.address.toBase58(), unbound.toBase58());
  const [r, , legacy] = fixture();
  const older = await readV4AnyPlayPositions(input([r, null, legacy]));
  assert.deepEqual(older.map((value) => [value.route, value.kind]), [
    ["referral", "missing"], ["unbound", "present"],
  ]);
});

test("a malformed legacy position cannot hide behind a valid referral one", async () => {
  const [r, referralBet, legacy] = fixture();
  legacy.data[185] ^= 1;
  await assert.rejects(readV4AnyPlayPositions(input([
    r, referralBet, legacy,
  ])), /PlayBet differs/);
});
