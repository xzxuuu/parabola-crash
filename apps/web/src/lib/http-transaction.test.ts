import assert from "node:assert/strict";
import test from "node:test";
import { utils } from "@coral-xyz/anchor";
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import { Keypair, SystemProgram, Transaction, type Connection } from "@solana/web3.js";
import { broadcastWalletTransactionHttp, confirmSignatureHttp, sendPreparedWalletTransactionHttp, sendWalletTransactionHttp, UnknownSignedTransactionError } from "./http-transaction.ts";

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
