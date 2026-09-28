import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { BN, BorshAccountsCoder, type Idl } from "@coral-xyz/anchor";
import { Keypair, PublicKey, SystemProgram, Transaction,
  type AccountInfo, type Connection } from "@solana/web3.js";
import { inspectV4UnboundPlacement }
  from "../../../engine/src/v4-unbound-play-placement.ts";
import { InMemoryPlaySession } from "./play-session.ts";
import { prepareV4UnboundPlacement }
  from "./v4-unbound-placement.ts";

const hash = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest();
const digest = (bytes: Uint8Array) => hash(bytes).toString("hex");
const keyAt = (data: Buffer, offset: number, key: PublicKey) =>
  key.toBuffer().copy(data, offset);
function seed(id: bigint): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(id);
  return bytes;
}

async function fixture() {
  const programId = Keypair.generate().publicKey;
  const owner = Keypair.generate().publicKey;
  const sponsor = Keypair.generate().publicKey;
  const session = new InMemoryPlaySession({ owner, programId,
    genesisHash: "unbound-browser-genesis", expiresAtSlot: 300n,
    maxStake: 20_000_000n, maxCumulativeStake: 100_000_000n }, 100n);
  const idl = JSON.parse(readFileSync(new URL(
    "../../../../review-candidates/v4-devnet-2026-09-27/crash_bankroll.devnet.json",
    import.meta.url), "utf8")) as Idl;
  idl.address = programId.toBase58();
  const idlBytes = Buffer.from(JSON.stringify(idl));
  const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
  const loaderData = PublicKey.findProgramAddressSync([programId.toBytes()],
    loader)[0];
  const pda = (name: string, ...parts: Uint8Array[]) =>
    PublicKey.findProgramAddressSync([Buffer.from(name), ...parts], programId);
  const [vault, vaultBump] = pda("vault");
  const [round, roundBump] = pda("round", seed(7n));
  const [play, playBump] = pda("play", owner.toBytes());
  const [sessionAddress, sessionBump] = pda("play_session", owner.toBytes());
  const bet = pda("play_bet", round.toBytes(), owner.toBytes())[0];
  const binding = pda("referral_binding", owner.toBytes())[0];
  const account = (data: Buffer, ownerKey = programId,
    executable = false): AccountInfo<Buffer> => ({ data, owner: ownerKey,
      executable, lamports: 10_000_000_000, rentEpoch: 0 });
  const programData = Buffer.alloc(100, 7);
  programData.writeUInt32LE(3, 0);
  programData.writeBigUInt64LE(40n, 4);
  const pointer = Buffer.alloc(36);
  pointer.writeUInt32LE(2, 0);
  keyAt(pointer, 4, loaderData);
  const decodedAccount = (name: string, length: number, bump: number) => {
    const bytes = Buffer.alloc(length);
    hash(`account:${name}`).subarray(0, 8).copy(bytes);
    bytes[length - 1] = bump;
    return bytes;
  };
  const vaultData = decodedAccount("Vault", 198, vaultBump);
  vaultData.writeBigUInt64LE(7n, 144);
  vaultData[194] = 1;
  const roundData = decodedAccount("Round", 191, roundBump);
  keyAt(roundData, 8, vault);
  roundData.writeBigUInt64LE(7n, 40);
  roundData.writeBigUInt64LE(130n, 48);
  roundData.writeBigUInt64LE(250n, 56);
  const commitment = hash("unbound sealed round");
  commitment.copy(roundData, 64);
  const playData = decodedAccount("PlayAccount", 81, playBump);
  keyAt(playData, 8, owner);
  playData.writeBigUInt64LE(50_000_000n, 40);
  const sessionData = await new BorshAccountsCoder(idl).encode(
    "PlaySession", { owner, delegate: session.delegate,
      expires_at_slot: new BN(300), max_stake: new BN(20_000_000),
      max_cumulative_stake: new BN(100_000_000),
      used_stake: new BN(0), active: true, bump: sessionBump });
  const accounts = new Map<string, AccountInfo<Buffer>>([
    [programId.toBase58(), account(pointer, loader, true)],
    [loaderData.toBase58(), account(programData, loader)],
    [vault.toBase58(), account(vaultData)],
    [round.toBase58(), account(roundData)],
    [play.toBase58(), account(playData)],
    [sessionAddress.toBase58(), account(sessionData)],
  ]);
  let tip = 101;
  let bank = 100;
  const connection = {
    getGenesisHash: async () => session.genesisHash,
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[]) => ({
      context: { slot: bank },
      value: keys.map((key) => accounts.get(key.toBase58()) ?? null),
    }),
    getSlot: async () => tip,
    getLatestBlockhash: async () => ({
      blockhash: Keypair.generate().publicKey.toBase58(),
      lastValidBlockHeight: 400,
    }),
  } as unknown as Pick<Connection, "getGenesisHash" |
    "getMultipleAccountsInfoAndContext" | "getSlot" | "getLatestBlockhash">;
  const review = { programId, genesisHash: session.genesisHash,
    reviewedProgramDataSha256: digest(programData),
    reviewedIdlSha256: digest(idlBytes), idlBytes,
    campaignIdHash: hash("campaign"), policyHash: hash("policy") };
  const input = { connection, review, session, sponsor,
    round: { id: 7n, startSlot: 130n, endSlot: 250n,
      seedCommitmentHex: commitment.toString("hex") },
    stake: 10_000_000n, maxCashoutBps: 20_000 };
  return { input, accounts, roundData, binding, session,
    setTip: (value: number) => { tip = value; },
    setBank: (value: number) => { bank = value; } };
}

