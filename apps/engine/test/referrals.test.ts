import assert from "node:assert/strict";
import { createHash, createPrivateKey, randomBytes, sign } from "node:crypto";
import type { ParsedTransactionWithMeta } from "@solana/web3.js";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import test from "node:test";
import { DEVNET_GENESIS_HASH } from "../src/cluster.ts";
import { ReferralError, ReferralService, verifiedPlaceBets, verifiedReferralNetwork } from "../src/referrals.ts";
import { EngineStore } from "../src/store.ts";

const ORIGIN = "http://localhost:3000";
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const PRIVATE_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function encodeBase58(bytes: Buffer): string {
  let number = BigInt(`0x${bytes.toString("hex")}`);
  let result = "";
  while (number > 0n) {
    result = ALPHABET[Number(number % 58n)] + result;
    number /= 58n;
  }
  return "1".repeat(bytes.findIndex((byte) => byte !== 0) < 0 ? bytes.length : bytes.findIndex((byte) => byte !== 0)) + result;
}

function walletSignature(wallet: Keypair, message: string): string {
  const key = createPrivateKey({ key: Buffer.concat([PRIVATE_PREFIX, wallet.secretKey.subarray(0, 32)]), format: "der", type: "pkcs8" });
  return sign(null, Buffer.from(message), key).toString("base64");
}

function betTransaction(programId: PublicKey, vault: PublicKey, player: Keypair, signature: string, slot: number) {
  const round = Keypair.generate().publicKey;
  const nonce = 11n;
  const stake = 10_000_000n;
  const nonceBytes = Buffer.alloc(8);
  nonceBytes.writeBigUInt64LE(nonce);
  const [bet] = PublicKey.findProgramAddressSync([Buffer.from("bet"), round.toBuffer(), player.publicKey.toBuffer(), nonceBytes], programId);
  const data = Buffer.alloc(28);
  createHash("sha256").update("global:place_bet").digest().copy(data, 0, 0, 8);
  data.writeBigUInt64LE(nonce, 8);
  data.writeBigUInt64LE(stake, 16);
  data.writeUInt32LE(20_000, 24);
  const instruction = { programId, accounts: [vault, round, bet, player.publicKey, SystemProgram.programId], data: encodeBase58(data) };
  return {
    slot,
    meta: { err: null },
    transaction: {
      signatures: [signature],
      message: {
        accountKeys: [{ pubkey: player.publicKey, signer: true, writable: true }],
        instructions: [instruction],
      },
    },
  } as unknown as ParsedTransactionWithMeta;
}

test("referral pilot accepts verified Devnet through HTTPS private RPCs and rejects wrong clusters", () => {
  assert.equal(verifiedReferralNetwork("https://api.devnet.solana.com", DEVNET_GENESIS_HASH), "devnet");
  assert.equal(verifiedReferralNetwork("https://private-rpc.example/devnet?token=test", DEVNET_GENESIS_HASH), "devnet");
  assert.equal(verifiedReferralNetwork("http://127.0.0.1:8899", DEVNET_GENESIS_HASH), "devnet");
  assert.throws(() => verifiedReferralNetwork("http://private-rpc.example/devnet", DEVNET_GENESIS_HASH), /HTTPS/);
  assert.throws(() => verifiedReferralNetwork("http://127.0.0.1:8899",
    "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d", true), /Mainnet or Testnet/);
  assert.throws(() => verifiedReferralNetwork("http://127.0.0.1:8899",
    "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY", true), /Mainnet or Testnet/);
  assert.throws(() => verifiedReferralNetwork("https://api.devnet.solana.com",
    "GH7ome3EiwEr7tu9JuTh2dpYWBJK3z69Xm1ZE3MEE6JC"), /canonical Devnet genesis/);
  assert.throws(() => verifiedReferralNetwork("http://127.0.0.1:8899",
    "GH7ome3EiwEr7tu9JuTh2dpYWBJK3z69Xm1ZE3MEE6JC"), /explicit/);
  assert.equal(verifiedReferralNetwork("http://127.0.0.1:8899",
    "GH7ome3EiwEr7tu9JuTh2dpYWBJK3z69Xm1ZE3MEE6JC", true), "localnet");
});

