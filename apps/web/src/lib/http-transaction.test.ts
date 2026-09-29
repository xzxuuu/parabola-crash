import assert from "node:assert/strict";
import test from "node:test";
import { utils } from "@coral-xyz/anchor";
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import { Keypair, SystemProgram, Transaction, type Connection } from "@solana/web3.js";
import { broadcastWalletTransactionHttp, confirmSignatureHttp, sendPreparedWalletTransactionHttp, sendWalletTransactionHttp, UnknownSignedTransactionError } from "./http-transaction.ts";
import { InMemoryPlayLifecycle } from "./in-memory-play-lifecycle.ts";

function signedTransfer() {
  const payer = Keypair.generate();
  const transaction = new Transaction().add(SystemProgram.transfer({
    fromPubkey: payer.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1,
  }));
  let signs = 0;
  const wallet = {
    publicKey: payer.publicKey,
    signTransaction: async (value: Transaction) => { signs += 1; value.partialSign(payer); return value; },
  } as unknown as AnchorWallet;
  return { payer, transaction, wallet, signCount: () => signs };
}

test("bet broadcast releases the wallet flow before slow confirmation", async () => {
  const { payer, transaction, wallet, signCount } = signedTransfer();
  let confirmationReads = 0;
  const connection = {
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 200 }),
    sendRawTransaction: async (raw: Uint8Array) => utils.bytes.bs58.encode(Transaction.from(raw).signature!),
    getSignatureStatuses: async () => { confirmationReads += 1; return { value: [null] }; },
  } as unknown as Connection;
  const sent = await broadcastWalletTransactionHttp(connection, wallet, payer.publicKey, transaction);
  assert.equal(sent.lastValidBlockHeight, 200);
  assert.equal(sent.signature, utils.bytes.bs58.encode(transaction.signature!));
  assert.equal(signCount(), 1);
  assert.equal(confirmationReads, 0);
});

test("ambiguous RPC send keeps the one signed signature for on-chain recovery", async () => {
  const { payer, transaction, wallet, signCount } = signedTransfer();
  let signedSignature = "";
  let sends = 0;
  const connection = {
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 200 }),
    sendRawTransaction: async (raw: Uint8Array) => {
      sends += 1;
      signedSignature = utils.bytes.bs58.encode(Transaction.from(raw).signature!);
      throw new Error("RPC connection lost");
    },
    getSignatureStatuses: async () => ({ value: [null] }),
  } as unknown as Connection;
  await assert.rejects(broadcastWalletTransactionHttp(connection, wallet, payer.publicKey, transaction), (error: unknown) => {
    assert.ok(error instanceof UnknownSignedTransactionError);
    assert.equal(error.signature, signedSignature);
    assert.equal(error.lastValidBlockHeight, 200);
    return true;
  });
  assert.equal(signCount(), 1);
  assert.equal(sends, 1);
});

test("a failed on-chain signature is reported as failure, not unknown submission", async () => {
  const { payer, transaction, wallet, signCount } = signedTransfer();
  const connection = {
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 200 }),
    sendRawTransaction: async () => { throw new Error("RPC connection lost"); },
    getSignatureStatuses: async () => ({ value: [{
      slot: 10, confirmations: 1, err: { InstructionError: [0, "Custom"] }, confirmationStatus: "confirmed",
    }] }),
  } as unknown as Connection;
  await assert.rejects(broadcastWalletTransactionHttp(connection, wallet, payer.publicKey, transaction), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.ok(!(error instanceof UnknownSignedTransactionError));
    assert.match(error.message, /failed on-chain/);
    return true;
  });
  assert.equal(signCount(), 1);
});

test("wallet signs once and a 429 rebroadcast uses identical bytes over HTTP", async () => {
  const payer = Keypair.generate();
  const transaction = new Transaction().add(SystemProgram.transfer({
    fromPubkey: payer.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1,
  }));
  let signs = 0;
  const wallet = {
    publicKey: payer.publicKey,
    signTransaction: async (value: Transaction) => { signs += 1; value.partialSign(payer); return value; },
  } as unknown as AnchorWallet;
  const rawSent: Uint8Array[] = [];
  let statusReads = 0;
  const connection = {
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 200 }),
    sendRawTransaction: async (raw: Uint8Array) => {
      rawSent.push(Uint8Array.from(raw));
      if (rawSent.length === 1) throw new Error("429 Too Many Requests");
      return utils.bytes.bs58.encode(Transaction.from(raw).signature!);
    },
    getSignatureStatuses: async () => ({ value: [++statusReads === 1 ? null : {
      slot: 10, confirmations: 1, err: null, confirmationStatus: "confirmed",
    }] }),
    getBlockHeight: async () => 100,
  } as unknown as Connection;
  const signature = await sendWalletTransactionHttp(connection, wallet, payer.publicKey, transaction, { sleep: async () => {} });
  assert.equal(signs, 1);
  assert.equal(rawSent.length, 2);
  assert.deepEqual(rawSent[0], rawSent[1]);
  assert.equal(signature, utils.bytes.bs58.encode(Transaction.from(rawSent[0]).signature!));
});

