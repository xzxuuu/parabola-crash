import assert from "node:assert/strict";
import test from "node:test";
import { PublicKey, SystemProgram, type AccountInfo } from "@solana/web3.js";
import { assertPayableReferralAccount } from "./referral-recipient.ts";

const recipient: AccountInfo<Buffer> = {
  data: Buffer.alloc(0), executable: false, lamports: 900_000,
  owner: SystemProgram.programId, rentEpoch: 0,
};

test("an irreversible invite binding requires a funded System wallet recipient", () => {
  assert.doesNotThrow(() => assertPayableReferralAccount(recipient, 890_880));
  assert.throws(() => assertPayableReferralAccount(null, 890_880), /funded SOL wallet/);
  assert.throws(() => assertPayableReferralAccount({ ...recipient, lamports: 1 }, 890_880), /funded SOL wallet/);
  assert.throws(() => assertPayableReferralAccount({ ...recipient, executable: true }, 890_880), /funded SOL wallet/);
  assert.throws(() => assertPayableReferralAccount({ ...recipient, data: Buffer.alloc(1) }, 890_880), /funded SOL wallet/);
  assert.throws(() => assertPayableReferralAccount({ ...recipient,
    owner: new PublicKey("SysvarC1ock11111111111111111111111111111111") }, 890_880), /funded SOL wallet/);
  assert.throws(() => assertPayableReferralAccount(recipient, 0), /rent requirement/);
});
