import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { PublicKey, Transaction } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "./cluster.ts";
import type { V4AwardAction } from "./referral-v4-award-keeper.ts";
import { MAX_FORWARD_SLOTS, MAX_TRANSCRIPT_BYTES, base58,
  pinnedProgramDataForIdentity, sameFinalizedBlock,
  type CheckedBlock, type V4SponsorAbsenceRpc }
  from "./referral-v4-sponsor-absence.ts";
import type { V4AwardSenderIdentity } from "./referral-v4-award-sender.ts";

export type V4AwardAbsenceRpc = V4SponsorAbsenceRpc;
export type V4AwardAbsenceRow = Record<string, unknown> & {
  signature: string; epoch_index: string; action_kind: V4AwardAction["kind"];
  owner: string | null; referrer: string | null;
  expected_pool: string | null; observed_slot: number;
  status: string; signed_transaction: Uint8Array; signed_sha256: string;
  last_valid_block_height: number; finalized_floor_slot: number | null;
  finalized_floor_height: number | null; finalized_floor_hash: string | null;
  absence_digest: string | null; absence_terminal_slot: number | null;
  absence_terminal_height: number | null;
  finalized_slot: number | null;
};
export type V4AwardAbsenceProof = Readonly<{
  signature: string; epochIndex: string; actionKind: string;
  programId: string; programDataSha256: string; payer: string;
  genesisHash: string; providerHosts: readonly [string, string];
  signedSha256: string; rowDigest: string;
  floorSlot: number; floorHeight: number; floorHash: string;
  terminalSlot: number; terminalHeight: number; lastValidBlockHeight: number;
  blockDigest: string; transcriptSha256: string;
}>;
export type V4AwardAbsenceScan = Readonly<{
  proof: V4AwardAbsenceProof; blocks: readonly CheckedBlock[];
}>;

const PREFIX = "PARABOLA_REFERRAL_V4_AWARD_ABSENCE_V1\n";
const TRANSCRIPT_PREFIX = "PARABOLA_REFERRAL_V4_AWARD_ABSENCE_TRANSCRIPT_V1\n";
const sha = (value: Uint8Array | string) => createHash("sha256")
  .update(value).digest("hex");
const safe = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const key = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  try { return new PublicKey(value).toBase58() === value; }
  catch { return false; }
};
const produced = (value: unknown, start: number, end: number): value is number[] =>
  Array.isArray(value) && value.every((slot, index) => safe(slot) &&
    slot >= start && slot <= end && (index === 0 || slot > value[index - 1]));
export class V4AwardAbsenceError extends Error {}
const fail = (reason: string): never => {
  throw new V4AwardAbsenceError(`V4 award absence: ${reason}`);
};
export function awardRowDigest(row: V4AwardAbsenceRow): string {
  return sha(JSON.stringify(Object.entries(row).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0).map(([name, value]) => [name,
    value instanceof Uint8Array ? Buffer.from(value).toString("hex") : value])));
}
function checkedRow(row: V4AwardAbsenceRow,
  identity: V4AwardSenderIdentity): void {
  if (row.status !== "pending" || !safe(row.finalized_floor_slot) ||
      !safe(row.finalized_floor_height) || !key(row.finalized_floor_hash) ||
      !safe(row.last_valid_block_height) ||
      row.finalized_floor_height >= row.last_valid_block_height ||
      !/^[0-9a-f]{64}$/.test(row.signed_sha256) ||
      row.absence_digest !== null || row.absence_terminal_slot !== null ||
      row.absence_terminal_height !== null) {
    fail("pending award lacks a valid pre-signing floor");
  }
  let tx: Transaction;
  try { tx = Transaction.from(Buffer.from(row.signed_transaction)); }
  catch { fail("saved signed award is malformed"); }
  const bytes = Buffer.from(row.signed_transaction);
  if (!tx!.serialize().equals(bytes) || !tx!.verifySignatures() ||
      tx!.signatures.length !== 1 || !tx!.signature ||
      base58(tx!.signature) !== row.signature ||
      tx!.feePayer?.toBase58() !== identity.payer ||
      tx!.instructions.length !== 1 ||
      tx!.instructions[0].programId.toBase58() !== identity.programId ||
      sha(bytes) !== row.signed_sha256) {
    fail("saved signed award differs from journal");
  }
}
function classify(block: CheckedBlock, signature: string): void {
  if (block.transactions.some((tx) => tx.signature === signature)) {
    fail(`saved award signature was included at slot ${block.slot}`);
  }
}
function proofDigest(binding: Omit<V4AwardAbsenceProof,
  "blockDigest" | "transcriptSha256">, blocks: readonly CheckedBlock[]): string {
  return sha(PREFIX + JSON.stringify({ ...binding,
    blocks: blocks.map((block) => block.digest) }));
}