test("unconfirmed expiry reports an indeterminate signature instead of claiming failure", async () => {
  let time = 0;
  let statusReads = 0;
  const connection = {
    getSignatureStatuses: async () => { statusReads += 1; return { value: [null] }; },
    getBlockHeight: async () => 201,
  } as unknown as Connection;
  await assert.rejects(confirmSignatureHttp(connection, "signed123", 200, {
    timeoutMs: 30_000, pollMs: 1, now: () => time, sleep: async (ms) => { time += ms; },
  }), /confirmation is unknown after blockhash expiry/);
  assert.equal(statusReads, 4); // three live polls, then one archival status lookup
});

test("owner recovery signs and broadcasts the exact reviewed message once", async () => {
  const { payer, transaction, wallet, signCount } = signedTransfer();
  const blockhash = Keypair.generate().publicKey.toBase58();
  transaction.feePayer = payer.publicKey;
  transaction.recentBlockhash = blockhash;
  const before = Buffer.from(transaction.serializeMessage());
  let sends = 0;
  const connection = {
    sendRawTransaction: async (raw: Uint8Array) => {
      sends++;
      const submitted = Transaction.from(raw);
      assert.equal(submitted.recentBlockhash, blockhash);
      assert.deepEqual(submitted.serializeMessage(), before);
      return utils.bytes.bs58.encode(submitted.signature!);
    },
    getSignatureStatuses: async () => ({ value: [{ slot: 100,
      confirmations: 1, err: null, confirmationStatus: "confirmed" }] }),
  } as unknown as Connection;
  const signature = await sendPreparedWalletTransactionHttp(connection, wallet,
    payer.publicKey, transaction, 200);
  assert.equal(signature, utils.bytes.bs58.encode(transaction.signature!));
  assert.equal(signCount(), 1);
  assert.equal(sends, 1);
});

test("owner recovery refuses a wallet rewrite before broadcast", async () => {
  const { payer, transaction } = signedTransfer();
  transaction.feePayer = payer.publicKey;
  transaction.recentBlockhash = Keypair.generate().publicKey.toBase58();
  const wallet = { publicKey: payer.publicKey,
    signTransaction: async (value: Transaction) => {
      value.recentBlockhash = Keypair.generate().publicKey.toBase58();
      value.partialSign(payer);
      return value;
    } } as unknown as AnchorWallet;
  let sent = false;
  const connection = { sendRawTransaction: async () => { sent = true; return ""; } } as unknown as Connection;
  await assert.rejects(sendPreparedWalletTransactionHttp(connection, wallet,
    payer.publicKey, transaction, 200), /Wallet changed/);
  assert.equal(sent, false);
});

for (const prepared of [false, true]) {
  test(`${prepared ? "prepared owner recovery" : "wallet action"} rejects scope disposal while wallet approval is pending`, async () => {
    const { payer, transaction } = signedTransfer();
    transaction.feePayer = payer.publicKey;
    transaction.recentBlockhash = Keypair.generate().publicKey.toBase58();
    const memory = new InMemoryPlayLifecycle({ owner: payer.publicKey.toBase58(),
      programId: "reviewed-program", network: "devnet", rpcEndpoint: "local-proxy" });
    const lease = memory.lease();
    let finishSigning: (transaction: Transaction) => void = () => {};
    let announceSigning: () => void = () => {};
    const signingStarted = new Promise<void>((resolve) => { announceSigning = resolve; });
    const pendingSignature = new Promise<Transaction>((resolve) => { finishSigning = resolve; });
    let signs = 0;
    const wallet = { publicKey: payer.publicKey,
      signTransaction: async () => { signs += 1; announceSigning(); return pendingSignature; },
    } as unknown as AnchorWallet;
    let sends = 0;
    let reads = 0;
    const connection = {
      getLatestBlockhash: async () => ({ blockhash: transaction.recentBlockhash,
        lastValidBlockHeight: 200 }),
      sendRawTransaction: async () => { sends += 1; return ""; },
      getSignatureStatuses: async () => { reads += 1; return { value: [null] }; },
    } as unknown as Connection;
    const options = { assertCurrentContext: () => memory.assertCurrent(lease) };
    const pending = prepared
      ? sendPreparedWalletTransactionHttp(connection, wallet, payer.publicKey,
        transaction, 200, options)
      : sendWalletTransactionHttp(connection, wallet, payer.publicKey,
        transaction, options);
    await signingStarted;
    memory.dispose();
    transaction.partialSign(payer);
    finishSigning(transaction);
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(!(error instanceof UnknownSignedTransactionError));
      assert.match(error.message, /wallet or network changed/);
      return true;
    });
    assert.equal(signs, 1);
    assert.equal(sends, 0);
    assert.equal(reads, 0);
  });
}

