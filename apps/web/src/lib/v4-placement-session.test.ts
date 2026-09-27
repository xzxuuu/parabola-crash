import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Keypair, PublicKey, SystemProgram, Transaction,
  TransactionInstruction } from "@solana/web3.js";
import { InMemoryPlaySession,
  type V4SponsoredPlacementInput } from "./play-session.ts";
import { inspectV4SponsorPlacement }
  from "../../../engine/src/referral-v4-sponsor-gateway.ts";
import type { V4WagerCandidate } from "./referral-v4-wager-candidate.ts";

const hash = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest();
const seed = (value: bigint) => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(value);
  return bytes;
};

function fixture() {
  const programId = Keypair.generate().publicKey;
  const owner = Keypair.generate().publicKey;
  const sponsor = Keypair.generate().publicKey;
  const referrer = Keypair.generate().publicKey;
  const campaignIdHash = hash("placement campaign");
  const candidateIdl = JSON.parse(readFileSync(new URL(
    "../../../../review-candidates/v4-devnet-2026-09-27/crash_bankroll.devnet.json",
    import.meta.url), "utf8")) as Record<string, unknown>;
  candidateIdl.address = programId.toBase58();
  const idlBytes = Buffer.from(JSON.stringify(candidateIdl));
  const review = { programId, genesisHash: "placement-test-genesis",
    reviewedProgramDataSha256: "ab".repeat(32),
    reviewedIdlSha256: hash(idlBytes).toString("hex"),
    idlBytes, campaignIdHash, policyHash: hash("placement policy") };
  const session = new InMemoryPlaySession({ programId, owner,
    genesisHash: review.genesisHash, expiresAtSlot: 300n,
    maxStake: 20_000_000n, maxCumulativeStake: 100_000_000n }, 100n);
  const grant = { owner, delegate: session.delegate, active: true,
    expiresAtSlot: 300n, maxStake: 20_000_000n,
    maxCumulativeStake: 100_000_000n, usedStake: 0n };
  session.activate(grant, 100n);
  const pda = (name: string, ...parts: Uint8Array[]) =>
    PublicKey.findProgramAddressSync([Buffer.from(name), ...parts], programId)[0];
  const roundId = 8n;
  const round = pda("round", seed(roundId));
  const vault = pda("vault");
  const escrow = pda("referral_escrow_v4", campaignIdHash);
  const epoch = pda("referral_epoch_v4", escrow.toBuffer(), seed(0n));
  const router = pda("referral_router_v4", vault.toBuffer());
  const binding = pda("referral_binding", owner.toBuffer());
  const ownerVolume = pda("referral_owner_epoch_v4", escrow.toBuffer(),
    seed(0n), owner.toBuffer());
  const playBet = pda("play_bet_v4", round.toBuffer(), owner.toBuffer());
  const metas = [
    [vault, true, false], [round, true, false],
    [pda("play", owner.toBuffer()), true, false],
    [pda("play_session", owner.toBuffer()), true, false],
    [router, false, false], [escrow, true, false], [epoch, true, false],
    [binding, false, false], [referrer, false, false],
    [ownerVolume, true, false], [playBet, true, false],
    [session.delegate, false, true], [sponsor, true, true],
    [SystemProgram.programId, false, false],
  ] as const;
  const data = Buffer.alloc(20);
  hash("global:place_referral_play_bet_v4").subarray(0, 8).copy(data);
  data.writeBigUInt64LE(10_000_000n, 8);
  data.writeUInt32LE(20_000, 16);
  const instruction = new TransactionInstruction({ programId, data,
    keys: metas.map(([pubkey, isWritable, isSigner]) => ({
      pubkey, isWritable, isSigner,
    })) });
  const candidate: V4WagerCandidate = {
    kind: "source-only-v4-wager-candidate", funding: "play-balance",
    instruction, positionAddress: playBet, observedSlot: 100n,
    validBeforeSlot: 130n,
    route: { kind: "source-only-v4-account-preflight",
      finalizedSlot: 90, programId: programId.toBase58(),
      programDataSha256: review.reviewedProgramDataSha256,
      idlSha256: review.reviewedIdlSha256,
      router: router.toBase58(), escrow: escrow.toBase58(),
      epoch: epoch.toBase58(), epochIndex: "0",
      binding: binding.toBase58(), referrer: referrer.toBase58(),
      ownerVolume: ownerVolume.toBase58(), ownerVolumeExists: false,
      placementBudgetLamports: "1000000" },
  };
  const input: V4SponsoredPlacementInput = { candidate, review, grant,
    sponsor, roundId, roundStartSlot: 130n, roundEndSlot: 250n,
    stake: 10_000_000n, maxCashoutBps: 20_000,
    observedSlot: 101n, observedGenesisHash: review.genesisHash,
    blockhash: Keypair.generate().publicKey.toBase58(),
    lastValidBlockHeight: 400 };
  return { session, input, round, playBet, sponsor, referrer, campaignIdHash };
}