test("wallet signatures bind an immutable referral; challenge replay and self-referral fail", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  const player = Keypair.generate();
  const referrer = Keypair.generate();
  const other = Keypair.generate();
  const programId = Keypair.generate().publicKey;
  const vault = Keypair.generate().publicKey;
  const service = new ReferralService(store, { getSlot: async () => 100, getParsedTransaction: async () => null }, programId, vault, "devnet");
  const register = async (referrerAddress: string) => {
    const challenge = service.createChallenge(player.publicKey.toBase58(), "register", referrerAddress, ORIGIN);
    return service.register({ wallet: player.publicKey.toBase58(), referrer: referrerAddress,
      nonce: challenge.nonce, signature: walletSignature(player, challenge.message) }, ORIGIN);
  };
  try {
    assert.throws(() => service.createChallenge(player.publicKey.toBase58(), "register", player.publicKey.toBase58(), ORIGIN), /cannot refer itself/);
    const first = await register(referrer.publicKey.toBase58());
    assert.equal(first.status, "registered");
    assert.equal(first.eligibleAfterSlot, "100");
    assert.equal((await register(referrer.publicKey.toBase58())).status, "already-registered");
    await assert.rejects(register(other.publicKey.toBase58()), (error: unknown) => error instanceof ReferralError && error.status === 409);

    const challenge = service.createChallenge(referrer.publicKey.toBase58(), "dashboard", null, ORIGIN);
    const body = { wallet: referrer.publicKey.toBase58(), nonce: challenge.nonce, signature: walletSignature(referrer, challenge.message) };
    const dashboard = service.dashboard(body, ORIGIN);
    assert.equal(dashboard.referredWallets, 1);
    assert.equal(dashboard.attributedBetCount, 0);
    assert.equal(dashboard.rewards.status, "not-enabled");
    assert.throws(() => service.dashboard(body, ORIGIN), (error: unknown) => error instanceof ReferralError && error.status === 401);
    const altered = service.createChallenge(referrer.publicKey.toBase58(), "dashboard", null, ORIGIN);
    assert.throws(() => service.dashboard({ wallet: referrer.publicKey.toBase58(), nonce: altered.nonce,
      signature: walletSignature(referrer, altered.message) }, "https://other.example"), /does not match/);
  } finally { store.close(); }
});

test("signed handles are unique, permanent, and resolve without changing existing wallet links", () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  const alice = Keypair.generate();
  const bob = Keypair.generate();
  const programId = Keypair.generate().publicKey;
  const vault = Keypair.generate().publicKey;
  // Simulate a store with preexisting referral rows before the handle tables are added.
  store.db.exec(`CREATE TABLE referral_bindings (
    wallet TEXT PRIMARY KEY, referrer TEXT NOT NULL, registered_at_slot TEXT NOT NULL,
    registered_at INTEGER NOT NULL, CHECK(wallet <> referrer)
  )`);
  store.db.prepare("INSERT INTO referral_bindings VALUES (?,?,?,?)")
    .run(bob.publicKey.toBase58(), alice.publicKey.toBase58(), "44", 1234);
  const service = new ReferralService(store, {
    getSlot: async () => 50, getParsedTransaction: async () => null,
  }, programId, vault, "devnet");
  const claim = (wallet: Keypair, alias: string, origin = ORIGIN) => {
    const challenge = service.createHandleChallenge(wallet.publicKey.toBase58(), alias, ORIGIN);
    return service.claimHandle({
      wallet: wallet.publicKey.toBase58(), handle: alias,
      nonce: challenge.nonce, signature: walletSignature(wallet, challenge.message),
    }, origin);
  };
  try {
    assert.deepEqual(service.handleForWallet(alice.publicKey.toBase58()), { wallet: alice.publicKey.toBase58(), handle: null });
    assert.deepEqual(service.resolveRef(alice.publicKey.toBase58()), {
      wallet: alice.publicKey.toBase58(), handle: null, code: alice.publicKey.toBase58(),
    });
    assert.throws(() => service.resolveRef("joe"), (error: unknown) => error instanceof ReferralError && error.status === 404);
    assert.throws(() => service.createHandleChallenge(alice.publicKey.toBase58(), "official", ORIGIN), /reserved/);
    assert.throws(() => service.createHandleChallenge(alice.publicKey.toBase58(), "jo--e", ORIGIN), /single hyphens/);
    assert.throws(() => service.createHandleChallenge(alice.publicKey.toBase58(), "Koe", ORIGIN), /ASCII/);
    const competingChallenge = service.createHandleChallenge(bob.publicKey.toBase58(), "JOE", ORIGIN);
    const first = claim(alice, "JoE");
    assert.equal(first.handle, "joe");
    assert.equal(first.status, "claimed");
    assert.equal(first.invitePath, "/?ref=joe");
    assert.equal(claim(alice, "joe").status, "already-owned");
    assert.deepEqual(service.resolveRef("JOE"), { wallet: alice.publicKey.toBase58(), handle: "joe", code: "joe" });
    assert.deepEqual(service.resolveRef(alice.publicKey.toBase58()), {
      wallet: alice.publicKey.toBase58(), handle: "joe", code: alice.publicKey.toBase58(),
    });
    assert.throws(() => service.createHandleChallenge(bob.publicKey.toBase58(), "jOe", ORIGIN),
      (error: unknown) => error instanceof ReferralError && error.status === 409);
    assert.throws(() => service.claimHandle({ wallet: bob.publicKey.toBase58(), handle: "joe",
      nonce: competingChallenge.nonce, signature: walletSignature(bob, competingChallenge.message) }, ORIGIN),
    (error: unknown) => error instanceof ReferralError && error.status === 409, "claim race cannot reassign the handle");
    assert.throws(() => service.createHandleChallenge(alice.publicKey.toBase58(), "jane", ORIGIN),
      (error: unknown) => error instanceof ReferralError && error.status === 409);
    const challenge = service.createHandleChallenge(bob.publicKey.toBase58(), "bob-7", ORIGIN);
    const body = { wallet: bob.publicKey.toBase58(), handle: "bob-7", nonce: challenge.nonce,
      signature: walletSignature(bob, challenge.message) };
    assert.throws(() => service.claimHandle(body, "https://evil.example"), /does not match/);
    assert.equal(service.claimHandle(body, ORIGIN).status, "claimed");
    assert.throws(() => service.claimHandle(body, ORIGIN),
      (error: unknown) => error instanceof ReferralError && error.status === 401);
    const dashboardChallenge = service.createChallenge(alice.publicKey.toBase58(), "dashboard", null, ORIGIN);
    const dashboard = service.dashboard({ wallet: alice.publicKey.toBase58(), nonce: dashboardChallenge.nonce,
      signature: walletSignature(alice, dashboardChallenge.message) }, ORIGIN);
    assert.equal(dashboard.handle, "joe");
    assert.equal(dashboard.referralCode, "joe");
    assert.equal(dashboard.invitePath, "/?ref=joe");
    assert.equal(dashboard.referredWallets, 1, "existing referral binding survives schema addition");
  } finally { store.close(); }
});

