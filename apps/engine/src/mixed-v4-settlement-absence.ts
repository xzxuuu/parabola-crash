import { createHash } from "node:crypto";
import { ComputeBudgetProgram, PublicKey, Transaction } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "./cluster.ts";
import { assertIndependentReferralRpc } from "./referral-campaign-chain.ts";
import { MAX_FORWARD_SLOTS, MAX_TRANSCRIPT_BYTES,
  base58, pinnedProgramDataForIdentity, sameFinalizedBlock,
  type CheckedBlock, type V4SponsorAbsenceRpc }
  from "./referral-v4-sponsor-absence.ts";
import type { EngineStore } from "./store.ts";

/** A source-only, exact-signature absence scan for the operator settlement
 * sender. The pre-signing floor and original validity height are immutable. */
export type MixedV4SettlementAbsenceRpc = V4SponsorAbsenceRpc;
export type MixedV4SettlementAbsenceIdentity = Readonly<{
  network: "devnet" | "localnet"; programId: string;
  programDataSha256: string; operator: string;
}>;
export type MixedV4SettlementAbsenceProof = Readonly<{
  signature: string; roundId: string; action: "settle" | "refund";
  programId: string; programDataSha256: string; operator: string;
  genesisHash: string; providerHosts: readonly [string, string];
  signedSha256: string; rowDigest: string;
  floorSlot: number; floorHeight: number; floorHash: string;
  terminalSlot: number; terminalHeight: number; lastValidBlockHeight: number;
  blockDigest: string; transcriptSha256: string;
}>;
type Row = Record<string, unknown> & {
  signature: string; round_id: string; action: "settle" | "refund";
  status: string; signed_transaction: Uint8Array; signed_sha256: string;
  last_valid_block_height: number; observed_slot: number;
  finalized_floor_slot: number | null;
  finalized_floor_height: number | null;
  finalized_floor_hash: string | null;
  absence_digest: string | null; absence_terminal_slot: number | null;
  absence_terminal_height: number | null;
};
const PREFIX = "PARABOLA_MIXED_V4_SETTLEMENT_ABSENCE_V1\n";
const TRANSCRIPT_PREFIX = "PARABOLA_MIXED_V4_SETTLEMENT_ABSENCE_TRANSCRIPT_V1\n";
const hash = (value: Uint8Array | string) => createHash("sha256")
  .update(value).digest("hex");
const pubkey = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  try { return new PublicKey(value).toBase58() === value; }
  catch { return false; }
};
const safe = (value: unknown): value is number =>
  Number.isSafeInteger(value) && typeof value === "number" && value >= 0;
const slots = (value: unknown, from: number, end: number): value is number[] =>
  Array.isArray(value) && value.every((slot, index) =>
    safe(slot) && slot >= from && slot <= end &&
    (index === 0 || slot > value[index - 1]));
const rowDigest = (row: Row) => hash(JSON.stringify(Object.entries(row)
  .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  .map(([name, value]) => [name, value instanceof Uint8Array
    ? Buffer.from(value).toString("hex") : value])));