/** Complete bounded finalized block scan. The caller retains the exclusive
 * journal lock and atomically persists and replays the returned transcript. */
export async function scanV4AwardAbsence(row: V4AwardAbsenceRow,
  identity: V4AwardSenderIdentity, network: "devnet" | "localnet",
  rpcs: readonly [V4AwardAbsenceRpc, V4AwardAbsenceRpc],
  assertHeld: () => void): Promise<V4AwardAbsenceScan> {
  try {
    assertHeld(); checkedRow(row, identity);
    if (!rpcs[0] || !rpcs[1] || rpcs[0] === rpcs[1] ||
        network === "devnet" && (identity.programId !== DEVNET_PROGRAM_ID ||
          identity.genesisHash !== DEVNET_GENESIS_HASH ||
          rpcs.some((rpc) => new URL(rpc.rpcEndpoint).protocol !== "https:"))) {
      fail("canonical deployment and two archival providers are required");
    }
    const genesis = await Promise.all(rpcs.map((rpc) => rpc.getGenesisHash()));
    if (!genesis[0] || genesis[0] !== genesis[1] ||
        genesis[0] !== identity.genesisHash) {
      fail("archival genesis differs from journal");
    }
    const floorSlot = row.finalized_floor_slot!;
    const floorHeight = row.finalized_floor_height!;
    const lastValid = row.last_valid_block_height;
    if (network === "devnet") {
      const deployment = await pinnedProgramDataForIdentity(rpcs[0], rpcs[1],
        identity, floorSlot);
      if (floorSlot <= deployment) fail("floor precedes reviewed deployment");
    }
    const [heads, firstAvailable] = await Promise.all([
      Promise.all(rpcs.map((rpc) => rpc.getSlot("finalized"))),
      Promise.all(rpcs.map((rpc) => rpc.getFirstAvailableBlock())),
    ]);
    if ([...heads, ...firstAvailable].some((value) => !safe(value)) ||
        firstAvailable.some((value) => value > floorSlot)) {
      fail("saved finalized floor is pruned or unavailable");
    }
    const from = floorSlot + 1;
    const end = Math.min(...heads, floorSlot + MAX_FORWARD_SLOTS);
    if (end < from) fail("archive has not advanced past the floor");
    const [anchorA, anchorB, producedA, producedB] = await Promise.all([
      rpcs[0].getBlocks(floorSlot, floorSlot, "finalized"),
      rpcs[1].getBlocks(floorSlot, floorSlot, "finalized"),
      rpcs[0].getBlocks(from, end, "finalized"),
      rpcs[1].getBlocks(from, end, "finalized"),
    ]);
    if (!produced(anchorA, floorSlot, floorSlot) || anchorA.length !== 1 ||
        !produced(anchorB, floorSlot, floorSlot) ||
        JSON.stringify(anchorA) !== JSON.stringify(anchorB) ||
        !produced(producedA, from, end) ||
        !produced(producedB, from, end) ||
        JSON.stringify(producedA) !== JSON.stringify(producedB)) {
      fail("archival produced-slot streams disagree");
    }
    const blocks: CheckedBlock[] = [];
    const transcript = createHash("sha256").update(TRANSCRIPT_PREFIX);
    let bytes = 0;
    const append = (block: CheckedBlock) => {
      const encoded = JSON.stringify(block);
      bytes += Buffer.byteLength(encoded) + 1;
      if (bytes > MAX_TRANSCRIPT_BYTES) fail("transcript exceeds durable bound");
      blocks.push(block);
      transcript.update(encoded).update("\n");
    };
    const anchor = await sameFinalizedBlock(floorSlot, rpcs[0], rpcs[1],
      identity.programId, identity.payer);
    if (anchor.blockhash !== row.finalized_floor_hash ||
        anchor.blockHeight !== floorHeight) {
      fail("archive anchor differs from saved pre-signing floor");
    }
    classify(anchor, row.signature); append(anchor);
    let previous = anchor;
    let terminal: CheckedBlock | null = null;
    for (const slot of producedA) {
      const block = await sameFinalizedBlock(slot, rpcs[0], rpcs[1],
        identity.programId, identity.payer);
      if (block.parentSlot !== previous.slot ||
          block.previousBlockhash !== previous.blockhash ||
          block.blockHeight !== previous.blockHeight + 1) {
        fail(`finalized block chain has a gap before ${slot}`);
      }
      classify(block, row.signature); append(block);
      previous = block;
      if (block.blockHeight > lastValid) { terminal = block; break; }
    }
    if (!terminal) throw new V4AwardAbsenceError(
      "V4 award absence: bounded archive did not reach blockhash expiry");
    const terminalBlock = terminal as CheckedBlock;
    if (network === "devnet") {
      await pinnedProgramDataForIdentity(rpcs[0], rpcs[1],
        identity, floorSlot);
    }
    const afterGenesis = await Promise.all(rpcs.map((rpc) => rpc.getGenesisHash()));
    assertHeld();
    if (afterGenesis[0] !== genesis[0] || afterGenesis[1] !== genesis[1]) {
      fail("archival genesis changed during scan");
    }
    const binding = { signature: row.signature, epochIndex: row.epoch_index,
      actionKind: row.action_kind, programId: identity.programId,
      programDataSha256: identity.programDataSha256, payer: identity.payer,
      genesisHash: genesis[0],
      providerHosts: [new URL(rpcs[0].rpcEndpoint).hostname,
        new URL(rpcs[1].rpcEndpoint).hostname] as const,
      signedSha256: row.signed_sha256, rowDigest: awardRowDigest(row),
      floorSlot, floorHeight, floorHash: row.finalized_floor_hash!,
      terminalSlot: terminalBlock.slot, terminalHeight: terminalBlock.blockHeight,
      lastValidBlockHeight: lastValid };
    const proof = Object.freeze({ ...binding,
      providerHosts: Object.freeze(binding.providerHosts),
      blockDigest: proofDigest(binding, blocks),
      transcriptSha256: transcript.digest("hex") });
    return { proof, blocks };
  } catch (error) {
    if (error instanceof V4AwardAbsenceError) throw error;
    throw new V4AwardAbsenceError(
      "V4 award absence: archival RPC or proof unavailable");
  }
}

