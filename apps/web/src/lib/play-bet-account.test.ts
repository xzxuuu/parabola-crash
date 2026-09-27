import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { PublicKey } from "@solana/web3.js";
import { decodePlayBetAccount, PLAY_BET_ACCOUNT_BYTES } from "./play-bet-account.ts";

const le64 = (value: bigint) => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(value); return bytes; };
const le32 = (value: number) => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); return bytes; };

test("V2 bet proof decoder reads the immutable player, request, and settled payout", () => {
  const bytes = Buffer.concat([
    createHash("sha256").update("account:PlayBet").digest().subarray(0, 8),
    Buffer.alloc(32, 1), Buffer.alloc(32, 2), Buffer.alloc(32, 3), Buffer.alloc(32, 4),
    le64(10_000_000n), le32(60_000), le64(60_000_000n), le32(11_025),
    le64(123n), le64(11_025_000n), le64(201n), Buffer.from([1, 254]),
  ]);
  assert.equal(bytes.length, PLAY_BET_ACCOUNT_BYTES);
  const account = decodePlayBetAccount(bytes);
  assert.ok(account.round.equals(new PublicKey(Buffer.alloc(32, 1))));
  assert.ok(account.player.equals(new PublicKey(Buffer.alloc(32, 2))));
  assert.equal(account.stake, "10000000");
  assert.equal(account.requestedBps, 11_025);
  assert.equal(account.payout, "11025000");
  assert.equal(account.settledSlot, "201");
  assert.equal(account.settled, true);
  assert.equal(account.bump, 254);
  assert.throws(() => decodePlayBetAccount(bytes.subarray(0, -1)), /not a V2/);
  bytes[184] = 2;
  assert.throws(() => decodePlayBetAccount(bytes), /invalid settled/);
});
