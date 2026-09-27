import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { inspectSponsoredPlayTransaction, PlayRelayPolicyError } from "../src/play-relay-policy.ts";

const sponsor = Keypair.generate();
const delegate = Keypair.generate();
const programId = Keypair.generate().publicKey;
const blockhash = Keypair.generate().publicKey.toBase58();

function gameInstruction(name: string, signer = delegate.publicKey): TransactionInstruction {
  return new TransactionInstruction({
    programId,
    keys: [{ pubkey: signer, isSigner: true, isWritable: false }],
    data: createHash("sha256").update(`global:${name}`).digest().subarray(0, 8),
  });
}

function partiallySigned(instructions: TransactionInstruction[], signer = delegate): Buffer {
  const transaction = new Transaction({ feePayer: sponsor.publicKey, recentBlockhash: blockhash });
  transaction.add(...instructions);
  transaction.partialSign(signer);
  return transaction.serialize({ requireAllSignatures: false, verifySignatures: false });
}

test("accepts one session-signed play action with bounded sponsored fees", () => {
  const raw = partiallySigned([
    ComputeBudgetProgram.setComputeUnitLimit({ units: 250_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 8_000 }),
    gameInstruction("request_play_cashout"),
  ]);
  const inspected = inspectSponsoredPlayTransaction(raw, sponsor.publicKey, programId);
  assert.equal(inspected.action, "request_play_cashout");
  assert.equal(inspected.delegate.toBase58(), delegate.publicKey.toBase58());
  assert.equal(inspected.estimatedMaximumFeeLamports, 12_000);
});

test("rejects sponsor-draining extra instructions and high priority fees", () => {
  const transfer = SystemProgram.transfer({ fromPubkey: sponsor.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 });
  assert.throws(() => inspectSponsoredPlayTransaction(partiallySigned([gameInstruction("place_play_bet"), transfer]), sponsor.publicKey, programId), PlayRelayPolicyError);
  const excessivePrice = partiallySigned([
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000 }),
    gameInstruction("place_play_bet"),
  ]);
  assert.throws(() => inspectSponsoredPlayTransaction(excessivePrice, sponsor.publicKey, programId), /priority fee/);
});

test("rejects arbitrary Crash instructions and invalid delegate signatures", () => {
  assert.throws(() => inspectSponsoredPlayTransaction(partiallySigned([gameInstruction("withdraw_play")]), sponsor.publicKey, programId), /not eligible/);
  const raw = partiallySigned([gameInstruction("place_play_bet")]);
  raw[raw.length - 1] ^= 1;
  assert.throws(() => inspectSponsoredPlayTransaction(raw, sponsor.publicKey, programId), PlayRelayPolicyError);
});

test("requires the configured sponsor, program, and session signer", () => {
  const raw = partiallySigned([gameInstruction("place_play_bet")]);
  assert.throws(() => inspectSponsoredPlayTransaction(raw, Keypair.generate().publicKey, programId), /fee payer/);
  assert.throws(() => inspectSponsoredPlayTransaction(raw, sponsor.publicKey, PublicKey.default), /exactly one Crash/);
  const otherSigner = Keypair.generate();
  const unexpected = partiallySigned([gameInstruction("place_play_bet", otherSigner.publicKey)], otherSigner);
  // A different valid delegate signature is allowed at this layer; the caller
  // must compare it with the on-chain PlaySession before sponsoring.
  assert.equal(inspectSponsoredPlayTransaction(unexpected, sponsor.publicKey, programId).delegate.toBase58(), otherSigner.publicKey.toBase58());
});