export class MixedV4SettlementAbsenceError extends Error {}
const fail = (reason: string): never => {
  throw new MixedV4SettlementAbsenceError(`mixed V4 absence: ${reason}`);
};
const pending = (store: EngineStore, signature: string,
  identity: MixedV4SettlementAbsenceIdentity): Row => {
  const row = store.db.prepare(`SELECT * FROM mixed_v4_settlement_attempts
    WHERE signature=?`).get(signature) as Row | undefined;
  if (!row || row.status !== "pending" || row.signature !== signature ||
      !safe(row.finalized_floor_slot) ||
      !safe(row.finalized_floor_height) ||
      !pubkey(row.finalized_floor_hash) ||
      !safe(row.last_valid_block_height) ||
      row.finalized_floor_height >= row.last_valid_block_height ||
      !/^[0-9a-f]{64}$/.test(row.signed_sha256) ||
      row.absence_digest !== null || row.absence_terminal_slot !== null ||
      row.absence_terminal_height !== null) {
    throw new MixedV4SettlementAbsenceError(
      "mixed V4 absence: pending attempt has no valid pre-signing floor");
  }
  let tx!: Transaction;
  try { tx = Transaction.from(Buffer.from(row.signed_transaction)); }
  catch { throw new MixedV4SettlementAbsenceError(
    "mixed V4 absence: saved signed settlement is malformed"); }
  if (!tx.serialize().equals(Buffer.from(row.signed_transaction)) ||
      !tx.verifySignatures() || tx.signatures.length !== 1 ||
      !tx.signature || base58(tx.signature) !== signature ||
      tx.feePayer?.toBase58() !== identity.operator ||
      tx.instructions.some((instruction) =>
        ![identity.programId, ComputeBudgetProgram.programId.toBase58()]
          .includes(instruction.programId.toBase58())) ||
      hash(row.signed_transaction) !== row.signed_sha256) {
    fail("saved settlement bytes differ from journal");
  }
  return row;
};
const classify = (block: CheckedBlock, signature: string): void => {
  if (block.transactions.some((tx) => tx.signature === signature)) {
    fail(`saved settlement was included at slot ${block.slot}`);
  }
};
const digestProof = (binding: Omit<MixedV4SettlementAbsenceProof,
  "blockDigest" | "transcriptSha256">, blocks: readonly CheckedBlock[]) =>
  hash(PREFIX + JSON.stringify({ ...binding,
    blocks: blocks.map((block) => block.digest) }));

function checkedStoredBlock(encoded: string, slot: number,
  identity: MixedV4SettlementAbsenceIdentity,
  signature: string): CheckedBlock {
  const block = JSON.parse(encoded) as CheckedBlock;
  if (!block || block.slot !== slot || !safe(block.parentSlot) ||
      block.parentSlot >= slot || !safe(block.blockHeight) ||
      !pubkey(block.blockhash) || !pubkey(block.previousBlockhash) ||
      !Array.isArray(block.transactions) || block.transactions.length > 10_000) {
    fail("durable block header is corrupt");
  }
  for (const tx of block.transactions) {
    if (!tx || typeof tx.signedShape !== "string" ||
        hash(tx.signedShape) !== tx.shapeHash ||
        typeof tx.signature !== "string") {
      fail("durable transaction shape is corrupt");
    }
    const shape = JSON.parse(tx.signedShape) as {
      signatures?: string[];
      accountKeys?: Array<{ address: string; signer: boolean }>;
      instructions?: Array<{ program: string }>;
    };
    if (!Array.isArray(shape.signatures) ||
        shape.signatures[0] !== tx.signature ||
        !Array.isArray(shape.accountKeys) || shape.accountKeys.length === 0 ||
        !Array.isArray(shape.instructions) ||
        shape.accountKeys.some((entry) => !pubkey(entry.address)) ||
        shape.instructions.some((entry) => !pubkey(entry.program)) ||
        tx.payer !== shape.accountKeys[0]!.address ||
        tx.sponsorInKeys !== shape.accountKeys.some((entry) =>
          entry.address === identity.operator) ||
        tx.programInKeys !== shape.accountKeys.some((entry) =>
          entry.address === identity.programId) ||
        tx.invokesProgram !== shape.instructions.some((entry) =>
          entry.program === identity.programId)) {
      fail("durable transaction classification is corrupt");
    }
  }
  const digest = hash(JSON.stringify({ slot: block.slot,
    parentSlot: block.parentSlot, blockhash: block.blockhash,
    previousBlockhash: block.previousBlockhash,
    blockHeight: block.blockHeight, transactions: block.transactions }));
  if (digest !== block.digest) fail("durable block digest differs");
  classify(block, signature);
  return block;
}

/** Replay the saved transcript's internal commitments on restart. Historical
 * truth still depends on the two archival providers and their retention. */
