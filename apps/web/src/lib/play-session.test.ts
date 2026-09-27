import assert from "node:assert/strict";
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { BN, BorshAccountsCoder, type Idl } from "@coral-xyz/anchor";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, type Connection } from "@solana/web3.js";
import {
  InMemoryPlaySession, decodePlaySessionGrant, playAccountPda, playBetPda, playSessionPda, readVerifiedPlaySessionGrant,
  type PlaySessionAction, type PlaySessionGrant,
} from "./play-session.ts";

const programId = Keypair.generate().publicKey;
const owner = Keypair.generate().publicKey;
const sponsor = Keypair.generate();
const round = Keypair.generate().publicKey;
const genesisHash = "local-test-genesis";
const blockhash = Keypair.generate().publicKey.toBase58();
const generatedIdl = new URL("../../../../packages/idl/crash_bankroll.v2.preview.json", import.meta.url);

function session() {
  return new InMemoryPlaySession({
    programId, owner, genesisHash, expiresAtSlot: 300n,
    maxStake: 20_000_000n, maxCumulativeStake: 100_000_000n,
  }, 100n);
}

function grant(client: InMemoryPlaySession, changes: Partial<PlaySessionGrant> = {}): PlaySessionGrant {
  return {
    owner, delegate: client.delegate, expiresAtSlot: 300n,
    maxStake: 20_000_000n, maxCumulativeStake: 100_000_000n,
    usedStake: 10_000_000n, active: true, ...changes,
  };
}

function data(name: string, args: Uint8Array = new Uint8Array()): Buffer {
  const hash = createHash("sha256").update(`global:${name}`).digest();
  return Buffer.concat([hash.subarray(0, 8), args]);
}

function placeAction(stake = 10_000_000n): Extract<PlaySessionAction, { kind: "place" }> {
  return { kind: "place", round, roundStartSlot: 140n, roundEndSlot: 260n, stake, maxCashoutBps: 20_000 };
}

function cashoutAction(): Extract<PlaySessionAction, { kind: "cashout" }> {
  return { kind: "cashout", round, roundStartSlot: 100n, roundEndSlot: 260n, betMaxCashoutBps: 20_000, betRequestedBps: 0 };
}

