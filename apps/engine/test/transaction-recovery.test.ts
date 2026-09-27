import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ComputeBudgetProgram, Keypair, SystemProgram, type TransactionInstruction } from "@solana/web3.js";
import { DEFAULT_PROGRAM_ID, SolanaGateway } from "../src/solana.ts";

test("ambiguous broadcast timeout polls the already-signed transaction before retrying", async () => {
  const directory = mkdtempSync(join(tmpdir(), "crash-engine-broadcast-"));
  const operatorPath = join(directory, "operator.json");
  writeFileSync(operatorPath, JSON.stringify(Array.from(Keypair.generate().secretKey)));
  chmodSync(operatorPath, 0o600);
  try {
    const gateway = new SolanaGateway("http://127.0.0.1:8899", operatorPath, DEFAULT_PROGRAM_ID);
    let broadcasts = 0;
    let queriedSignature = "";
    Object.assign(gateway.connection, {
      getLatestBlockhash: async () => ({ blockhash: SystemProgram.programId.toBase58(), lastValidBlockHeight: 10 }),
      sendRawTransaction: async (_bytes: Uint8Array) => {
        broadcasts += 1;
        throw new Error("request aborted after RPC accepted transaction bytes");
      },
      getSignatureStatuses: async (signatures: string[]) => {
        assert.equal(signatures.length, 1);
        queriedSignature = signatures[0];
        return { context: { slot: 555 }, value: [{ slot: 550, err: null, confirmationStatus: "confirmed" }] };
      },
    });
    const recoveredSignature = await gateway.captureEntropy("0");
    assert.equal(broadcasts, 1);
    assert.equal(recoveredSignature, queriedSignature);
    assert.match(recoveredSignature, /^[1-9A-HJ-NP-Za-km-z]{64,88}$/);

    const accountConfigs: Array<{ commitment: string; minContextSlot?: number }> = [];
    const scanConfigs: Array<{ commitment: string; minContextSlot?: number }> = [];
    Object.assign(gateway.connection, {
      getAccountInfoAndContext: async (_address: unknown, config: { commitment: string; minContextSlot?: number }) => {
        accountConfigs.push(config);
        return { context: { slot: 555 }, value: null };
      },
      getProgramAccounts: async (_program: unknown, config: { commitment: string; minContextSlot?: number }) => {
        scanConfigs.push(config);
        return [];
      },
    });
    assert.equal(await gateway.readRound("0"), null);
    await gateway.listUnsettledBets("0", 1);
    await assert.rejects(gateway.readVault(), /not initialized/);
    assert.equal(await gateway.readRound("0", "finalized"), null);
    assert.deepEqual(accountConfigs.map((config) => [config.commitment, config.minContextSlot]), [
      ["confirmed", 550], ["confirmed", 555], ["finalized", undefined],
    ]);
    assert.deepEqual(scanConfigs.map((config) => config.minContextSlot), [555, 555]);
    Object.assign(gateway.connection, {
      getAccountInfoAndContext: async () => ({ context: { slot: 554 }, value: null }),
    });
    await assert.rejects(gateway.readRound("0"), /older than the required slot/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("round funding gate quotes settlement fees and rejects an underfunded operator before broadcast", async () => {
  const directory = mkdtempSync(join(tmpdir(), "crash-engine-funding-"));
  const operatorPath = join(directory, "operator.json");
  writeFileSync(operatorPath, JSON.stringify(Array.from(Keypair.generate().secretKey)));
  chmodSync(operatorPath, 0o600);
  try {
    const gateway = new SolanaGateway("http://127.0.0.1:8899", operatorPath, DEFAULT_PROGRAM_ID);
    let quotes = 0;
    let blockhashReads = 0;
    let broadcasts = 0;
    Object.assign(gateway.connection, {
      getLatestBlockhash: async () => { blockhashReads++; return { blockhash: SystemProgram.programId.toBase58(), lastValidBlockHeight: 10 }; },
      getFeeForMessage: async () => { quotes += 1; return { value: 5_000 }; },
      getBalance: async () => 3_000_000,
      sendRawTransaction: async () => { broadcasts += 1; throw new Error("must not broadcast"); },
    });
    const gatewayForTest = gateway as unknown as {
      sendMany(instructions: TransactionInstruction[], signer?: Keypair, roundRentLamports?: number): Promise<string>;
    };
    await assert.rejects(gatewayForTest.sendMany([
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1 }),
    ], undefined, 1_620_520), /settlement fee reserve 40960000/);
    await assert.rejects(gatewayForTest.sendMany([
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1 }),
    ], undefined, 1_620_520), /settlement fee reserve 40960000/);
    assert.equal(quotes, 2, "opening and single-bet settlement must both be quoted");
    assert.equal(blockhashReads, 1, "cached funding failures must not fetch another blockhash");
    assert.equal(broadcasts, 0, "an underfunded round must not reach the network");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