export function auditMixedV4SettlementAbsence(store: EngineStore,
  signature: string, identity: MixedV4SettlementAbsenceIdentity) {
  try {
    const row = store.db.prepare(`SELECT * FROM mixed_v4_settlement_attempts
      WHERE signature=?`).get(signature) as Row | undefined;
    const header = store.db.prepare(`SELECT proof_json,row_digest,block_count,
      transcript_sha256 FROM mixed_v4_settlement_absence_transcripts
      WHERE signature=?`).get(signature) as {
        proof_json: string; row_digest: string; block_count: number;
        transcript_sha256: string } | undefined;
    if (!row || row.status !== "proven_absent" || !header ||
        !safe(header.block_count) || header.block_count < 2 ||
        header.block_count > MAX_FORWARD_SLOTS + 1) {
      throw new MixedV4SettlementAbsenceError(
        "mixed V4 absence: durable proof header is missing");
    }
    const proof = JSON.parse(header.proof_json) as MixedV4SettlementAbsenceProof;
    if (proof.signature !== signature || proof.roundId !== row.round_id ||
        proof.action !== row.action || proof.programId !== identity.programId ||
        proof.programDataSha256 !== identity.programDataSha256 ||
        proof.operator !== identity.operator ||
        identity.network === "devnet" &&
          proof.genesisHash !== DEVNET_GENESIS_HASH ||
        !Array.isArray(proof.providerHosts) || proof.providerHosts.length !== 2 ||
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
      fail("durable proof differs from journal");
    }
    const prior = { ...row, status: "pending", absence_digest: null,
      absence_terminal_slot: null, absence_terminal_height: null } as Row;
    const tx = Transaction.from(Buffer.from(row.signed_transaction));
    if (!tx.serialize().equals(Buffer.from(row.signed_transaction)) ||
        !tx.verifySignatures() || tx.signatures.length !== 1 ||
        !tx.signature || base58(tx.signature) !== signature ||
        tx.feePayer?.toBase58() !== identity.operator ||
        hash(row.signed_transaction) !== row.signed_sha256) {
      fail("durable saved signature differs");
    }
    if (rowDigest(prior) !== header.row_digest ||
        proof.rowDigest !== header.row_digest) {
      fail("durable prior-row commitment differs");
    }
    const entries = store.db.prepare(`SELECT sequence,slot,block_json,block_sha256
      FROM mixed_v4_settlement_absence_blocks WHERE signature=?
      ORDER BY sequence`).all(signature) as Array<{
        sequence: number; slot: number; block_json: string;
        block_sha256: string }>;
    if (entries.length !== header.block_count) fail("durable block count differs");
    const transcript = createHash("sha256").update(TRANSCRIPT_PREFIX);
    const checked: CheckedBlock[] = [];
    let bytes = 0;
    for (const [index, entry] of entries.entries()) {
      bytes += Buffer.byteLength(entry.block_json) + 1;
      if (bytes > MAX_TRANSCRIPT_BYTES || entry.sequence !== index ||
          hash(entry.block_json) !== entry.block_sha256) {
        fail("durable block bytes differ");
      }
      transcript.update(entry.block_json).update("\n");
      const block = checkedStoredBlock(entry.block_json, entry.slot,
        identity, signature);
      const previous = checked.at(-1);
      if (previous && (block.parentSlot !== previous.slot ||
          block.previousBlockhash !== previous.blockhash ||
          block.blockHeight !== previous.blockHeight + 1 ||
          block.slot <= previous.slot ||
          previous.blockHeight > row.last_valid_block_height)) {
        fail("durable chain or expiry differs");
      }
      checked.push(block);
    }
    const first = checked[0]!, last = checked.at(-1)!;
    if (first.slot !== proof.floorSlot ||
        first.blockHeight !== proof.floorHeight ||
        first.blockhash !== proof.floorHash ||
        last.slot !== proof.terminalSlot ||
        last.blockHeight !== proof.terminalHeight ||
        last.blockHeight <= row.last_valid_block_height ||
        transcript.digest("hex") !== header.transcript_sha256) {
      fail("durable floor, terminal, or transcript differs");
    }
    const { blockDigest: _blockDigest, transcriptSha256: _transcriptSha256,
      ...binding } = proof;
    if (digestProof(binding, checked) !== proof.blockDigest) {
      fail("durable proof digest differs");
    }
    return Object.freeze({ blockDigest: proof.blockDigest,
      terminalSlot: proof.terminalSlot, blockCount: checked.length });
  } catch (error) {
    if (error instanceof MixedV4SettlementAbsenceError) throw error;
    throw new MixedV4SettlementAbsenceError(
      "mixed V4 absence: durable transcript is unavailable or corrupt");
  }
}

/** Only the running exclusive operator may scan and atomically resolve one
 * expired attempt. An absent status response alone never enters this path. */