test("wallet scope disposal during the blockhash read prevents a stale approval prompt", async () => {
  const { payer, transaction, wallet, signCount } = signedTransfer();
  const memory = new InMemoryPlayLifecycle({ owner: payer.publicKey.toBase58(),
    programId: "reviewed-program", network: "devnet", rpcEndpoint: "local-proxy" });
  const lease = memory.lease();
  let finishBlockhash: (blockhash: { blockhash: string; lastValidBlockHeight: number }) => void = () => {};
  const pendingBlockhash = new Promise<{ blockhash: string; lastValidBlockHeight: number }>(
    (resolve) => { finishBlockhash = resolve; });
  let sends = 0;
  const connection = { getLatestBlockhash: () => pendingBlockhash,
    sendRawTransaction: async () => { sends += 1; return ""; },
  } as unknown as Connection;
  const pending = sendWalletTransactionHttp(connection, wallet, payer.publicKey,
    transaction, { assertCurrentContext: () => memory.assertCurrent(lease) });
  memory.dispose();
  finishBlockhash({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 200 });
  await assert.rejects(pending, /wallet or network changed/);
  assert.equal(signCount(), 0);
  assert.equal(sends, 0);
});

test("route detachment keeps a pending explicit wallet action valid in the same scope", async () => {
  const { payer, transaction, wallet, signCount } = signedTransfer();
  const memory = new InMemoryPlayLifecycle({ owner: payer.publicKey.toBase58(),
    programId: "reviewed-program", network: "devnet", rpcEndpoint: "local-proxy" });
  const lease = memory.lease();
  let sends = 0;
  const connection = {
    getLatestBlockhash: async () => {
      memory.refreshEpoch.current += 1; // Route departure invalidates UI reads, not user consent.
      return { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 200 };
    },
    sendRawTransaction: async (raw: Uint8Array) => {
      sends += 1;
      return utils.bytes.bs58.encode(Transaction.from(raw).signature!);
    },
    getSignatureStatuses: async () => ({ value: [{ slot: 100,
      confirmations: 1, err: null, confirmationStatus: "confirmed" }] }),
  } as unknown as Connection;
  await sendWalletTransactionHttp(connection, wallet, payer.publicKey, transaction,
    { assertCurrentContext: () => memory.assertCurrent(lease) });
  assert.equal(signCount(), 1);
  assert.equal(sends, 1);
});

test("scope disposal after the first send preserves the exact ambiguous signature recovery", async () => {
  const { payer, transaction, wallet, signCount } = signedTransfer();
  const memory = new InMemoryPlayLifecycle({ owner: payer.publicKey.toBase58(),
    programId: "reviewed-program", network: "devnet", rpcEndpoint: "local-proxy" });
  const lease = memory.lease();
  const rawSent: Uint8Array[] = [];
  const connection = {
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 200 }),
    sendRawTransaction: async (raw: Uint8Array) => {
      rawSent.push(Uint8Array.from(raw));
      if (rawSent.length === 1) { memory.dispose(); throw new Error("429 Too Many Requests"); }
      return utils.bytes.bs58.encode(Transaction.from(raw).signature!);
    },
    getSignatureStatuses: async () => ({ value: [null] }),
  } as unknown as Connection;
  const result = await broadcastWalletTransactionHttp(connection, wallet, payer.publicKey,
    transaction, { assertCurrentContext: () => memory.assertCurrent(lease), sleep: async () => {} });
  assert.equal(signCount(), 1);
  assert.equal(rawSent.length, 2);
  assert.deepEqual(rawSent[0], rawSent[1]);
  assert.equal(result.signature, utils.bytes.bs58.encode(Transaction.from(rawSent[0]!).signature!));
});

test("live wallet disconnect during signing blocks the first send before React cleanup", async () => {
  const { payer, transaction } = signedTransfer();
  let connected = true;
  const memory = new InMemoryPlayLifecycle({ owner: payer.publicKey.toBase58(),
    programId: "reviewed-program", network: "devnet", rpcEndpoint: "local-proxy" },
  () => connected);
  const lease = memory.lease();
  let finishSigning: (transaction: Transaction) => void = () => {};
  let announceSigning: () => void = () => {};
  const signingStarted = new Promise<void>((resolve) => { announceSigning = resolve; });
  const pendingSignature = new Promise<Transaction>((resolve) => { finishSigning = resolve; });
  const wallet = { publicKey: payer.publicKey,
    signTransaction: async () => { announceSigning(); return pendingSignature; },
  } as unknown as AnchorWallet;
  let sends = 0;
  const connection = {
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 200 }),
    sendRawTransaction: async (raw: Uint8Array) => {
      sends += 1;
      return utils.bytes.bs58.encode(Transaction.from(raw).signature!);
    },
  } as unknown as Connection;
  const pending = broadcastWalletTransactionHttp(connection, wallet, payer.publicKey,
    transaction, { assertCurrentContext: () => memory.assertCurrent(lease) });
  await signingStarted;
  connected = false; // Adapter changes synchronously; provider cleanup has not run.
  transaction.partialSign(payer);
  finishSigning(transaction);
  await assert.rejects(pending, /wallet or network changed/);
  assert.equal(sends, 0);
  connected = true;
  assert.equal(memory.isCurrent(lease), false);
});