function storedBlock(encoded: string, slot: number,
  identity: V4AwardSenderIdentity, signature: string): CheckedBlock {
  const block = JSON.parse(encoded) as CheckedBlock;
  if (!block || block.slot !== slot || !safe(block.parentSlot) ||
      block.parentSlot >= slot || !safe(block.blockHeight) ||
      !key(block.blockhash) || !key(block.previousBlockhash) ||
      !Array.isArray(block.transactions) || block.transactions.length > 10_000) {
    fail("saved block header is corrupt");
  }
  for (const tx of block.transactions) {
    if (!tx || typeof tx.signedShape !== "string" ||
        sha(tx.signedShape) !== tx.shapeHash ||
        typeof tx.signature !== "string") {
      fail("saved transaction shape is corrupt");
    }
    const shape = JSON.parse(tx.signedShape) as {
      signatures?: string[];
      accountKeys?: Array<{ address: string }>;
      instructions?: Array<{ program: string }>;
    };
    if (!Array.isArray(shape.signatures) ||
        shape.signatures[0] !== tx.signature ||
        !Array.isArray(shape.accountKeys) || shape.accountKeys.length === 0 ||
        !Array.isArray(shape.instructions) ||
        shape.accountKeys.some((entry) => !key(entry.address)) ||
        shape.instructions.some((entry) => !key(entry.program)) ||
        tx.payer !== shape.accountKeys[0]!.address ||
        tx.sponsorInKeys !== shape.accountKeys.some((entry) =>
          entry.address === identity.payer) ||
        tx.programInKeys !== shape.accountKeys.some((entry) =>
          entry.address === identity.programId) ||
        tx.invokesProgram !== shape.instructions.some((entry) =>
          entry.program === identity.programId)) {
      fail("saved transaction classification is corrupt");
    }
  }
  const digest = sha(JSON.stringify({ slot: block.slot,
    parentSlot: block.parentSlot, blockhash: block.blockhash,
    previousBlockhash: block.previousBlockhash,
    blockHeight: block.blockHeight, transactions: block.transactions }));
  if (digest !== block.digest) fail("saved block digest differs");
  classify(block, signature);
  return block;
}

/** Replays all internal commitments before a prior absence can authorize a
 * fresh award signature. This does not replace independent archive retention. */
