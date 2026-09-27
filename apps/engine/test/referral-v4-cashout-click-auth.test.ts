import assert from "node:assert/strict";
import { createPrivateKey, sign } from "node:crypto";
import test from "node:test";
import { Keypair } from "@solana/web3.js";
import { SourceOnlyV4CashoutClickAuth,
  type V4CashoutClickScope }
  from "../src/referral-v4-cashout-click-auth.ts";

const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");
function fixture() {
  const delegate = Keypair.generate();
  const scope: V4CashoutClickScope = {
    placementKey: JSON.stringify(["placement", 1]),
    round: Keypair.generate().publicKey.toBase58(),
    playBet: Keypair.generate().publicKey.toBase58(),
    owner: Keypair.generate().publicKey.toBase58(),
    delegate: delegate.publicKey.toBase58(),
    signedTransactionSha256: "ab".repeat(32),
  };
  const privateKey = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519,
      Buffer.from(delegate.secretKey.subarray(0, 32))]),
    format: "der", type: "pkcs8",
  });
  const signMessage = (message: string) => sign(null,
    Buffer.from(message, "utf8"), privateKey).toString("base64url");
  return { scope, signMessage };
}

test("V4 click requires one exact delegate signature for one ticket", () => {
  const f = fixture();
  const auth = new SourceOnlyV4CashoutClickAuth();
  const challenge = auth.issue(f.scope, 1_000);
  assert.deepEqual(JSON.parse(challenge.message).slice(4, 10), [
    f.scope.placementKey, f.scope.round, f.scope.playBet,
    f.scope.owner, f.scope.delegate, f.scope.signedTransactionSha256,
  ]);
  const signature = f.signMessage(challenge.message);
  assert.throws(() => auth.consume(challenge.nonce, signature,
    { ...f.scope, signedTransactionSha256: "cd".repeat(32) }, 1_001),
  /stale or mismatched/);
  assert.throws(() => auth.consume(challenge.nonce, "A".repeat(86),
    f.scope, 1_001), /signature.*invalid/);
  auth.consume(challenge.nonce, signature, f.scope, 1_001);
  assert.throws(() => auth.consume(challenge.nonce, signature,
    f.scope, 1_002), /stale or mismatched/);
});

test("V4 click keeps one prior challenge during refresh, then consumes the placement", () => {
  const f = fixture();
  const auth = new SourceOnlyV4CashoutClickAuth();
  const first = auth.issue(f.scope, 1_000);
  const second = auth.issue(f.scope, 1_100);
  auth.consume(first.nonce, f.signMessage(first.message), f.scope, 1_101);
  assert.throws(() => auth.consume(second.nonce,
    f.signMessage(second.message), f.scope, 1_102), /stale or mismatched/);
  const third = auth.issue(f.scope, 2_000);
  const fourth = auth.issue(f.scope, 2_100);
  const fifth = auth.issue(f.scope, 2_200);
  assert.throws(() => auth.consume(third.nonce,
    f.signMessage(third.message), f.scope, 2_201), /stale or mismatched/);
  auth.consume(fourth.nonce, f.signMessage(fourth.message), f.scope, 2_201);
  assert.throws(() => auth.consume(fifth.nonce,
    f.signMessage(fifth.message), f.scope, 2_202), /stale or mismatched/);
});

test("V4 click challenge expiry and revocation fail closed", () => {
  const f = fixture();
  const auth = new SourceOnlyV4CashoutClickAuth();
  const first = auth.issue(f.scope, 1_000);
  assert.throws(() => auth.consume(first.nonce,
    f.signMessage(first.message), f.scope, 31_100), /stale or mismatched/);
  const third = auth.issue(f.scope, 31_101);
  auth.revoke(f.scope.placementKey);
  assert.throws(() => auth.consume(third.nonce,
    f.signMessage(third.message), f.scope, 31_102), /stale or mismatched/);
});
