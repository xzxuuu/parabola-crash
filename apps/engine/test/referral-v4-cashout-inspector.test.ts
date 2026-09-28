import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram,
  Transaction, TransactionInstruction, type AccountMeta } from "@solana/web3.js";
import { inspectV4SponsoredCashout }
  from "../src/referral-v4-cashout-inspector.ts";

const program = Keypair.generate().publicKey;
const sponsor = Keypair.generate();
const delegate = Keypair.generate();
const owner = Keypair.generate().publicKey;
const roundId = 12n;
const disc = createHash("sha256").update("global:request_referral_play_cashout_v4")
  .digest().subarray(0, 8);
const abi = [["round", false, false], ["play_bet_v4", true, false],
  ["session", false, false], ["authority", false, true],
  ["sponsor", true, true]] as const;
const idl = Buffer.from(JSON.stringify({ address: program.toBase58(),
  metadata: { name: "crash_bankroll" }, instructions: [{
    name: "request_referral_play_cashout_v4", discriminator: [...disc],
    accounts: abi.map(([name, writable, signer]) => ({ name, writable, signer })),
    args: [],
  }],
}));
const pins = { genesisHash: Keypair.generate().publicKey.toBase58(), programId: program,
  programDataSha256: "a".repeat(64),
  idlSha256: createHash("sha256").update(idl).digest("hex"), idlBytes: idl };
const expected = { sponsor: sponsor.publicKey, owner, delegate: delegate.publicKey, roundId };

function pda(seed: string, ...parts: Buffer[]): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from(seed), ...parts], program)[0];
}
function keys(): AccountMeta[] {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(roundId);
  const round = pda("round", bytes);
  const pubkeys = [round, pda("play_bet_v4", round.toBuffer(), owner.toBuffer()),
    pda("play_session", owner.toBuffer()), delegate.publicKey, sponsor.publicKey];
  return pubkeys.map((pubkey, index) => ({ pubkey, isWritable: abi[index]![1],
    isSigner: abi[index]![2] }));
}
function signedRequest(accountKeys = keys(), data = disc,
  prefix: TransactionInstruction[] = []): Buffer {
  const tx = new Transaction({ feePayer: sponsor.publicKey,
    recentBlockhash: Keypair.generate().publicKey.toBase58() });
  tx.add(...prefix, new TransactionInstruction({
    programId: program, keys: accountKeys, data,
  }));
  tx.partialSign(delegate);
  return tx.serialize({ requireAllSignatures: false, verifySignatures: false });
}

test("source-only V4 cashout accepts exact delegate authority and bounded priority fee", () => {
  const raw = signedRequest(keys(), disc, [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 250_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 8_000 }),
  ]);
  const result = inspectV4SponsoredCashout(raw, pins, expected);
  assert.equal(result.maximumFeeLamports, 12_000n);
  assert.equal(result.round, keys()[0]!.pubkey.toBase58());
  assert.equal(result.playBet, keys()[1]!.pubkey.toBase58());
  assert.equal(result.session, keys()[2]!.pubkey.toBase58());
  assert.equal("send" in result, false);
});

test("source-only V4 cashout refuses altered IDL, bet, signer, or extra instruction", () => {
  assert.throws(() => inspectV4SponsoredCashout(signedRequest(), {
    ...pins, idlSha256: "b".repeat(64),
  }, expected), /candidate pins/);
  const malformedIdl = Buffer.from("null");
  assert.throws(() => inspectV4SponsoredCashout(signedRequest(), {
    ...pins, idlBytes: malformedIdl,
    idlSha256: createHash("sha256").update(malformedIdl).digest("hex"),
  }, expected), /candidate IDL identity/);
  const wrongBet = keys();
  wrongBet[1] = { ...wrongBet[1]!, pubkey: Keypair.generate().publicKey };
  assert.throws(() => inspectV4SponsoredCashout(signedRequest(wrongBet), pins, expected),
    /account 1 differs/);
  const wrongAuthority = keys();
  wrongAuthority[3] = { ...wrongAuthority[3]!, isWritable: true };
  assert.throws(() => inspectV4SponsoredCashout(signedRequest(wrongAuthority), pins, expected),
    /account 3 differs/);
  assert.throws(() => inspectV4SponsoredCashout(
    signedRequest(keys(), Buffer.concat([disc, Buffer.from([0])])), pins, expected),
  /cashout instruction or arguments/);
  assert.throws(() => inspectV4SponsoredCashout(signedRequest(keys(), disc, [
    SystemProgram.transfer({ fromPubkey: sponsor.publicKey,
      toPubkey: Keypair.generate().publicKey, lamports: 1 }),
  ]), pins, expected), /unexpected instruction/);
  assert.throws(() => inspectV4SponsoredCashout(signedRequest(keys(), disc, [
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10_001 }),
  ]), pins, expected), /priority fee/);
  const alreadySponsored = Transaction.from(signedRequest());
  alreadySponsored.partialSign(sponsor);
  assert.throws(() => inspectV4SponsoredCashout(alreadySponsored.serialize(), pins, expected),
    /sponsor\/delegate signatures differ/);
});

test("unbound cashout accepts only the legacy PlayBet instruction and PDA", () => {
  const action = "request_play_cashout";
  const unboundDisc = createHash("sha256").update(`global:${action}`)
    .digest().subarray(0, 8);
  const unboundAbi = [["round", false, false], ["play_bet", true, false],
    ["session", false, false], ["authority", false, true],
    ["sponsor", true, true]] as const;
  const unboundIdl = Buffer.from(JSON.stringify({ address: program.toBase58(),
    metadata: { name: "crash_bankroll" }, instructions: [{
      name: action, discriminator: [...unboundDisc],
      accounts: unboundAbi.map(([name, writable, signer]) => ({
        name, writable, signer })), args: [],
    }],
  }));
  const unboundPins = { ...pins, idlBytes: unboundIdl,
    idlSha256: createHash("sha256").update(unboundIdl).digest("hex") };
  const round = keys()[0]!.pubkey;
  const unboundKeys = keys();
  unboundKeys[1] = { ...unboundKeys[1]!,
    pubkey: pda("play_bet", round.toBuffer(), owner.toBuffer()) };
  const unboundExpected = { ...expected, routeKind: "unbound" as const };
  const raw = signedRequest(unboundKeys, unboundDisc);
  const result = inspectV4SponsoredCashout(raw, unboundPins, unboundExpected);
  assert.equal(result.routeKind, "unbound");
  assert.equal(result.playBet, unboundKeys[1]!.pubkey.toBase58());
  assert.throws(() => inspectV4SponsoredCashout(raw, unboundPins, expected),
    /candidate cashout ABI differs/);
  assert.throws(() => inspectV4SponsoredCashout(
    signedRequest(unboundKeys, disc), unboundPins, unboundExpected),
  /cashout instruction or arguments differ/);
});
