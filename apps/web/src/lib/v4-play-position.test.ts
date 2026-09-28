import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { Keypair, PublicKey, type AccountInfo, type Connection } from "@solana/web3.js";
import { readV4PlayPosition, v4PlayPositionAddresses }
  from "./v4-play-position.ts";

const programId = Keypair.generate().publicKey;
const owner = Keypair.generate().publicKey;
const delegate = Keypair.generate().publicKey;
const sponsor = Keypair.generate().publicKey;
const referrer = Keypair.generate().publicKey;
const escrow = Keypair.generate().publicKey;
const epoch = Keypair.generate().publicKey;
const roundId = 17n;
const genesis = "v4-play-position-test-genesis";
const seed = Buffer.alloc(8);
seed.writeBigUInt64LE(roundId);
const [roundAddress, roundBump] = PublicKey.findProgramAddressSync([
  Buffer.from("round"), seed,
], programId);
const [betAddress, betBump] = PublicKey.findProgramAddressSync([
  Buffer.from("play_bet_v4"), roundAddress.toBuffer(), owner.toBuffer(),
], programId);

test("V4 first round uses canonical round-zero PDAs", () => {
  const addresses = v4PlayPositionAddresses(programId, owner, 0n);
  const [expected] = PublicKey.findProgramAddressSync([
    Buffer.from("round"), Buffer.alloc(8),
  ], programId);
  assert.equal(addresses.round.toBase58(), expected.toBase58());
  assert.throws(() => v4PlayPositionAddresses(programId, owner, -1n),
    /identity is invalid/);
});

function account(data: Buffer): AccountInfo<Buffer> {
  return { data, owner: programId, executable: false, lamports: 1_000_000, rentEpoch: 0 };
}

function fixture(roundState: 0 | 1 | 2, requestedBps = 0,
  settled = false, payout = 0n): [AccountInfo<Buffer>, AccountInfo<Buffer>] {
  const r = Buffer.alloc(191);
  createHash("sha256").update("account:Round").digest().copy(r, 0, 0, 8);
  PublicKey.findProgramAddressSync([Buffer.from("vault")], programId)[0]
    .toBuffer().copy(r, 8);
  r.writeBigUInt64LE(roundId, 40);
  r.writeBigUInt64LE(140n, 48);
  r.writeBigUInt64LE(260n, 56);
  r.writeUInt32LE(roundState === 1 ? 16_000 : 0, 160);
  r[189] = roundState;
  r[190] = roundBump;

  const b = Buffer.alloc(298);
  createHash("sha256").update("account:PlayBetV4").digest().copy(b, 0, 0, 8);
  for (const [offset, address] of [
    [8, roundAddress], [40, owner], [72, delegate], [104, sponsor],
    [136, referrer], [168, escrow], [200, epoch],
  ] as const) address.toBuffer().copy(b, offset);
  b.writeBigUInt64LE(10_000_000n, 232);
  b.writeUInt32LE(20_000, 240);
  b.writeBigUInt64LE(20_000_000n, 244);
  b.writeUInt32LE(requestedBps, 252);
  if (requestedBps) b.writeBigUInt64LE(170n, 256);
  b.writeBigUInt64LE(110n, 264);
  b.writeBigUInt64LE(payout, 272);
  b.writeBigUInt64LE(1_000n, 280);
  if (settled) b.writeBigUInt64LE(270n, 288);
  b[296] = settled ? 1 : 0;
  b[297] = betBump;
  return [account(r), account(b)];
}

function rpc(accounts: [AccountInfo<Buffer>, AccountInfo<Buffer> | null],
  slot = 300, network = genesis): Pick<Connection,
  "getGenesisHash" | "getMultipleAccountsInfoAndContext"> {
  return {
    getGenesisHash: async () => network,
    getMultipleAccountsInfoAndContext: async (addresses) => {
      assert.deepEqual(addresses.map((address) => address.toBase58()),
        [roundAddress.toBase58(), betAddress.toBase58()]);
      return { context: { slot }, value: accounts };
    },
  } as Pick<Connection, "getGenesisHash" | "getMultipleAccountsInfoAndContext">;
}

async function read(accounts: [AccountInfo<Buffer>, AccountInfo<Buffer> | null],
  slot = 300) {
  return readV4PlayPosition({ connection: rpc(accounts, slot), programId,
    owner, roundId, expectedGenesisHash: genesis,
    commitment: "finalized" });
}

test("V4 recovery distinguishes open, recorded, awaiting, paid, lost, and refund states", async () => {
  const open = await read(fixture(0), 120);
  assert.equal(open.kind, "present");
  if (open.kind === "present") assert.equal(open.outcome, "open");
  const recorded = await read(fixture(0, 15_700), 180);
  assert.equal(recorded.kind, "present");
  if (recorded.kind === "present") assert.equal(recorded.outcome, "cashout-recorded");
  const awaiting = await read(fixture(1, 15_700), 280);
  assert.equal(awaiting.kind, "present");
  if (awaiting.kind === "present") assert.equal(awaiting.outcome, "awaiting-settlement");
  const won = await read(fixture(1, 15_700, true, 15_700_000n));
  assert.equal(won.kind, "present");
  if (won.kind === "present") {
    assert.equal(won.outcome, "won");
    assert.equal(won.payout, 15_700_000n);
    assert.equal(won.commitment, "finalized");
  }
  const lost = await read(fixture(1, 0, true, 0n));
  assert.equal(lost.kind, "present");
  if (lost.kind === "present") assert.equal(lost.outcome, "lost");
  const refunded = await read(fixture(2, 0, true, 10_000_000n));
  assert.equal(refunded.kind, "present");
  if (refunded.kind === "present") assert.equal(refunded.outcome, "refunded");
});

test("missing V4 account remains ambiguous after a possible rent close", async () => {
  const [round] = fixture(1);
  const result = await read([round, null]);
  assert.equal(result.kind, "missing");
  assert.equal(result.address.toBase58(), betAddress.toBase58());
});

test("V4 recovery rejects wrong network, owner, discriminator, bump, and fabricated payout", async () => {
  await assert.rejects(readV4PlayPosition({ connection: rpc(fixture(1), 300, "wrong-genesis"),
    programId, owner, roundId, expectedGenesisHash: genesis }), /network or account snapshot/);
  const wrongOwner = fixture(1);
  Keypair.generate().publicKey.toBuffer().copy(wrongOwner[1].data, 40);
  await assert.rejects(read(wrongOwner), /PlayBetV4 fields/);
  const wrongDiscriminator = fixture(1);
  wrongDiscriminator[1].data[0] ^= 0xff;
  await assert.rejects(read(wrongDiscriminator), /discriminator/);
  const wrongBump = fixture(1);
  wrongBump[1].data[297] ^= 0xff;
  await assert.rejects(read(wrongBump), /PDA bump/);
  await assert.rejects(read(fixture(1, 15_700, true, 14_000_000n)), /payout differs/);
  await assert.rejects(read(fixture(0, 15_000), 180), /PlayBetV4 fields/);
  await assert.rejects(read(fixture(0, 0, true, 0n)), /PlayBetV4 fields/);
});