test("browser unbound placement signs exact legacy PlayBet bytes accepted by the engine", async () => {
  const f = await fixture();
  try {
    const prepared = await prepareV4UnboundPlacement(f.input);
    assert.equal(prepared.kind, "source-only-v4-unbound-placement-candidate");
    const tx = Transaction.from(prepared.serializedTransaction);
    assert.equal(tx.signatures.length, 2);
    assert.equal(tx.signatures[0]?.signature, null);
    assert.equal(tx.verifySignatures(false), true);
    const inspected = inspectV4UnboundPlacement(prepared.serializedTransaction,
      { genesisHash: f.input.review.genesisHash,
        programId: f.input.review.programId,
        programDataSha256: f.input.review.reviewedProgramDataSha256,
        idlSha256: f.input.review.reviewedIdlSha256,
        idlBytes: f.input.review.idlBytes },
      { sponsor: f.input.sponsor, owner: f.session.owner,
        delegate: f.session.delegate, roundId: f.input.round.id,
        stake: f.input.stake, maxCashoutBps: f.input.maxCashoutBps });
    assert.equal(inspected.playBet, prepared.playBet.toBase58());
  } finally { f.session.dispose(); }
});

test("browser unbound placement rejects a binding, changed round, and expired window", async () => {
  const f = await fixture();
  try {
    f.accounts.set(f.binding.toBase58(), {
      data: Buffer.alloc(0), owner: SystemProgram.programId,
      executable: false, lamports: 1, rentEpoch: 0,
    });
    await assert.rejects(prepareV4UnboundPlacement(f.input), /ineligible/);
    f.accounts.delete(f.binding.toBase58());
    f.roundData[189] = 1;
    await assert.rejects(prepareV4UnboundPlacement(f.input), /changed before signing/);
    f.roundData[189] = 0;
    f.setBank(127);
    f.setTip(128);
    await assert.rejects(prepareV4UnboundPlacement(f.input),
      /Betting closed during verification/);
  } finally { f.session.dispose(); }
});

test("browser placement tolerates proxy transit lag but rejects an old bank", async () => {
  const f = await fixture();
  try {
    f.setTip(108);
    const prepared = await prepareV4UnboundPlacement(f.input);
    assert.equal(prepared.roundId, 7n);
    f.setTip(109);
    await assert.rejects(prepareV4UnboundPlacement(f.input),
      /processed account snapshot is stale/);
  } finally { f.session.dispose(); }
});
