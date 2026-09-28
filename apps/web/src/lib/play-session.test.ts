import assert from "node:assert/strict";
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { BN, BorshAccountsCoder, type Idl } from "@coral-xyz/anchor";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, type AccountInfo, type Connection } from "@solana/web3.js";
import {
  InMemoryPlaySession, decodePlaySessionGrant, playAccountPda, playBetPda, playSessionPda, readVerifiedPlaySessionGrant,
  type PlaySessionAction, type PlaySessionGrant,
} from "./play-session.ts";
import { inspectV4SponsoredCashout } from "../../../engine/src/referral-v4-cashout-inspector.ts";
import { readV4CashoutSnapshot } from "./v4-cashout-snapshot.ts";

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

function v4CashoutInput(client: InMemoryPlaySession) {
  const id = Buffer.alloc(8); id.writeBigUInt64LE(12n);
  const [roundAddress, roundBump] = PublicKey.findProgramAddressSync([
    Buffer.from("round"), id,
  ], programId);
  const [betAddress, betBump] = PublicKey.findProgramAddressSync([
    Buffer.from("play_bet_v4"), roundAddress.toBuffer(), owner.toBuffer(),
  ], programId);
  const account = (bytes: Buffer): AccountInfo<Buffer> => ({
    data: bytes, owner: programId, executable: false,
    lamports: 1_000_000, rentEpoch: 0,
  });
  const roundData = Buffer.alloc(191);
  createHash("sha256").update("account:Round").digest().copy(roundData, 0, 0, 8);
  PublicKey.findProgramAddressSync([Buffer.from("vault")], programId)[0]
    .toBuffer().copy(roundData, 8);
  roundData.writeBigUInt64LE(12n, 40);
  roundData.writeBigUInt64LE(100n, 48);
  roundData.writeBigUInt64LE(260n, 56);
  roundData[189] = 0;
  roundData[190] = roundBump;
  const betData = Buffer.alloc(298);
  createHash("sha256").update("account:PlayBetV4").digest().copy(betData, 0, 0, 8);
  roundAddress.toBuffer().copy(betData, 8);
  owner.toBuffer().copy(betData, 40);
  client.delegate.toBuffer().copy(betData, 72);
  sponsor.publicKey.toBuffer().copy(betData, 104);
  Keypair.generate().publicKey.toBuffer().copy(betData, 136);
  Keypair.generate().publicKey.toBuffer().copy(betData, 168);
  Keypair.generate().publicKey.toBuffer().copy(betData, 200);
  betData.writeBigUInt64LE(10_000_000n, 232);
  betData.writeUInt32LE(20_000, 240);
  betData.writeBigUInt64LE(20_000_000n, 244);
  betData.writeBigUInt64LE(110n, 264);
  betData.writeBigUInt64LE(1_000n, 280);
  betData[297] = betBump;
  return { sponsor: sponsor.publicKey, roundId: 12n,
    roundAccount: account(roundData), playBetAccount: account(betData),
    accountContextSlot: 120, grant: grant(client), observedSlot: 120n,
    observedBlockHeight: 800, observedGenesisHash: genesisHash,
    blockhash, lastValidBlockHeight: 1_000, roundAddress, betAddress };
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
  assert.equal((await client.prepareSponsoredTransaction(request(client,
    cashoutTransaction(client), cashoutAction(),
    { observedSlot: 99n }))).action, "cashout");
  await assert.rejects(client.prepareSponsoredTransaction(request(client,
    cashoutTransaction(client), cashoutAction(),
    { observedSlot: 261n })), /window is closed/);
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

test("V4 cashout candidate signs only an open account at the canonical PDA", async () => {
  const client = session();
  client.activate(grant(client), 110n);
  const input = v4CashoutInput(client);
  const prepared = await client.prepareV4SponsoredCashout(input);
  const preFlightRound = { ...input.roundAccount!,
    data: Buffer.from(input.roundAccount!.data) };
  preFlightRound.data.writeBigUInt64LE(140n, 48);
  assert.equal((await client.prepareV4SponsoredCashout({ ...input,
    roundAccount: preFlightRound })).kind,
  "source-only-v4-cashout-candidate");
  assert.equal(prepared.kind, "source-only-v4-cashout-candidate");
  assert.equal(prepared.playBet.toBase58(), input.betAddress.toBase58());
  assert.equal(prepared.round.toBase58(), input.roundAddress.toBase58());
  assert.equal(Buffer.from(prepared.transactionBase64, "base64")
    .equals(Buffer.from(prepared.serializedTransaction)), true);
  assert.equal(createHash("sha256").update(prepared.serializedTransaction)
    .digest("hex"), prepared.signedTransactionSha256);
  const tx = Transaction.from(prepared.serializedTransaction);
  assert.equal(tx.feePayer?.toBase58(), sponsor.publicKey.toBase58());
  assert.equal(tx.instructions.length, 1);
  assert.equal(tx.instructions[0]!.programId.toBase58(), programId.toBase58());
  assert.equal(tx.instructions[0]!.data.toString("hex"),
    data("request_referral_play_cashout_v4").toString("hex"));
  assert.deepEqual(tx.instructions[0]!.keys.map((key) => [
    key.pubkey.toBase58(), key.isWritable, key.isSigner,
  ]), [
    [input.roundAddress.toBase58(), false, false],
    [input.betAddress.toBase58(), true, false],
    [playSessionPda(programId, owner).toBase58(), false, false],
    [client.delegate.toBase58(), false, true],
    [sponsor.publicKey.toBase58(), true, true],
  ]);
  assert.equal(tx.signatures[0]?.signature, null);
  assert.ok(tx.signatures[1]?.signature);
  assert.equal(tx.verifySignatures(false), true);
  const wrongOwner = { ...input.playBetAccount!,
    data: Buffer.from(input.playBetAccount!.data) };
  Keypair.generate().publicKey.toBuffer().copy(wrongOwner.data, 40);
  await assert.rejects(client.prepareV4SponsoredCashout({
    ...input, playBetAccount: wrongOwner,
  }), /open delegated wager/);
  const requested = { ...input.playBetAccount!,
    data: Buffer.from(input.playBetAccount!.data) };
  requested.data.writeUInt32LE(11_000, 252);
  requested.data.writeBigUInt64LE(120n, 256);
  await assert.rejects(client.prepareV4SponsoredCashout({
    ...input, playBetAccount: requested,
  }), /open delegated wager/);
  const closedRound = { ...input.roundAccount!,
    data: Buffer.from(input.roundAccount!.data) };
  closedRound.data[189] = 1;
  await assert.rejects(client.prepareV4SponsoredCashout({
    ...input, roundAccount: closedRound,
  }), /not an open delegated wager/);
  await assert.rejects(client.prepareV4SponsoredCashout({
    ...input, observedSlot: 250n,
  }), /too near its on-chain cap/);
  await assert.rejects(client.prepareV4SponsoredCashout({
    ...input, grant: grant(client, { active: false }),
  }), /inactive or belongs/);
  await assert.rejects(client.prepareV4SponsoredCashout({
    ...input, lastValidBlockHeight: 820,
  }), /observation is stale/);
  await assert.rejects(client.prepareV4SponsoredCashout({
    ...input, observedGenesisHash: "wrong-chain",
  }), /network differs/);
  client.dispose();
  await assert.rejects(client.prepareV4SponsoredCashout(input),
    /Authorize and verify/);
});

test("browser V4 cashout bytes pass the engine inspector with the reviewed candidate ABI", async () => {
  const client = session();
  client.activate(grant(client), 110n);
  const input = v4CashoutInput(client);
  const prepared = await client.prepareV4SponsoredCashout(input);
  const candidateIdl = JSON.parse(readFileSync(new URL(
    "../../../../review-candidates/v4-devnet-2026-09-27/crash_bankroll.devnet.json",
    import.meta.url), "utf8")) as Record<string, unknown>;
  candidateIdl.address = programId.toBase58();
  const idlBytes = Buffer.from(JSON.stringify(candidateIdl));
  const pins = { genesisHash, programId, idlBytes,
    idlSha256: createHash("sha256").update(idlBytes).digest("hex"),
    programDataSha256: "ab".repeat(32) };
  const expected = { sponsor: sponsor.publicKey, owner,
    delegate: client.delegate, roundId: input.roundId };
  const inspected = inspectV4SponsoredCashout(prepared.serializedTransaction,
    pins, expected);
  assert.equal(inspected.round, prepared.round.toBase58());
  assert.equal(inspected.playBet, prepared.playBet.toBase58());
  assert.equal(inspected.delegate, client.delegate.toBase58());
  assert.equal(inspected.maximumFeeLamports, 10_000n);
  assert.throws(() => inspectV4SponsoredCashout(prepared.serializedTransaction,
    pins, { ...expected, roundId: input.roundId + 1n }), /cashout account 0 differs/);
  client.dispose();
});

test("V4 browser reads round, bet, and program-owned grant in one RPC bank", async () => {
  const client = session();
  const f = v4CashoutInput(client);
  const idl = JSON.parse(readFileSync(new URL(
    "../../../../review-candidates/v4-devnet-2026-09-27/crash_bankroll.devnet.json",
    import.meta.url), "utf8")) as Idl;
  idl.address = programId.toBase58();
  const sessionAddress = playSessionPda(programId, owner);
  const [, bump] = PublicKey.findProgramAddressSync([
    Buffer.from("play_session"), owner.toBuffer(),
  ], programId);
  const sessionData = await new BorshAccountsCoder(idl).encode("PlaySession", {
    owner, delegate: client.delegate,
    expires_at_slot: new BN(300), max_stake: new BN(20_000_000),
    max_cumulative_stake: new BN(100_000_000),
    used_stake: new BN(10_000_000), active: true, bump,
  });
  const sessionInfo: AccountInfo<Buffer> = {
    data: sessionData, owner: programId, executable: false,
    lamports: 1_000_000, rentEpoch: 0,
  };
  const addresses: PublicKey[] = [];
  const rpc = {
    getGenesisHash: async () => genesisHash,
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[]) => {
      addresses.push(...keys);
      return { context: { slot: 120 },
        value: [f.roundAccount, f.playBetAccount, sessionInfo] };
    },
    getSlot: async () => 121,
    getBlockHeight: async () => 800,
    getLatestBlockhash: async () => ({ blockhash,
      lastValidBlockHeight: 1_000 }),
  } as unknown as Pick<Connection,
    "getGenesisHash" | "getMultipleAccountsInfoAndContext" |
    "getSlot" | "getBlockHeight" | "getLatestBlockhash">;
  const input = { connection: rpc, idl, programId, owner,
    sponsor: sponsor.publicKey, roundId: 12n,
    expectedGenesisHash: genesisHash };
  const snapshot = await readV4CashoutSnapshot(input);
  assert.deepEqual(addresses.map((key) => key.toBase58()), [
    f.roundAddress.toBase58(), f.betAddress.toBase58(),
    sessionAddress.toBase58(),
  ]);
  assert.equal(snapshot.accountContextSlot, 120);
  assert.equal(snapshot.observedSlot, 121n);
  client.activate(snapshot.grant, snapshot.observedSlot);
  assert.equal((await client.prepareV4SponsoredCashout(snapshot)).round
    .toBase58(), f.roundAddress.toBase58());
  await assert.rejects(readV4CashoutSnapshot({
    ...input, expectedGenesisHash: "wrong-chain",
  }), /network differs/);
  const regressed = { ...rpc, getSlot: async () => 119 };
  await assert.rejects(readV4CashoutSnapshot({
    ...input, connection: regressed,
  }), /incomplete or regressed/);
  const stale = { ...rpc, getSlot: async () => 124 };
  await assert.rejects(readV4CashoutSnapshot({
    ...input, connection: stale,
  }), /incomplete or regressed/);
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
  let slotReads = 0;
  const racedRpc = { ...rpc, getSlot: async () => ++slotReads < 2 ? 109 : 111 };
  const reread = await readVerifiedPlaySessionGrant(racedRpc, idl, programId,
    owner, genesisHash);
  assert.equal(reread.observedSlot, 111n);
  assert.equal(slotReads, 2);
  await assert.rejects(readVerifiedPlaySessionGrant({ ...rpc,
    getSlot: async () => 109 }, idl, programId, owner, genesisHash),
  /inconsistent play session slots/);
  await assert.rejects(readVerifiedPlaySessionGrant(rpc, idl, programId, owner, "wrong-cluster"), /network differs/);
  client.dispose();
});
