import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { PublicKey, SystemProgram, type Connection } from "@solana/web3.js";
import { LOCAL_FIXTURE_PROGRAM_ID } from "./cluster.ts";
import { readMixedPositionSnapshot, type MigrationRoundCandidates,
  type MixedPositionKind } from "./mixed-position-snapshot.ts";

const program = new PublicKey(LOCAL_FIXTURE_PROGRAM_ID);
const owner = new PublicKey("5DkfuQgpgGMdpWbPnNDwnBaNyEzFYYEBpTfGeQLzkF2w");
const referrer = new PublicKey("Hsh6AFMdkiZv2LvuXeFFoeEKMXci7XLxDcKYmJEUmqhq");
const sponsor = new PublicKey("7PDrHRRfGt9EhjjwgdpsWBQ8mYhNq3CzYRjLCaxqJZBB");
const escrow = new PublicKey("5pnyLWp8oFdTuzAuyhCVjMybeEWStYFJuBpH4MngeYM9");
const epoch = new PublicKey("AhqTkbJFLkHgPjEUEXmAgGeP88JFbHbKS15WRskAaBfb");
const genesis = "local-validator-genesis";
const roundId = "7";
const encode = new TextEncoder();
const u64Bytes = (value: bigint) => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(value); return bytes; };
const pda = (seed: string, ...parts: Uint8Array[]) =>
  PublicKey.findProgramAddressSync([encode.encode(seed), ...parts], program);
const put64 = (bytes: Buffer, at: number, value: bigint) => bytes.writeBigUInt64LE(value, at);
const put32 = (bytes: Buffer, at: number, value: number) => bytes.writeUInt32LE(value, at);
const putKey = (bytes: Buffer, at: number, value: PublicKey) => value.toBuffer().copy(bytes, at);
const disc = (name: string) => createHash("sha256").update(`account:${name}`).digest().subarray(0, 8);

type FixtureAccount = { owner: PublicKey; executable: boolean; data: Buffer; lamports: number };
function account(name: string, size: number, bump: number): FixtureAccount {
  const data = Buffer.alloc(size);
  disc(name).copy(data, 0); data[size - 1] = bump;
  return { owner: program, executable: false, data, lamports: 1_000_000 };
}