test("V4 session signs only the reviewed Play Balance placement", async () => {
  const { session, input, round, playBet, sponsor,
    referrer, campaignIdHash } = fixture();
  try {
    const prepared = await session.prepareV4SponsoredPlacement(input);
    assert.equal(prepared.kind, "source-only-v4-placement-candidate");
    assert.equal(prepared.round.toBase58(), round.toBase58());
    assert.equal(prepared.playBet.toBase58(), playBet.toBase58());
    assert.equal(prepared.sponsor.toBase58(), sponsor.toBase58());
    assert.equal(prepared.transactionBase64,
      Buffer.from(prepared.serializedTransaction).toString("base64"));
    const tx = Transaction.from(prepared.serializedTransaction);
    assert.equal(tx.instructions.length, 2);
    assert.equal(tx.signatures.length, 2);
    assert.equal(tx.signatures[0]!.publicKey.toBase58(), sponsor.toBase58());
    assert.equal(tx.signatures[0]!.signature, null);
    assert.equal(tx.signatures[1]!.publicKey.toBase58(), session.delegate.toBase58());
    assert.equal(tx.verifySignatures(false), true);
    const inspected = inspectV4SponsorPlacement(prepared.serializedTransaction,
      { genesisHash: input.review.genesisHash,
        programId: input.review.programId,
        programDataSha256: input.review.reviewedProgramDataSha256,
        idlSha256: input.review.reviewedIdlSha256,
        idlBytes: input.review.idlBytes },
      { sponsor, owner: session.owner, referrer,
        delegate: session.delegate, roundId: input.roundId,
        campaignIdHash, epochIndex: 0n,
        stake: input.stake, maxCashoutBps: input.maxCashoutBps });
    assert.equal(inspected.playBet, playBet.toBase58());
    assert.equal(inspected.maximumFeeLamports, 10_000n);
  } finally { session.dispose(); }
});

test("V4 session refuses changed instruction, cap, pin, and cutoff", async () => {
  const { session, input } = fixture();
  try {
    const withInstruction = (mutate: (instruction: TransactionInstruction) => void) => {
      const instruction = new TransactionInstruction({
        programId: input.candidate.instruction.programId,
        data: Buffer.from(input.candidate.instruction.data),
        keys: input.candidate.instruction.keys.map((key) => ({ ...key })),
      });
      mutate(instruction);
      return { ...input, candidate: { ...input.candidate, instruction } };
    };
    await assert.rejects(session.prepareV4SponsoredPlacement(withInstruction(
      (instruction) => { instruction.keys[8]!.isWritable = true; })),
    /instruction differs/);
    await assert.rejects(session.prepareV4SponsoredPlacement(withInstruction(
      (instruction) => { instruction.data.writeUInt32LE(30_000, 16); })),
    /instruction differs/);
    await assert.rejects(session.prepareV4SponsoredPlacement({ ...input,
      review: { ...input.review, reviewedIdlSha256: "ff".repeat(32) } }),
    /candidate or session window|IDL differs/);
    await assert.rejects(session.prepareV4SponsoredPlacement({ ...input,
      observedSlot: 127n }), /candidate or session window/);
    await assert.rejects(session.prepareV4SponsoredPlacement({ ...input,
      candidate: { ...input.candidate, funding: "wallet" } }),
    /candidate or session window/);
  } finally { session.dispose(); }
});