export async function proveAndResolveMixedV4SettlementAbsence(
  store: EngineStore, signature: string,
  identity: MixedV4SettlementAbsenceIdentity,
  rpcs: readonly [MixedV4SettlementAbsenceRpc, MixedV4SettlementAbsenceRpc],
  assertLease: () => boolean): Promise<MixedV4SettlementAbsenceProof> {
  try {
    if (!assertLease() || !rpcs[0] || !rpcs[1] || rpcs[0] === rpcs[1]) {
      fail("exclusive operator and two archival providers are required");
    }
    if (identity.network === "devnet" &&
        (identity.programId !== DEVNET_PROGRAM_ID ||
         !/^[0-9a-f]{64}$/.test(identity.programDataSha256))) {
      fail("canonical Devnet V4 deployment pin is required");
    }
    assertIndependentReferralRpc(rpcs[0].rpcEndpoint, rpcs[1].rpcEndpoint,
      identity.network);
    if (identity.network === "devnet" && rpcs.some((rpc) =>
      new URL(rpc.rpcEndpoint).protocol !== "https:")) {
      fail("Devnet archival providers require HTTPS");
    }
    const halt = store.db.prepare(`SELECT halt_reason FROM mixed_v4_settlement_meta
      WHERE id=1`).get() as { halt_reason: string | null } | undefined;
    if (halt?.halt_reason !== "mixed V4 archival absence scan in progress") {
      fail("journal is not halted for this archival scan");
    }
    const row = pending(store, signature, identity);
    const originalDigest = rowDigest(row);
    const floorSlot = row.finalized_floor_slot!;
    const floorHeight = row.finalized_floor_height!;
    const lastValid = row.last_valid_block_height;
    const genesis = await Promise.all(rpcs.map((rpc) => rpc.getGenesisHash()));
    if (!genesis[0] || genesis[0] !== genesis[1] ||
        identity.network === "devnet" && genesis[0] !== DEVNET_GENESIS_HASH) {
      fail("archival provider genesis differs");
    }
    if (identity.network === "devnet") {
      const deployment = await pinnedProgramDataForIdentity(rpcs[0], rpcs[1],
        identity, floorSlot);
      if (floorSlot <= deployment) fail("saved floor precedes deployment");
    }
    const [heads, firstAvailable] = await Promise.all([
      Promise.all(rpcs.map((rpc) => rpc.getSlot("finalized"))),
      Promise.all(rpcs.map((rpc) => rpc.getFirstAvailableBlock())),
    ]);
    if ([...heads, ...firstAvailable].some((value) => !safe(value)) ||
        firstAvailable.some((value) => value > floorSlot)) {
      fail("finalized floor is unavailable or pruned");
    }
    const from = floorSlot + 1;
    const end = Math.min(...heads, floorSlot + MAX_FORWARD_SLOTS);
    if (end < from) fail("archive has not advanced past floor");
    const [anchorA, anchorB, producedA, producedB] = await Promise.all([
      rpcs[0].getBlocks(floorSlot, floorSlot, "finalized"),
      rpcs[1].getBlocks(floorSlot, floorSlot, "finalized"),
      rpcs[0].getBlocks(from, end, "finalized"),
      rpcs[1].getBlocks(from, end, "finalized"),
    ]);
    if (!slots(anchorA, floorSlot, floorSlot) || anchorA.length !== 1 ||
        !slots(anchorB, floorSlot, floorSlot) ||
        JSON.stringify(anchorA) !== JSON.stringify(anchorB) ||
        !slots(producedA, from, end) || !slots(producedB, from, end) ||
        JSON.stringify(producedA) !== JSON.stringify(producedB)) {
      fail("dual produced-slot coverage differs");
    }
    const blocks: CheckedBlock[] = [];
    const transcript = createHash("sha256").update(TRANSCRIPT_PREFIX);
    let bytes = 0;
    const append = (block: CheckedBlock) => {
      const encoded = JSON.stringify(block);
      bytes += Buffer.byteLength(encoded) + 1;
      if (bytes > MAX_TRANSCRIPT_BYTES) fail("transcript exceeds durable bound");
      blocks.push(block); transcript.update(encoded).update("\n");
    };
    const anchor = await sameFinalizedBlock(floorSlot, rpcs[0], rpcs[1],
      identity.programId, identity.operator);
    if (anchor.blockhash !== row.finalized_floor_hash ||
        anchor.blockHeight !== floorHeight) {
      fail("saved floor differs from finalized anchor");
    }
    classify(anchor, signature);
    append(anchor);
    let previous = anchor;
    let terminal: CheckedBlock | null = null;
    for (const slot of producedA) {
      const block = await sameFinalizedBlock(slot, rpcs[0], rpcs[1],
        identity.programId, identity.operator);
      if (block.parentSlot !== previous.slot ||
          block.previousBlockhash !== previous.blockhash ||
          block.blockHeight !== previous.blockHeight + 1) {
        fail(`finalized chain has a gap before slot ${slot}`);
      }
      classify(block, signature);
      append(block);
      previous = block;
      if (block.blockHeight > lastValid) { terminal = block; break; }
    }
    if (!terminal) throw new MixedV4SettlementAbsenceError(
      "mixed V4 absence: bounded archive did not reach blockhash expiry");
    if (identity.network === "devnet") {
      await pinnedProgramDataForIdentity(rpcs[0], rpcs[1], identity, floorSlot);
    }
    const finalGenesis = await Promise.all(rpcs.map((rpc) => rpc.getGenesisHash()));
    if (finalGenesis[0] !== genesis[0] || finalGenesis[1] !== genesis[1] ||
        !assertLease() || rowDigest(pending(store, signature, identity)) !== originalDigest) {
      fail("archive or journal changed during absence scan");
    }
    const binding = { signature, roundId: row.round_id, action: row.action,
      programId: identity.programId, programDataSha256: identity.programDataSha256,
      operator: identity.operator, genesisHash: genesis[0],
      providerHosts: [new URL(rpcs[0].rpcEndpoint).hostname,
        new URL(rpcs[1].rpcEndpoint).hostname] as const,
      signedSha256: row.signed_sha256, rowDigest: originalDigest,
      floorSlot, floorHeight, floorHash: row.finalized_floor_hash!,
      terminalSlot: terminal.slot, terminalHeight: terminal.blockHeight,
      lastValidBlockHeight: lastValid };
    const proof = Object.freeze({ ...binding,
      providerHosts: Object.freeze(binding.providerHosts),
      blockDigest: digestProof(binding, blocks),
      transcriptSha256: transcript.digest("hex") });
    store.db.exec("BEGIN IMMEDIATE");
    try {
      if (!assertLease() || rowDigest(pending(store, signature, identity)) !== originalDigest) {
        fail("operator lease or pending attempt changed before transition");
      }
      store.db.prepare(`INSERT INTO mixed_v4_settlement_absence_transcripts
        (signature,proof_json,row_digest,transcript_sha256,block_count)
        VALUES (?,?,?,?,?)`).run(signature, JSON.stringify(proof),
        originalDigest, proof.transcriptSha256, blocks.length);
      const insert = store.db.prepare(`INSERT INTO mixed_v4_settlement_absence_blocks
        (signature,sequence,slot,block_json,block_sha256)
        VALUES (?,?,?,?,?)`);
      blocks.forEach((block, index) => {
        const encoded = JSON.stringify(block);
        insert.run(signature, index, block.slot, encoded, hash(encoded));
      });
      const changed = store.db.prepare(`UPDATE mixed_v4_settlement_attempts SET
        status='proven_absent',absence_digest=?,absence_terminal_slot=?,
        absence_terminal_height=? WHERE signature=? AND status='pending'`).run(
        proof.blockDigest, terminal.slot, terminal.blockHeight, signature).changes;
      if (changed !== 1) fail("absence transition raced");
      auditMixedV4SettlementAbsence(store, signature, identity);
      store.db.prepare(`UPDATE mixed_v4_settlement_meta SET halt_reason=NULL
        WHERE id=1`).run();
      store.db.exec("COMMIT");
    } catch (error) {
      store.db.exec("ROLLBACK");
      throw error;
    }
    return proof;
  } catch (error) {
    if (error instanceof MixedV4SettlementAbsenceError) throw error;
    throw new MixedV4SettlementAbsenceError(
      "mixed V4 absence: archival RPC or journal proof unavailable");
  }
}