function fixture() {
  const [round, roundBump] = pda("round", u64Bytes(BigInt(roundId)));
  const [vault] = pda("vault");
  const roundAccount = account("Round", 191, roundBump);
  putKey(roundAccount.data, 8, vault);
  put64(roundAccount.data, 40, BigInt(roundId));
  put64(roundAccount.data, 48, 120n); put64(roundAccount.data, 56, 240n);
  roundAccount.data[189] = 0;
  const keys = {
    "wallet-v2": pda("bet", round.toBytes(), owner.toBytes(), u64Bytes(1n)),
    "play-v2": pda("play_bet", round.toBytes(), owner.toBytes()),
    "wallet-v4": pda("bet_v4", round.toBytes(), owner.toBytes(), u64Bytes(2n)),
    "play-v4": pda("play_bet_v4", round.toBytes(), owner.toBytes()),
  } satisfies Record<MixedPositionKind, [PublicKey, number]>;
  const makeBet = (kind: MixedPositionKind) => {
    const play = kind.startsWith("play");
    const v4 = kind.endsWith("v4");
    const name = kind === "wallet-v2" ? "Bet" : kind === "play-v2" ? "PlayBet" :
      kind === "wallet-v4" ? "BetV4" : "PlayBetV4";
    const size = kind === "wallet-v2" ? 122 : kind === "play-v2" ? 186 :
      kind === "wallet-v4" ? 234 : 298;
    const bet = account(name, size, keys[kind][1]);
    putKey(bet.data, 8, round); putKey(bet.data, 40, owner);
    if (play) { putKey(bet.data, 72, sponsor); putKey(bet.data, 104, sponsor); }
    else put64(bet.data, v4 ? 168 : 72, kind === "wallet-v4" ? 2n : 1n);
    if (v4) {
      putKey(bet.data, play ? 136 : 72, referrer);
      putKey(bet.data, play ? 168 : 104, escrow);
      putKey(bet.data, play ? 200 : 136, epoch);
      put64(bet.data, play ? 264 : 208, 100n);
      put64(bet.data, play ? 280 : 224, 100_000n);
    }
    const stakeAt = v4 ? play ? 232 : 176 : play ? 136 : 80;
    const capAt = v4 ? play ? 240 : 184 : play ? 144 : 88;
    const maxAt = v4 ? play ? 244 : 188 : play ? 148 : 92;
    put64(bet.data, stakeAt, 10_000_000n); put32(bet.data, capAt, 20_000);
    put64(bet.data, maxAt, 20_000_000n);
    if (play) {
      put32(bet.data, v4 ? 252 : 156, 11_000);
      put64(bet.data, v4 ? 256 : 160, 130n);
    }
    return bet;
  };
  const accounts = new Map<string, FixtureAccount>([[round.toBase58(), roundAccount]]);
  for (const kind of Object.keys(keys) as MixedPositionKind[]) {
    accounts.set(keys[kind][0].toBase58(), makeBet(kind));
  }
  let contextSlot = 200;
  let genesisHash = genesis;
  let truncated = false;
  const connection = {
    getGenesisHash: async () => genesisHash,
    getMultipleAccountsInfoAndContext: async (addresses: PublicKey[], config: { commitment: string; minContextSlot?: number }) => {
      assert.equal(config.commitment, "finalized");
      const value = addresses.map((address) => accounts.get(address.toBase58()) ?? null);
      if (truncated) value.pop();
      return { context: { slot: contextSlot }, value };
    },
  } as unknown as Pick<Connection, "getGenesisHash" | "getMultipleAccountsInfoAndContext">;
  const candidates: MigrationRoundCandidates[] = [{ roundId, walletV2Nonces: ["1"], walletV4Nonces: ["2"] }];
  return { connection, candidates, accounts, keys, round, roundAccount,
    setSlot(value: number) { contextSlot = value; },
    setGenesis(value: string) { genesisHash = value; },
    truncate() { truncated = true; } };
}

test("one finalized snapshot keeps simultaneous V2 and V4 wallet and Play positions distinct", async () => {
  const item = fixture();
  const result = await readMixedPositionSnapshot(item.connection, program, owner, genesis, item.candidates);
  assert.equal(result.contextSlot, 200);
  assert.deepEqual(result.positions.map((position) => position.kind),
    ["play-v2", "play-v4", "wallet-v2", "wallet-v4"]);
  assert.deepEqual(result.positions.map((position) => position.status),
    ["cashout-recorded", "cashout-recorded", "awaiting-flight-or-cashout", "awaiting-flight-or-cashout"]);
  assert.equal(result.positions.find((position) => position.kind === "wallet-v4")?.nonce, "2");
  assert.equal(result.positions.find((position) => position.kind === "play-v4")?.referrer, referrer.toBase58());
  assert.deepEqual(result.missingCandidates, []);
  assert.equal(result.completeness, "candidate-only-needs-audited-index");
  assert.equal(result.mayHaveUndiscoveredPositions, true);
});

test("missing candidate and unknown nonce index remain explicit", async () => {
  const item = fixture();
  item.accounts.delete(item.keys["play-v4"][0].toBase58());
  const result = await readMixedPositionSnapshot(item.connection, program, owner, genesis,
    [{ roundId, walletV2Nonces: null, walletV4Nonces: null }]);
  assert.deepEqual(result.positions.map((position) => position.kind), ["play-v2"]);
  assert.deepEqual(result.unindexedWalletNamespaces, [
    { kind: "wallet-v2", roundId }, { kind: "wallet-v4", roundId },
  ]);
  assert.deepEqual(result.missingCandidates.map((entry) => entry.kind), ["play-v4"]);
  assert.equal(result.completeness, "candidate-only-needs-audited-index");
});

