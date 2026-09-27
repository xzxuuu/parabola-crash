import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Idl } from "@coral-xyz/anchor";
import { PublicKey, type AccountInfo } from "@solana/web3.js";
import { validatePlayAccountSnapshot } from "./play-account-snapshot.ts";

const idl = JSON.parse(readFileSync(new URL("../../../../packages/idl/crash_bankroll.json", import.meta.url), "utf8")) as Idl;
const owner = new PublicKey(Buffer.alloc(32, 1));
const programId = new PublicKey(Buffer.alloc(32, 2));

test("only a validated absent PlayAccount can be shown as zero balance", () => {
  assert.deepEqual(validatePlayAccountSnapshot(null, null, idl, programId, owner), { balance: null, grant: null });
  const snapshot = validatePlayAccountSnapshot({ owner, balance: "0", total_funded: "50000000" }, null, idl, programId, owner);
  assert.deepEqual(snapshot.balance, { balance: 0n, totalFunded: 50_000_000n });
});

test("corrupt owner or balance cannot establish a verified PlayAccount snapshot", () => {
  const other = new PublicKey(Buffer.alloc(32, 3));
  assert.throws(() => validatePlayAccountSnapshot({ owner: other, balance: "0", total_funded: "0" }, null, idl, programId, owner), /owner differs/);
  assert.throws(() => validatePlayAccountSnapshot({ owner, balance: "NaN", total_funded: "0" }, null, idl, programId, owner), /Play Balance is missing/);
  assert.throws(() => validatePlayAccountSnapshot({ owner, balance: "18446744073709551616", total_funded: "0" }, null, idl, programId, owner), /Play Balance is invalid/);
});

test("a malformed PlaySession cannot leave a partially verified balance", () => {
  const invalidSession: AccountInfo<Buffer> = {
    data: Buffer.alloc(8), owner: programId, executable: false, lamports: 1_000_000, rentEpoch: 0,
  };
  assert.throws(() => validatePlayAccountSnapshot({ owner, balance: "10000000", total_funded: "10000000" }, invalidSession, idl, programId, owner));
});