test("only successful confirmed place_bet proofs after registration are counted once", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  const player = Keypair.generate();
  const referrer = Keypair.generate();
  const programId = Keypair.generate().publicKey;
  const vault = Keypair.generate().publicKey;
  const txSignature = encodeBase58(Buffer.alloc(64, 7));
  let tx = betTransaction(programId, vault, player, txSignature, 101);
  const service = new ReferralService(store, {
    getSlot: async () => 100,
    getParsedTransaction: async () => tx,
  }, programId, vault, "devnet");
  try {
    const challenge = service.createChallenge(player.publicKey.toBase58(), "register", referrer.publicKey.toBase58(), ORIGIN);
    await service.register({ wallet: player.publicKey.toBase58(), referrer: referrer.publicKey.toBase58(),
      nonce: challenge.nonce, signature: walletSignature(player, challenge.message) }, ORIGIN);
    assert.equal(verifiedPlaceBets(tx, programId, vault).length, 1);
    assert.equal(verifiedPlaceBets(tx, Keypair.generate().publicKey, vault).length, 0);
    assert.equal(verifiedPlaceBets(tx, programId, Keypair.generate().publicKey).length, 0);
    assert.deepEqual(await service.recordBet(txSignature), { signature: txSignature, verifiedInstructions: 1, attributed: 1, alreadyRecorded: 0 });
    assert.deepEqual(await service.recordBet(txSignature), { signature: txSignature, verifiedInstructions: 1, attributed: 0, alreadyRecorded: 1 });
    const dashboardChallenge = service.createChallenge(referrer.publicKey.toBase58(), "dashboard", null, ORIGIN);
    const dashboard = service.dashboard({ wallet: referrer.publicKey.toBase58(), nonce: dashboardChallenge.nonce,
      signature: walletSignature(referrer, dashboardChallenge.message) }, ORIGIN);
    assert.equal(dashboard.attributedBetCount, 1);
    assert.equal(dashboard.attributedStakeLamports, "10000000");
    assert.equal(dashboard.activeReferredWallets, 1);

    tx = betTransaction(programId, vault, player, txSignature, 100);
    assert.equal((await service.recordBet(txSignature)).attributed, 0, "same-slot wagers cannot prove registration order");
    const failed = betTransaction(programId, vault, player, txSignature, 102);
    failed.meta!.err = { InstructionError: [0, "InvalidArgument"] };
    assert.equal(verifiedPlaceBets(failed, programId, vault).length, 0);
    tx = failed;
    await assert.rejects(service.recordBet(txSignature), (error: unknown) => error instanceof ReferralError && error.status === 422);
  } finally { store.close(); }
});