export function auditV4AwardAbsence(db: DatabaseSync, signature: string,
  identity: V4AwardSenderIdentity): V4AwardAbsenceProof {
  try {
    const row = db.prepare("SELECT * FROM award_attempts WHERE signature=?")
      .get(signature) as V4AwardAbsenceRow | undefined;
    const header = db.prepare(`SELECT proof_json,row_digest,transcript_sha256,
      block_count FROM award_absence_transcripts WHERE signature=?`)
      .get(signature) as { proof_json: string; row_digest: string;
        transcript_sha256: string; block_count: number } | undefined;
    if (!row || !header) throw new V4AwardAbsenceError(
      "V4 award absence: durable proof header is missing");
    if (row.status !== "proven_absent" ||
        !safe(header.block_count) || header.block_count < 2 ||
        header.block_count > MAX_FORWARD_SLOTS + 1) {
      fail("durable proof header is missing");
    }
    const proof = JSON.parse(header.proof_json) as V4AwardAbsenceProof;
    if (proof.signature !== signature ||
        proof.epochIndex !== row.epoch_index ||
        proof.actionKind !== row.action_kind ||
        proof.programId !== identity.programId ||
        proof.programDataSha256 !== identity.programDataSha256 ||
        proof.payer !== identity.payer ||
        proof.genesisHash !== identity.genesisHash ||
        !Array.isArray(proof.providerHosts) ||
        proof.providerHosts.length !== 2 ||
        proof.providerHosts.some((host) => typeof host !== "string" ||
          !host || host.includes(":") || host.includes("/") ||
          host.includes("?")) ||
        proof.signedSha256 !== row.signed_sha256 ||
        proof.floorSlot !== row.finalized_floor_slot ||
        proof.floorHeight !== row.finalized_floor_height ||
        proof.floorHash !== row.finalized_floor_hash ||
        proof.lastValidBlockHeight !== row.last_valid_block_height ||
        proof.blockDigest !== row.absence_digest ||
        proof.terminalSlot !== row.absence_terminal_slot ||
        proof.terminalHeight !== row.absence_terminal_height ||
        proof.transcriptSha256 !== header.transcript_sha256) {
      fail("durable proof differs from award journal");
    }
    const prior = { ...row, status: "pending", absence_digest: null,
      absence_terminal_slot: null, absence_terminal_height: null };
    checkedRow(prior, identity);
    if (awardRowDigest(prior) !== header.row_digest ||
        proof.rowDigest !== header.row_digest) {
      fail("durable prior-row commitment differs");
    }
    const entries = db.prepare(`SELECT sequence,slot,block_json,block_sha256
      FROM award_absence_blocks WHERE signature=? ORDER BY sequence`)
      .all(signature) as Array<{ sequence: number; slot: number;
        block_json: string; block_sha256: string }>;
    if (entries.length !== header.block_count) fail("durable block count differs");
    const transcript = createHash("sha256").update(TRANSCRIPT_PREFIX);
    const blocks: CheckedBlock[] = [];
    let bytes = 0;
    for (const [index, entry] of entries.entries()) {
      bytes += Buffer.byteLength(entry.block_json) + 1;
      if (bytes > MAX_TRANSCRIPT_BYTES || entry.sequence !== index ||
          sha(entry.block_json) !== entry.block_sha256) {
        fail("durable block bytes differ");
      }
      transcript.update(entry.block_json).update("\n");
      const block = storedBlock(entry.block_json, entry.slot,
        identity, signature);
      const previous = blocks.at(-1);
      if (previous && (block.parentSlot !== previous.slot ||
          block.previousBlockhash !== previous.blockhash ||
          block.blockHeight !== previous.blockHeight + 1 ||
          block.slot <= previous.slot ||
          previous.blockHeight > row.last_valid_block_height)) {
        fail("durable chain or expiry differs");
      }
      blocks.push(block);
    }
    const first = blocks[0]!, last = blocks.at(-1)!;
    if (first.slot !== proof.floorSlot ||
        first.blockHeight !== proof.floorHeight ||
        first.blockhash !== proof.floorHash ||
        last.slot !== proof.terminalSlot ||
        last.blockHeight !== proof.terminalHeight ||
        last.blockHeight <= row.last_valid_block_height ||
        transcript.digest("hex") !== header.transcript_sha256) {
      fail("durable floor, expiry, or transcript differs");
    }
    const { blockDigest: _digest, transcriptSha256: _transcript,
      ...binding } = proof;
    if (proofDigest(binding, blocks) !== proof.blockDigest) {
      fail("durable proof digest differs");
    }
    return proof;
  } catch (error) {
    if (error instanceof V4AwardAbsenceError) throw error;
    throw new V4AwardAbsenceError(
      "V4 award absence: durable transcript is unavailable or corrupt");
  }
}
