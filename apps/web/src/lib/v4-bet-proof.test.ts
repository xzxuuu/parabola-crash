import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { Keypair, PublicKey, type AccountInfo, type Connection }
  from "@solana/web3.js";
import { multiplierAtSlot } from "@crash/fairness";
import { readV4BetProof } from "./v4-bet-proof.ts";

const programId = Keypair.generate().publicKey;
const owner = Keypair.generate().publicKey;
const [delegate, sponsor, referrer, escrow, epoch] =
  Array.from({ length: 5 }, () => Keypair.generate().publicKey);
const seed = Buffer.alloc(8);
seed.writeBigUInt64LE(7n);
const [roundAddress, roundBump] = PublicKey.findProgramAddressSync([
  Buffer.from("round"), seed,
], programId);
const addr = (route: "referral" | "unbound") =>
  PublicKey.findProgramAddressSync([
    Buffer.from(route === "referral" ? "play_bet_v4" : "play_bet"),
    roundAddress.toBytes(), owner.toBytes(),
  ], programId);
const account = (data: Buffer): AccountInfo<Buffer> => ({ data,
  owner: programId, executable: false, lamports: 1_000_000, rentEpoch: 0 });
function bytes(name: string, length: number, bump: number): Buffer {
  const data = Buffer.alloc(length);
  createHash("sha256").update(`account:${name}`)
    .digest().copy(data, 0, 0, 8);
  data[length - 1] = bump;
  return data;
}
function fixture(route: "referral" | "unbound") {
  const [address, bump] = addr(route);
  const r = bytes("Round", 191, roundBump);
  PublicKey.findProgramAddressSync([Buffer.from("vault")], programId)[0]
    .toBuffer().copy(r, 8);
  r.writeBigUInt64LE(7n, 40);
  r.writeBigUInt64LE(100n, 48);
  r.writeBigUInt64LE(220n, 56);
  r[189] = 2;
  const referral = route === "referral";
  const b = bytes(referral ? "PlayBetV4" : "PlayBet",
    referral ? 298 : 186, bump);
  for (const [offset, key] of [[8, roundAddress], [40, owner],
    [72, delegate], [104, sponsor]] as const) {
    key.toBuffer().copy(b, offset);
  }
  if (referral) {
    for (const [offset, key] of [[136, referrer], [168, escrow],
      [200, epoch]] as const) key.toBuffer().copy(b, offset);
    b.writeBigUInt64LE(10_000_000n, 232);
    b.writeUInt32LE(20_000, 240);
    b.writeBigUInt64LE(20_000_000n, 244);
    b.writeBigUInt64LE(99n, 264);
    b.writeBigUInt64LE(10_000_000n, 272);
    b.writeBigUInt64LE(1_000n, 280);
    b.writeBigUInt64LE(230n, 288);
    b[296] = 1;
  } else {
    b.writeBigUInt64LE(10_000_000n, 136);
    b.writeUInt32LE(20_000, 144);
    b.writeBigUInt64LE(20_000_000n, 148);
    b.writeBigUInt64LE(10_000_000n, 168);
    b.writeBigUInt64LE(230n, 176);
    b[184] = 1;
  }
  return { address, round: account(r), bet: account(b) };
}
function rpc(f: ReturnType<typeof fixture>): Pick<Connection,
  "getAccountInfoAndContext" | "getMultipleAccountsInfoAndContext" |
  "getGenesisHash"> {
  return { getGenesisHash: async () => "v4-bet-proof-test-genesis",
    getAccountInfoAndContext: async (address) => {
      assert.equal(address.toBase58(), f.address.toBase58());
      return { context: { slot: 250 }, value: f.bet };
    },
    getMultipleAccountsInfoAndContext: async (keys, config) => {
      assert.deepEqual(keys.map((key) => key.toBase58()),
        [roundAddress.toBase58(), f.address.toBase58()]);
      assert.deepEqual(config, { commitment: "finalized",
        minContextSlot: 250 });
      return { context: { slot: 300 }, value: [f.round, f.bet] };
    } } as Pick<Connection, "getAccountInfoAndContext" |
      "getMultipleAccountsInfoAndContext" | "getGenesisHash">;
}

test("V4 payout evidence reads each bet format with Round from one bank", async () => {
  for (const route of ["referral", "unbound"] as const) {
    const f = fixture(route);
    const proof = await readV4BetProof({ connection: rpc(f), programId,
      address: f.address });
    assert.equal(proof.route, route);
    assert.equal(proof.contextSlot, 300);
    assert.equal(proof.position.outcome, "refunded");
    assert.equal(proof.position.payout, 10_000_000n);
  }
});

test("V4 payout evidence checks a recorded winning quote on both routes", async () => {
  const requested = multiplierAtSlot("100", "130", "220");
  assert.ok(requested > 10_103 && requested <= 20_000);
  for (const route of ["referral", "unbound"] as const) {
    const f = fixture(route);
    f.round.data[189] = 1;
    f.round.data.writeUInt32LE(30_000, 160);
    const quoteOffset = route === "referral" ? 252 : 156;
    const slotOffset = route === "referral" ? 256 : 160;
    const payoutOffset = route === "referral" ? 272 : 168;
    f.bet.data.writeUInt32LE(requested, quoteOffset);
    f.bet.data.writeBigUInt64LE(130n, slotOffset);
    f.bet.data.writeBigUInt64LE(10_000_000n * BigInt(requested) /
      10_000n, payoutOffset);
    const proof = await readV4BetProof({ connection: rpc(f), programId,
      address: f.address });
    assert.equal(proof.position.outcome, "won");
    assert.equal(proof.position.requestedBps, requested);
  }
});

test("V4 payout evidence rejects fabricated payout and changed account owner", async () => {
  const f = fixture("referral");
  f.bet.data.writeBigUInt64LE(9_000_000n, 272);
  await assert.rejects(readV4BetProof({ connection: rpc(f),
    programId, address: f.address }), /payout differs/);
  f.bet.data.writeBigUInt64LE(10_000_000n, 272);
  f.bet.owner = Keypair.generate().publicKey;
  await assert.rejects(readV4BetProof({ connection: rpc(f),
    programId, address: f.address }), /account or finalized context is invalid/);
});
