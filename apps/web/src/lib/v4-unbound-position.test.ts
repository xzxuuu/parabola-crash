import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { Keypair, PublicKey, type AccountInfo, type Connection }
  from "@solana/web3.js";
import { readV4UnboundPosition } from "./v4-unbound-position.ts";

const hash = (value: string) => createHash("sha256").update(value).digest();
function fixture() {
  const programId = Keypair.generate().publicKey;
  const owner = Keypair.generate().publicKey;
  const delegate = Keypair.generate().publicKey;
  const sponsor = Keypair.generate().publicKey;
  const seed = Buffer.alloc(8); seed.writeBigUInt64LE(0n);
  const [round, roundBump] = PublicKey.findProgramAddressSync([
    Buffer.from("round"), seed], programId);
  const [bet, betBump] = PublicKey.findProgramAddressSync([
    Buffer.from("play_bet"), round.toBuffer(), owner.toBuffer()], programId);
  const data = (name: string, size: number, bump: number) => {
    const bytes = Buffer.alloc(size);
    hash(`account:${name}`).subarray(0, 8).copy(bytes);
    bytes[size - 1] = bump;
    return bytes;
  };
  const r = data("Round", 191, roundBump);
  PublicKey.findProgramAddressSync([Buffer.from("vault")], programId)[0]
    .toBuffer().copy(r, 8);
  r.writeBigUInt64LE(100n, 48);
  r.writeBigUInt64LE(220n, 56);
  const b = data("PlayBet", 186, betBump);
  for (const [offset, key] of [[8, round], [40, owner], [72, delegate],
    [104, sponsor]] as const) key.toBuffer().copy(b, offset);
  b.writeBigUInt64LE(10_000_000n, 136);
  b.writeUInt32LE(20_000, 144);
  b.writeBigUInt64LE(20_000_000n, 148);
  const account = (bytes: Buffer): AccountInfo<Buffer> => ({ data: bytes,
    owner: programId, executable: false, lamports: 1_000_000,
    rentEpoch: 0 });
  let present = true;
  const connection = {
    getGenesisHash: async () => "unbound-test-genesis",
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[]) => {
      assert.deepEqual(keys.map((key) => key.toBase58()),
        [round, bet].map((key) => key.toBase58()));
      return { context: { slot: 300 }, value: [account(r),
        present ? account(b) : null] };
    },
  } as unknown as Pick<Connection, "getGenesisHash" |
    "getMultipleAccountsInfoAndContext">;
  const input = { connection, programId, owner, roundId: 0n,
    expectedGenesisHash: "unbound-test-genesis" };
  return { input, r, b, setPresent: (value: boolean) => { present = value; } };
}

test("unbound position reports a verified open legacy PlayBet and missing account", async () => {
  const f = fixture();
  const open = await readV4UnboundPosition(f.input);
  assert.equal(open.kind, "present");
  if (open.kind === "present") {
    assert.equal(open.outcome, "open");
    assert.equal(open.stake, 10_000_000n);
  }
  f.setPresent(false);
  assert.equal((await readV4UnboundPosition(f.input)).kind, "missing");
});

test("unbound position checks recorded quote and automatic payout", async () => {
  const f = fixture();
  f.b.writeUInt32LE(10_103, 156);
  f.b.writeBigUInt64LE(101n, 160);
  assert.equal((await readV4UnboundPosition(f.input)).kind, "present");
  f.r[189] = 1;
  f.r.writeUInt32LE(12_000, 160);
  f.b.writeBigUInt64LE(10_103_000n, 168);
  f.b.writeBigUInt64LE(240n, 176);
  f.b[184] = 1;
  const settled = await readV4UnboundPosition(f.input);
  assert.equal(settled.kind, "present");
  if (settled.kind === "present") assert.equal(settled.outcome, "won");
  f.b.writeBigUInt64LE(10_104_000n, 168);
  await assert.rejects(readV4UnboundPosition(f.input), /payout differs/);
});