function placeTransaction(client: InMemoryPlaySession, action = placeAction(), extras: TransactionInstruction[] = []): Transaction {
  const args = Buffer.alloc(12);
  args.writeBigUInt64LE(action.stake, 0);
  args.writeUInt32LE(action.maxCashoutBps, 8);
  return new Transaction().add(...extras, new TransactionInstruction({
    programId,
    data: data("place_play_bet", args),
    keys: [
      { pubkey: PublicKey.findProgramAddressSync([new TextEncoder().encode("vault")], programId)[0], isSigner: false, isWritable: true },
      { pubkey: round, isSigner: false, isWritable: true },
      { pubkey: playAccountPda(programId, owner), isSigner: false, isWritable: true },
      { pubkey: playSessionPda(programId, owner), isSigner: false, isWritable: true },
      { pubkey: playBetPda(programId, round, owner), isSigner: false, isWritable: true },
      { pubkey: client.delegate, isSigner: true, isWritable: false },
      { pubkey: sponsor.publicKey, isSigner: true, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
  }));
}

function cashoutTransaction(client: InMemoryPlaySession): Transaction {
  return new Transaction().add(new TransactionInstruction({
    programId,
    data: data("request_play_cashout"),
    keys: [
      { pubkey: round, isSigner: false, isWritable: false },
      { pubkey: playBetPda(programId, round, owner), isSigner: false, isWritable: true },
      { pubkey: playSessionPda(programId, owner), isSigner: false, isWritable: false },
      { pubkey: client.delegate, isSigner: true, isWritable: false },
      { pubkey: sponsor.publicKey, isSigner: true, isWritable: true },
    ],
  }));
}

function request(client: InMemoryPlaySession, transaction: Transaction, action: PlaySessionAction, changes: Record<string, unknown> = {}) {
  return {
    transaction, action, sponsor: sponsor.publicKey, blockhash,
    lastValidBlockHeight: 10_000, observedSlot: 110n, observedGenesisHash: genesisHash,
    grant: grant(client), ...changes,
  };
}

test("session exposes only public authorization arguments and deterministic owner PDAs", () => {
  const client = session();
  assert.equal(client.authorizationArgs.delegate.toBase58(), client.delegate.toBase58());
  assert.equal(client.authorizationArgs.playAccount.toBase58(), playAccountPda(programId, owner).toBase58());
  assert.equal(client.authorizationArgs.sessionAccount.toBase58(), playSessionPda(programId, owner).toBase58());
  assert.equal(client.authorizationArgs.maxCumulativeStake, 100_000_000n);
  assert.notEqual(client.delegate.toBase58(), owner.toBase58());
  client.dispose();
});

test("activation rejects mismatched, expired, revoked, or broader grants", () => {
  const client = session();
  assert.throws(() => client.activate(grant(client, { delegate: Keypair.generate().publicKey }), 110n), /inactive or belongs/);
  assert.throws(() => client.activate(grant(client, { active: false }), 110n), /inactive or belongs/);
  assert.throws(() => client.activate(grant(client, { expiresAtSlot: 301n }), 110n), /broader/);
  assert.throws(() => client.activate(grant(client, { maxCumulativeStake: 100_000_001n }), 110n), /broader/);
  assert.throws(() => client.activate(grant(client), 301n), /expired/);
  client.activate(grant(client), 110n);
  client.dispose();
});

test("a sponsored placement has only delegate and sponsor signatures and can be co-signed without changing bytes", async () => {
  const client = session();
  client.activate(grant(client), 110n);
  const action = placeAction();
  const prepared = await client.prepareSponsoredTransaction(request(client,
    placeTransaction(client, action, [ComputeBudgetProgram.setComputeUnitLimit({ units: 120_000 })]), action));
  assert.equal(prepared.action, "place");
  assert.equal(prepared.sponsor, sponsor.publicKey.toBase58());
  assert.equal(prepared.delegate, client.delegate.toBase58());
  assert.match(prepared.messageSha256, /^[0-9a-f]{64}$/);
  const transaction = Transaction.from(prepared.serializedTransaction);
  assert.equal(transaction.feePayer?.toBase58(), sponsor.publicKey.toBase58());
  assert.equal(transaction.recentBlockhash, blockhash);
  assert.equal(transaction.signatures.filter((signature) => signature.signature).length, 1);
  assert.equal(transaction.verifySignatures(false), true);
  transaction.partialSign(sponsor);
  assert.equal(transaction.verifySignatures(), true);
  client.dispose();
});

test("sponsored cashout signs the same scoped session without a wallet popup", async () => {
  const client = session();
  client.activate(grant(client), 110n);
  const prepared = await client.prepareSponsoredTransaction(request(client, cashoutTransaction(client), cashoutAction()));
  assert.equal(prepared.action, "cashout");
  assert.equal(Transaction.from(prepared.serializedTransaction).verifySignatures(false), true);
  await assert.rejects(client.prepareSponsoredTransaction(request(client, cashoutTransaction(client),
    { ...cashoutAction(), betRequestedBps: 11_000 })), /already requested/);
  await assert.rejects(client.prepareSponsoredTransaction(request(client, cashoutTransaction(client),
    { ...cashoutAction(), betMaxCashoutBps: 10_103 })), /past this bet/);
  await assert.rejects(client.prepareSponsoredTransaction(request(client, cashoutTransaction(client), cashoutAction(),
    { observedSlot: 100n })), /window is closed/);
  client.dispose();
});

test("V4 click proof signs only the exact prepared bet and ticket", () => {
  const client = session();
  client.activate(grant(client), 110n);
  const playBet = Keypair.generate().publicKey;
  const placementKey = JSON.stringify(["placement", 1]);
  const signedTransactionSha256 = "ab".repeat(32);
  const nonce = randomBytes(32).toString("base64url");
  const expiresAtMs = Date.now() + 20_000;
  const expected = { placementKey, round, playBet,
    signedTransactionSha256 };
  const message = JSON.stringify(["Parabola V4 cashout click", 1,
    genesisHash, programId.toBase58(), placementKey,
    round.toBase58(), playBet.toBase58(), owner.toBase58(),
    client.delegate.toBase58(), signedTransactionSha256,
    nonce, expiresAtMs]);
  const challenge = { nonce, message, expiresAtMs, placementKey,
    round: round.toBase58(), playBet: playBet.toBase58(),
    owner: owner.toBase58(), delegate: client.delegate.toBase58(),
    signedTransactionSha256 };
  const proof = client.signV4CashoutClick(challenge, expected);
  const key = createPublicKey({ key: Buffer.concat([
    Buffer.from("302a300506032b6570032100", "hex"),
    client.delegate.toBuffer(),
  ]), format: "der", type: "spki" });
  assert.ok(verify(null, Buffer.from(message, "utf8"), key,
    Buffer.from(proof.delegateSignatureBase64url, "base64url")));
  assert.throws(() => client.signV4CashoutClick(challenge,
    { ...expected, signedTransactionSha256: "cd".repeat(32) }),
  /differs from the verified position/);
  assert.throws(() => client.signV4CashoutClick(
    { ...challenge, expiresAtMs: Date.now() - 1 }, expected),
  /invalid or expired/);
  client.deactivate();
  assert.throws(() => client.signV4CashoutClick(challenge, expected),
    /Authorize and verify/);
  client.dispose();
});

test("placement fails closed on stale network, round, limit, or instruction bytes", async () => {
  const client = session();
  client.activate(grant(client), 110n);
  const action = placeAction();
  await assert.rejects(client.prepareSponsoredTransaction(request(client, placeTransaction(client, action), action,
    { observedGenesisHash: "another-cluster" })), /network differs/);
  await assert.rejects(client.prepareSponsoredTransaction(request(client, placeTransaction(client, action),
    { ...action, roundEndSlot: 301n })), /through the round end/);
  await assert.rejects(client.prepareSponsoredTransaction(request(client, placeTransaction(client, action), action,
    { grant: grant(client, { usedStake: 95_000_000n }) })), /exceeds the authorized/);
  await assert.rejects(client.prepareSponsoredTransaction(request(client, placeTransaction(client, action),
    { ...action, stake: 11_000_000n })), /differs from the reviewed stake/);
  await assert.rejects(client.prepareSponsoredTransaction(request(client, placeTransaction(client, action), action,
    { observedSlot: 299n, minRemainingSlots: 2n })), /expire before inclusion/);
  client.dispose();
});

test("extra instructions, signer changes, wrong fee payer, and disposal cannot leak authority", async () => {
  const client = session();
  client.activate(grant(client), 110n);
  const action = placeAction();
  const transfer = SystemProgram.transfer({ fromPubkey: sponsor.publicKey, toPubkey: owner, lamports: 1 });
  await assert.rejects(client.prepareSponsoredTransaction(request(client, placeTransaction(client, action, [transfer]), action)),
    /only one play action/);
  const wrongPayer = placeTransaction(client, action);
  wrongPayer.feePayer = owner;
  await assert.rejects(client.prepareSponsoredTransaction(request(client, wrongPayer, action)), /different fee payer/);
  const changedSigner = placeTransaction(client, action);
  changedSigner.instructions[0].keys[5].isSigner = false;
  await assert.rejects(client.prepareSponsoredTransaction(request(client, changedSigner, action)), /unexpected account or signer flag/);
  client.deactivate();
  await assert.rejects(client.prepareSponsoredTransaction(request(client, placeTransaction(client, action), action)), /Authorize and verify/);
  client.dispose();
  assert.throws(() => client.activate(grant(client), 110n), /disposed/);
});

test("a wallet or network change disposes the key and prevents later signing", async () => {
  const client = session();
  client.activate(grant(client), 110n);
  assert.equal(client.retainOnlyForContext(owner, programId, genesisHash), true);
  assert.equal(client.retainOnlyForContext(owner, programId, "other-genesis"), false);
  const action = placeAction();
  await assert.rejects(client.prepareSponsoredTransaction(request(client, placeTransaction(client, action), action)), /disposed|Authorize and verify/);
});

test("generated V2 IDL matches the sponsored instruction and PlaySession account layout", { skip: !existsSync(generatedIdl) }, async () => {
  const idl = JSON.parse(readFileSync(generatedIdl, "utf8")) as Idl;
  for (const [name, accountNames] of [
    ["place_play_bet", ["vault", "round", "play", "session", "play_bet", "delegate", "sponsor", "system_program"]],
    ["request_play_cashout", ["round", "play_bet", "session", "authority", "sponsor"]],
  ] as const) {
    const instruction = idl.instructions.find((item) => item.name === name);
    assert.ok(instruction, `${name} is missing from the generated IDL`);
    assert.deepEqual(instruction.accounts.map((account) => account.name), accountNames);
    assert.deepEqual(instruction.discriminator, Array.from(data(name).subarray(0, 8)));
  }
  const coder = new BorshAccountsCoder(idl);
  const client = session();
  const [address, bump] = PublicKey.findProgramAddressSync([new TextEncoder().encode("play_session"), owner.toBytes()], programId);
  const accountData = await coder.encode("PlaySession", {
    owner, delegate: client.delegate, expires_at_slot: new BN(300), max_stake: new BN(20_000_000),
    max_cumulative_stake: new BN(100_000_000), used_stake: new BN(10_000_000), active: true, bump,
  });
  const accountInfo = { data: accountData, owner: programId, executable: false, lamports: 1, rentEpoch: 0 };
  const decoded = decodePlaySessionGrant(idl, programId, owner, address, accountInfo);
  assert.equal(decoded.expiresAtSlot, 300n);
  assert.equal(decoded.usedStake, 10_000_000n);
  assert.equal(decoded.delegate.toBase58(), client.delegate.toBase58());
  assert.throws(() => decodePlaySessionGrant(idl, programId, owner, address, { ...accountInfo, owner: sponsor.publicKey }), /not owned/);
  assert.throws(() => decodePlaySessionGrant(idl, programId, owner, sponsor.publicKey, accountInfo), /expected owner PDA/);
  const rpc = {
    getGenesisHash: async () => genesisHash,
    getAccountInfoAndContext: async () => ({ context: { slot: 110 }, value: accountInfo }),
    getSlot: async () => 111,
  } as unknown as Pick<Connection, "getGenesisHash" | "getAccountInfoAndContext" | "getSlot">;
  const read = await readVerifiedPlaySessionGrant(rpc, idl, programId, owner, genesisHash);
  assert.equal(read.observedSlot, 111n);
  assert.equal(read.grant.usedStake, 10_000_000n);
  await assert.rejects(readVerifiedPlaySessionGrant(rpc, idl, programId, owner, "wrong-cluster"), /network differs/);
  client.dispose();
});
