import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Keypair, PublicKey, SystemProgram, type Connection } from "@solana/web3.js";
import { readFinalizedPlayCashout } from "./play-cashout-recovery.ts";

function fixture(requestedBps = 11_250, cashoutSlot = 222) {
  const programId = Keypair.generate().publicKey;
  const player = Keypair.generate().publicKey;
  const round = Keypair.generate().publicKey;
  const [betAddress, bump] = PublicKey.findProgramAddressSync(
    [new TextEncoder().encode("play_bet"), round.toBytes(), player.toBytes()], programId,
  );
  const data = Buffer.alloc(186);
  createHash("sha256").update("account:PlayBet").digest().subarray(0, 8).copy(data);
  let at = 8;
  for (const key of [round, player, Keypair.generate().publicKey, Keypair.generate().publicKey]) {
    key.toBuffer().copy(data, at); at += 32;
  }
  data.writeBigUInt64LE(10_000_000n, at); at += 8;
  data.writeUInt32LE(20_000, at); at += 4;
  data.writeBigUInt64LE(20_000_000n, at); at += 8;
  data.writeUInt32LE(requestedBps, at); at += 4;
  data.writeBigUInt64LE(BigInt(cashoutSlot), at); at += 8;
  data.writeBigUInt64LE(0n, at); at += 8;
  data.writeBigUInt64LE(0n, at); at += 8;
  data[at++] = 0;
  data[at++] = bump;
  assert.equal(at, 186);
  let account: { owner: PublicKey; data: Buffer; executable: boolean; lamports: number; rentEpoch: number } | null =
    { owner: programId, data, executable: false, lamports: 2_000_000, rentEpoch: 0 };
  let commitment: unknown;
  let fail = false;
  const connection = {
    getAccountInfoAndContext: async (_address: PublicKey, given: unknown) => {
      commitment = given;
      if (fail) throw new Error("RPC unavailable");
      return { context: { slot: 300 }, value: account };
    },
  } as unknown as Pick<Connection, "getAccountInfoAndContext">;
  return {
    connection, programId, player, round, betAddress, data,
    get commitment() { return commitment; },
    setOwner(owner: PublicKey) { if (account) account.owner = owner; },
    setAccountAbsent() { account = null; },
    setFailure() { fail = true; },
  };
}

test("a failed wallet fallback recognizes a finalized cashout on the exact PlayBet", async () => {
  const f = fixture();
  assert.deepEqual(await readFinalizedPlayCashout(f.connection, f.programId, f.betAddress, f.round, f.player),
    { kind: "recorded", requestedBps: 11_250 });
  assert.equal(f.commitment, "finalized");
});

test("a finalized account without a request does not claim cashout success", async () => {
  const f = fixture(0, 0);
  assert.deepEqual(await readFinalizedPlayCashout(f.connection, f.programId, f.betAddress, f.round, f.player),
    { kind: "unrecorded" });
});

test("wrong owner, wrong account address, and inconsistent quote remain unknown", async () => {
  const f = fixture();
  f.setOwner(SystemProgram.programId);
  assert.deepEqual(await readFinalizedPlayCashout(f.connection, f.programId, f.betAddress, f.round, f.player),
    { kind: "unknown" });
  f.setOwner(f.programId);
  assert.deepEqual(await readFinalizedPlayCashout(f.connection, f.programId, Keypair.generate().publicKey, f.round, f.player),
    { kind: "unknown" });
  f.data.writeUInt32LE(30_000, 156);
  assert.deepEqual(await readFinalizedPlayCashout(f.connection, f.programId, f.betAddress, f.round, f.player),
    { kind: "unknown" });
});

test("missing or unreadable finalized account remains unknown", async () => {
  const missing = fixture();
  missing.setAccountAbsent();
  assert.deepEqual(await readFinalizedPlayCashout(missing.connection, missing.programId, missing.betAddress, missing.round, missing.player),
    { kind: "unknown" });
  const failed = fixture();
  failed.setFailure();
  assert.deepEqual(await readFinalizedPlayCashout(failed.connection, failed.programId, failed.betAddress, failed.round, failed.player),
    { kind: "unknown" });
});
