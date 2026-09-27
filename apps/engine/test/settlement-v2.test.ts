import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { PublicKey, type Connection, type TransactionInstruction } from "@solana/web3.js";
import { PLAY_BET_ACCOUNT_BYTES, SolanaGateway, WALLET_BET_ACCOUNT_BYTES } from "../src/solana.ts";

const disc = (scope: string, name: string) => createHash("sha256").update(`${scope}:${name}`).digest().subarray(0, 8);
const le64 = (value: bigint) => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(value); return bytes; };
const le32 = (value: number) => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); return bytes; };

test("settlement finds both bet generations and routes payouts to the matching account", async () => {
  const programId = new PublicKey(Buffer.alloc(32, 19));
  const vault = PublicKey.findProgramAddressSync([Buffer.from("vault")], programId)[0];
  const guard = PublicKey.findProgramAddressSync([Buffer.from("exit_guard"), vault.toBuffer()], programId)[0];
  const round = PublicKey.findProgramAddressSync([Buffer.from("round"), le64(7n)], programId)[0];
  const walletPlayer = new PublicKey(Buffer.alloc(32, 21));
  const playPlayer = new PublicKey(Buffer.alloc(32, 22));
  const walletBet = PublicKey.findProgramAddressSync([
    Buffer.from("bet"), round.toBuffer(), walletPlayer.toBuffer(), le64(4n),
  ], programId)[0];
  const playBet = PublicKey.findProgramAddressSync([
    Buffer.from("play_bet"), round.toBuffer(), playPlayer.toBuffer(),
  ], programId)[0];
  const playBalance = PublicKey.findProgramAddressSync([Buffer.from("play"), playPlayer.toBuffer()], programId)[0];
  const walletBytes = Buffer.concat([
    disc("account", "Bet"), round.toBuffer(), walletPlayer.toBuffer(), le64(4n),
    le64(1000n), le32(20_000), le64(2000n), le32(0), le64(0n), le64(0n), Buffer.from([0, 1]),
  ]);
  const playBytes = Buffer.concat([
    disc("account", "PlayBet"), round.toBuffer(), playPlayer.toBuffer(),
    Buffer.alloc(32, 23), Buffer.alloc(32, 24), le64(1000n), le32(20_000), le64(2000n),
    le32(0), le64(0n), le64(0n), le64(0n), Buffer.from([0, 1]),
  ]);
  assert.equal(walletBytes.length, WALLET_BET_ACCOUNT_BYTES);
  assert.equal(playBytes.length, PLAY_BET_ACCOUNT_BYTES);
  const scanned = (pubkey: PublicKey, data: Buffer) => ({
    pubkey, account: { data, lamports: 0, owner: programId, executable: false, rentEpoch: 0 },
  });
  const scanSizes: number[] = [];
  const connection = {
    getProgramAccounts: async (_program: PublicKey, config: { filters: Array<{ dataSize?: number; memcmp?: { offset: number; bytes: string } }> }) => {
      assert.equal(config.filters[1].memcmp?.offset, 8);
      assert.equal(config.filters[1].memcmp?.bytes, round.toBase58());
      const size = config.filters[0].dataSize!;
      scanSizes.push(size);
      return size === WALLET_BET_ACCOUNT_BYTES ? [scanned(walletBet, walletBytes)] : [scanned(playBet, playBytes)];
    },
  } as unknown as Connection;
  const sent: TransactionInstruction[][] = [];
  const gateway = Object.assign(Object.create(SolanaGateway.prototype), {
    connection, programId, vaultAddress: vault, exitGuardAddress: guard,
    sendMany: async (instructions: TransactionInstruction[]) => { sent.push(instructions); return "test-signature"; },
  }) as SolanaGateway;
  const bets = await gateway.listUnsettledBets("7", 4096);
  assert.deepEqual(scanSizes.sort((a, b) => a - b), [WALLET_BET_ACCOUNT_BYTES, PLAY_BET_ACCOUNT_BYTES]);
  assert.deepEqual(bets.map((bet) => bet.kind), ["wallet", "play"]);
  await gateway.settleBets("7", bets);
  assert.equal(sent[0].length, 2);
  assert.ok(sent[0][0].data.subarray(0, 8).equals(disc("global", "settle_bet")));
  assert.ok(sent[0][1].data.subarray(0, 8).equals(disc("global", "settle_play_bet")));
  assert.ok(sent[0][0].keys[4].pubkey.equals(walletPlayer));
  assert.ok(sent[0][1].keys[4].pubkey.equals(playBalance));
  await gateway.refundBet("7", playPlayer.toBase58(), "0", "play");
  assert.ok(sent[1][0].data.subarray(0, 8).equals(disc("global", "refund_play_bet")));
});