test("settled V2 and V4 accounts have distinct payout statuses", async () => {
  const item = fixture();
  item.roundAccount.data[189] = 1; put32(item.roundAccount.data, 160, 12_000);
  for (const kind of Object.keys(item.keys) as MixedPositionKind[]) {
    const bet = item.accounts.get(item.keys[kind][0].toBase58())!;
    const play = kind.startsWith("play"); const v4 = kind.endsWith("v4");
    bet.data[v4 ? play ? 296 : 232 : play ? 184 : 120] = 1;
    if (play) {
      put64(bet.data, v4 ? 288 : 176, 200n);
      put64(bet.data, v4 ? 272 : 168, 11_000_000n);
    }
  }
  const result = await readMixedPositionSnapshot(item.connection, program, owner, genesis, item.candidates);
  assert.deepEqual(result.positions.map((position) => position.status),
    ["settled-win", "settled-win", "settled-loss", "settled-loss"]);
  const v4 = item.accounts.get(item.keys["wallet-v4"][0].toBase58())!;
  put64(v4.data, 216, 5_000_000n);
  const mismatch = await readMixedPositionSnapshot(item.connection, program, owner, genesis, item.candidates);
  assert.equal(mismatch.positions.find((position) => position.kind === "wallet-v4")?.status, "payout-mismatch");
});

test("wrong owner, round, discriminator, or account owner fails the whole snapshot", async () => {
  for (const change of [
    (item: ReturnType<typeof fixture>) => putKey(item.accounts.get(item.keys["wallet-v2"][0].toBase58())!.data, 40, sponsor),
    (item: ReturnType<typeof fixture>) => putKey(item.accounts.get(item.keys["play-v4"][0].toBase58())!.data, 8, owner),
    (item: ReturnType<typeof fixture>) => put64(item.roundAccount.data, 40, 8n),
    (item: ReturnType<typeof fixture>) => { item.accounts.get(item.keys["wallet-v4"][0].toBase58())!.data[0] ^= 1; },
    (item: ReturnType<typeof fixture>) => { item.accounts.get(item.keys["play-v2"][0].toBase58())!.owner = SystemProgram.programId; },
    (item: ReturnType<typeof fixture>) => { put64(item.accounts.get(item.keys["play-v4"][0].toBase58())!.data, 280, 0n); },
  ]) {
    const item = fixture(); change(item);
    await assert.rejects(readMixedPositionSnapshot(item.connection, program, owner, genesis, item.candidates),
      /owner, round|wrong owner|layout|discriminator|PDA bump|Round identity|wager fields/);
  }
});

test("duplicate candidates, stale contexts, and truncated snapshots never report absence", async () => {
  const item = fixture();
  await assert.rejects(readMixedPositionSnapshot(item.connection, program, owner, genesis,
    [{ roundId, walletV2Nonces: ["1", "1"], walletV4Nonces: [] }]), /duplicate wallet nonce/);
  await assert.rejects(readMixedPositionSnapshot(item.connection, program, owner, genesis,
    [...item.candidates, ...item.candidates]), /duplicate round/);
  item.setSlot(99);
  await assert.rejects(readMixedPositionSnapshot(item.connection, program, owner, genesis,
    item.candidates, 100), /stale or incomplete/);
  item.setSlot(200); item.truncate();
  await assert.rejects(readMixedPositionSnapshot(item.connection, program, owner, genesis,
    item.candidates), /stale or incomplete/);
  const wrongGenesis = fixture(); wrongGenesis.setGenesis("another-validator");
  await assert.rejects(readMixedPositionSnapshot(wrongGenesis.connection, program, owner, genesis,
    wrongGenesis.candidates), /genesis differs/);
  const changed = fixture();
  let checked = 0;
  const connection = { ...changed.connection, getGenesisHash: async () => ++checked === 1 ? genesis : "another-validator" };
  await assert.rejects(readMixedPositionSnapshot(connection, program, owner, genesis,
    changed.candidates), /genesis changed/);
  const emptyCandidateList = fixture();
  const scoped = await readMixedPositionSnapshot(emptyCandidateList.connection, program, owner, genesis,
    [{ roundId, walletV2Nonces: [], walletV4Nonces: [] }]);
  assert.equal(scoped.positions.length, 2);
  assert.equal(scoped.mayHaveUndiscoveredPositions, true);
});
