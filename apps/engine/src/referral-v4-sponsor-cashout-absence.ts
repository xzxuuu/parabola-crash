import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "./cluster.ts";
import { assertIndependentReferralRpc } from "./referral-campaign-chain.ts";
import { MAX_FORWARD_SLOTS, MAX_TRANSCRIPT_BYTES, base58,
  sameFinalizedBlock, pinnedProgramData,
  type CheckedBlock, type V4SponsorAbsenceRpc }
  from "./referral-v4-sponsor-absence.ts";
import type { V4SponsorLedger } from "./referral-v4-sponsor-ledger.ts";
import { requireV4SponsorExclusive, type V4SponsorWorkerLock }
  from "./referral-v4-sponsor-worker-lock.ts";

/** Source-only, conservative cashout absence. No signer, sender, or live route. */
export type VerifiedV4SponsorCashoutAbsence = Readonly<{
  cashoutKey: string; placementKey: string; playBetAddress: string;
  statusAtProof: "signed" | "reserved_unsigned";
  messageSha256: string; signedSignature: string | null;
  genesisHash: string; programId: string; programDataSha256: string;
  sponsor: string; providerHosts: readonly [string, string];
  floorSlot: number; floorBlockHeight: number; floorBlockhash: string;
  throughSlot: number; terminalBlockHeight: number; lastValidBlockHeight: string;
  rowDigest: string; blockDigest: string; transcriptSha256: string;
}>;
type CashoutRow = Record<string, unknown> & {
  cashout_key: string; placement_key: string; status: string;
  message_sha256: string; signature_hex: string | null;
  last_valid_block_height: string; finalized_floor_slot: string | null;
  finalized_floor_block_height: string | null;
  finalized_floor_blockhash: string | null;
  actual_fee: string | null; finalized_slot: string | null;
  recorded_at: number | null;
  absence_digest: string | null; absence_terminal_slot: string | null;
  absence_terminal_block_height: string | null;
};
type Certification = { ledger: V4SponsorLedger; rowDigest: string;
  proofJson: string; blocks: readonly string[]; used: boolean;
  operation: object | null };
const certified = new WeakMap<VerifiedV4SponsorCashoutAbsence, Certification>();
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const proofJson = (proof: VerifiedV4SponsorCashoutAbsence) => JSON.stringify(proof);
const safe = (value: number, label: string) => {
  if (!Number.isSafeInteger(value) || value < 0) fail(`${label} is invalid`);
  return value;
};
const decimal = (value: string | null, label: string) => {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) {
    fail(`${label} is corrupt`);
  }
  const number = Number(value);
  return safe(number, label);
};
const publicKey = (value: string | null) => {
  if (typeof value !== "string") return false;
  try { return new PublicKey(value).toBase58() === value; }
  catch { return false; }
};
const rowDigest = (row: CashoutRow) => hash(JSON.stringify(Object.entries(row)
  .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([name, value]) =>
    [name, value instanceof Uint8Array ? Buffer.from(value).toString("hex") : value])));
const exactStatus = (row: CashoutRow) => row.status === "signed" || row.status === "reserved_unsigned";
export class V4SponsorCashoutAbsenceError extends Error {}
function fail(reason: string): never {
  throw new V4SponsorCashoutAbsenceError(`V4 sponsor cashout absence: ${reason}`);
}
function pendingRow(ledger: V4SponsorLedger, cashoutKey: string): CashoutRow {
  ledger.snapshot(); // validate all journal rows, not only the narrowed query
  const row = ledger.db.prepare("SELECT * FROM v4_sponsor_cashout_intents WHERE cashout_key=?")
    .get(cashoutKey) as CashoutRow | undefined;
  if (!row || row.cashout_key !== cashoutKey || !exactStatus(row) ||
      !/^[0-9a-f]{64}$/.test(row.message_sha256) ||
      row.finalized_floor_slot === null ||
      row.finalized_floor_block_height === null ||
      !publicKey(row.finalized_floor_blockhash) ||
      (row.status === "signed" && !/^[0-9a-f]{128}$/.test(row.signature_hex ?? ""))) {
    fail("pending cashout journal row or pre-signing floor is missing");
  }
  return row;
}
function countSlots(value: unknown, start: number, end: number): value is number[] {
  return Array.isArray(value) && value.every((slot, index) =>
    Number.isSafeInteger(slot) && slot >= start && slot <= end &&
    (index === 0 || slot > value[index - 1]));
}
function classify(block: CheckedBlock, signature: string | null,
  playBetAddress: string): void {
  for (const tx of block.transactions) {
    const shape = JSON.parse(tx.signedShape) as {
      accountKeys?: Array<{ address: string }> };
    if (tx.signature === signature ||
        tx.sponsorInKeys && (tx.programInKeys || tx.invokesProgram) &&
        shape.accountKeys?.some((entry) => entry.address === playBetAddress)) {
      fail(`possible sponsored cashout transaction at slot ${block.slot}`);
    }
  }
}
function checkedStoredBlock(encoded: string, slot: number,
  ledger: V4SponsorLedger, signature: string | null,
  playBetAddress: string): CheckedBlock {
  const block = JSON.parse(encoded) as CheckedBlock;
  if (!block || block.slot !== slot || !Number.isSafeInteger(block.parentSlot) ||
      block.parentSlot >= slot || !Number.isSafeInteger(block.blockHeight) ||
      block.blockHeight < 0 || !publicKey(block.blockhash) ||
      !publicKey(block.previousBlockhash) || !Array.isArray(block.transactions) ||
      block.transactions.length > 10_000) fail("stored block header is corrupt");
  for (const tx of block.transactions) {
    if (!tx || typeof tx.signedShape !== "string" ||
        hash(tx.signedShape) !== tx.shapeHash ||
        typeof tx.signature !== "string") fail("stored transaction shape is corrupt");
    const shape = JSON.parse(tx.signedShape) as { signatures?: string[];
      accountKeys?: Array<{ address: string; signer: boolean }>;
      instructions?: Array<{ program: string }> };
    if (!Array.isArray(shape.signatures) || shape.signatures[0] !== tx.signature ||
        !Array.isArray(shape.accountKeys) || shape.accountKeys.length === 0 ||
        !Array.isArray(shape.instructions) ||
        shape.accountKeys.some((entry) => !publicKey(entry.address)) ||
        shape.instructions.some((entry) => !publicKey(entry.program)) ||
        tx.payer !== shape.accountKeys[0]!.address ||
        tx.sponsorInKeys !== shape.accountKeys.some((entry) =>
          entry.address === ledger.identity.sponsor) ||
        tx.programInKeys !== shape.accountKeys.some((entry) =>
          entry.address === ledger.identity.programId) ||
        tx.invokesProgram !== shape.instructions.some((entry) =>
          entry.program === ledger.identity.programId)) {
      fail("stored transaction classification is corrupt");
    }
  }
  const digest = hash(JSON.stringify({ slot: block.slot, parentSlot: block.parentSlot,
    blockhash: block.blockhash, previousBlockhash: block.previousBlockhash,
    blockHeight: block.blockHeight, transactions: block.transactions }));
  if (digest !== block.digest) fail("stored block digest differs");
  classify(block, signature, playBetAddress);
  return block;
}

/** A missing transaction-status response is never enough: scan the whole
 * bounded finalized interval, including failed transactions, on both RPCs. */
export async function proveV4SponsorCashoutAbsent(ledger: V4SponsorLedger,
  cashoutKey: string, primary: V4SponsorAbsenceRpc,
  audit: V4SponsorAbsenceRpc,
  worker?: V4SponsorWorkerLock): Promise<VerifiedV4SponsorCashoutAbsence> {
  const operation = requireV4SponsorExclusive(ledger, worker);
  ledger.halt("V4 sponsor cashout absence proof in progress; pending cashout held");
  try {
    if (ledger.identity.genesisHash !== DEVNET_GENESIS_HASH ||
        ledger.identity.programId !== DEVNET_PROGRAM_ID ||
        !/^[0-9a-f]{64}$/.test(ledger.identity.programDataSha256) ||
        primary === audit) fail("canonical Devnet journal and two providers are required");
    assertIndependentReferralRpc(primary.rpcEndpoint, audit.rpcEndpoint, "devnet");
    if ([primary, audit].some((rpc) => new URL(rpc.rpcEndpoint).protocol !== "https:")) {
      fail("both archival providers require HTTPS");
    }
    const original = pendingRow(ledger, cashoutKey);
    const placement = ledger.db.prepare(`SELECT play_bet_address FROM v4_sponsor_intents
      WHERE intent_key=? AND status IN ('finalized_success','rent_recovered')`).get(original.placement_key) as
        { play_bet_address: string } | undefined;
    if (!placement || !publicKey(placement.play_bet_address)) {
      fail("outstanding placement identity is unavailable");
    }
    const playBetAddress = placement.play_bet_address;
    const originalDigest = rowDigest(original);
    const floorSlot = decimal(original.finalized_floor_slot, "floor slot");
    const floorHeight = decimal(original.finalized_floor_block_height, "floor height");
    const lastValid = decimal(original.last_valid_block_height, "expiry height");
    if (floorHeight >= lastValid) fail("saved floor is not before cashout expiry");
    const signature = original.signature_hex === null ? null :
      base58(Buffer.from(original.signature_hex, "hex"));
    const rpcs = [primary, audit] as const;
    const genesis = await Promise.all(rpcs.map((rpc) => rpc.getGenesisHash()));
    if (genesis.some((value) => value !== DEVNET_GENESIS_HASH)) fail("provider genesis differs");
    const deployment = await pinnedProgramData(primary, audit, ledger, floorSlot);
    if (floorSlot <= deployment) fail("saved floor does not follow deployment");
    const [heads, firstAvailable] = await Promise.all([
      Promise.all(rpcs.map((rpc) => rpc.getSlot("finalized"))),
      Promise.all(rpcs.map((rpc) => rpc.getFirstAvailableBlock())),
    ]);
    if ([...heads, ...firstAvailable].some((value) => !Number.isSafeInteger(value) || value < 0) ||
        firstAvailable.some((value) => value > floorSlot)) {
      fail("finalized archive or floor anchor is unavailable");
    }
    const from = floorSlot + 1;
    const end = Math.min(...heads, floorSlot + MAX_FORWARD_SLOTS);
    if (end < from) fail("finalized archive has not advanced past the floor");
    const [anchorA, anchorB, producedA, producedB] = await Promise.all([
      primary.getBlocks(floorSlot, floorSlot, "finalized"),
      audit.getBlocks(floorSlot, floorSlot, "finalized"),
      primary.getBlocks(from, end, "finalized"),
      audit.getBlocks(from, end, "finalized"),
    ]);
    if (!countSlots(anchorA, floorSlot, floorSlot) || anchorA.length !== 1 ||
        !countSlots(anchorB, floorSlot, floorSlot) ||
        JSON.stringify(anchorA) !== JSON.stringify(anchorB) ||
        !countSlots(producedA, from, end) ||
        !countSlots(producedB, from, end) ||
        JSON.stringify(producedA) !== JSON.stringify(producedB)) {
      fail("produced slot coverage or floor anchor differs");
    }
    const anchor = await sameFinalizedBlock(floorSlot, primary, audit,
      ledger.identity.programId, ledger.identity.sponsor);
    if (anchor.blockHeight !== floorHeight ||
        anchor.blockhash !== original.finalized_floor_blockhash) {
      fail("saved floor differs from finalized anchor");
    }
    classify(anchor, signature, playBetAddress);
    const blocks: string[] = [];
    const transcriptHash = createHash("sha256")
      .update("PARABOLA_V4_SPONSOR_CASHOUT_ABSENCE_TRANSCRIPT_V1\n");
    let bytes = 0;
    const append = (block: CheckedBlock) => {
      const encoded = JSON.stringify(block);
      bytes += Buffer.byteLength(encoded) + 1;
      if (bytes > MAX_TRANSCRIPT_BYTES) fail("transcript exceeds durable bound");
      blocks.push(encoded); transcriptHash.update(encoded).update("\n");
    };
    append(anchor);
    let previous = anchor;
    let terminal: CheckedBlock | null = null;
    for (const slot of producedA) {
      const block = await sameFinalizedBlock(slot, primary, audit,
        ledger.identity.programId, ledger.identity.sponsor);
      if (block.parentSlot !== previous.slot ||
          block.previousBlockhash !== previous.blockhash ||
          block.blockHeight !== previous.blockHeight + 1) {
        fail(`finalized chain has a gap before slot ${slot}`);
      }
      classify(block, signature, playBetAddress);
      append(block);
      previous = block;
      if (block.blockHeight > lastValid) { terminal = block; break; }
    }
    if (!terminal) fail("bounded blocks do not reach cashout expiry");
    if (await pinnedProgramData(primary, audit, ledger, floorSlot) !== deployment ||
        (await Promise.all(rpcs.map((rpc) => rpc.getGenesisHash())))
          .some((value) => value !== DEVNET_GENESIS_HASH)) {
      fail("provider genesis or ProgramData changed during scan");
    }
    if (rowDigest(pendingRow(ledger, cashoutKey)) !== originalDigest) {
      fail("cashout journal changed during archive scan");
    }
    const binding = { cashoutKey, placementKey: original.placement_key,
      playBetAddress,
      statusAtProof: original.status as "signed" | "reserved_unsigned",
      messageSha256: original.message_sha256, signedSignature: signature,
      genesisHash: ledger.identity.genesisHash, programId: ledger.identity.programId,
      programDataSha256: ledger.identity.programDataSha256,
      sponsor: ledger.identity.sponsor,
      providerHosts: [new URL(primary.rpcEndpoint).hostname,
        new URL(audit.rpcEndpoint).hostname] as const,
      floorSlot, floorBlockHeight: floorHeight,
      floorBlockhash: anchor.blockhash, throughSlot: terminal.slot,
      terminalBlockHeight: terminal.blockHeight,
      lastValidBlockHeight: original.last_valid_block_height,
      rowDigest: originalDigest };
    const blockDigest = hash("PARABOLA_V4_SPONSOR_CASHOUT_ABSENCE_V1\n" +
      JSON.stringify({ ...binding, blocks: blocks.map((encoded) =>
        (JSON.parse(encoded) as CheckedBlock).digest) }));
    const proof = Object.freeze({ ...binding, providerHosts: Object.freeze(binding.providerHosts),
      blockDigest, transcriptSha256: transcriptHash.digest("hex") });
    certified.set(proof, { ledger, rowDigest: originalDigest,
      proofJson: proofJson(proof), blocks: Object.freeze(blocks), used: false,
      operation });
    return proof;
  } catch (error) {
    if (error instanceof V4SponsorCashoutAbsenceError) throw error;
    throw new V4SponsorCashoutAbsenceError(
      "V4 sponsor cashout absence: archival RPC or journal proof unavailable");
  }
}

export function resolveProvenAbsentV4SponsorCashout(ledger: V4SponsorLedger,
  proof: VerifiedV4SponsorCashoutAbsence, nowMs = Date.now(),
  worker?: V4SponsorWorkerLock): void {
  const operation = requireV4SponsorExclusive(ledger, worker);
  const state = certified.get(proof);
  if (!state || state.ledger !== ledger || state.used ||
      state.operation !== operation ||
      state.proofJson !== proofJson(proof) || ledger.haltReason() === null ||
      rowDigest(pendingRow(ledger, proof.cashoutKey)) !== state.rowDigest ||
      !Number.isSafeInteger(nowMs) || nowMs < 0) {
    fail("cashout absence proof is not certified for this halted journal");
  }
  ledger.db.exec("BEGIN IMMEDIATE");
  try {
    const row = ledger.db.prepare("SELECT * FROM v4_sponsor_cashout_intents WHERE cashout_key=?")
      .get(proof.cashoutKey) as CashoutRow | undefined;
    if (!row || rowDigest(row) !== state.rowDigest ||
        row.status !== proof.statusAtProof ||
        nowMs < Number(row.created_at) || state.blocks.length < 2 ||
        state.blocks.length > MAX_FORWARD_SLOTS + 1) {
      fail("cashout journal changed before atomic absence transition");
    }
    ledger.db.exec(`CREATE TABLE IF NOT EXISTS v4_sponsor_cashout_absence_transcripts (
      cashout_key TEXT PRIMARY KEY REFERENCES v4_sponsor_cashout_intents(cashout_key),
      proof_json TEXT NOT NULL, row_digest TEXT NOT NULL,
      transcript_sha256 TEXT NOT NULL, block_count INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS v4_sponsor_cashout_absence_blocks (
      cashout_key TEXT NOT NULL REFERENCES v4_sponsor_cashout_absence_transcripts(cashout_key),
      sequence INTEGER NOT NULL, slot INTEGER NOT NULL,
      block_json TEXT NOT NULL, block_sha256 TEXT NOT NULL,
      PRIMARY KEY(cashout_key, sequence), UNIQUE(cashout_key, slot)
    );`);
    ledger.db.prepare(`INSERT INTO v4_sponsor_cashout_absence_transcripts
      (cashout_key,proof_json,row_digest,transcript_sha256,block_count)
      VALUES (?,?,?,?,?)`).run(proof.cashoutKey, state.proofJson,
      state.rowDigest, proof.transcriptSha256, state.blocks.length);
    const insert = ledger.db.prepare(`INSERT INTO v4_sponsor_cashout_absence_blocks
      (cashout_key,sequence,slot,block_json,block_sha256) VALUES (?,?,?,?,?)`);
    state.blocks.forEach((encoded, index) => {
      insert.run(proof.cashoutKey, index, (JSON.parse(encoded) as CheckedBlock).slot,
        encoded, hash(encoded));
    });
    const changed = ledger.db.prepare(`UPDATE v4_sponsor_cashout_intents SET
      status='proven_absent', actual_fee='0', recorded_at=?,
      absence_digest=?, absence_terminal_slot=?, absence_terminal_block_height=?
      WHERE cashout_key=? AND status=? AND message_sha256=?`).run(
      nowMs, proof.blockDigest, proof.throughSlot.toString(),
      proof.terminalBlockHeight.toString(), proof.cashoutKey,
      proof.statusAtProof, proof.messageSha256).changes;
    if (changed !== 1) fail("cashout absence transition raced");
    auditDurableV4SponsorCashoutAbsenceTranscript(ledger, proof.cashoutKey);
    ledger.snapshot();
    ledger.db.exec("COMMIT");
    state.used = true;
  } catch (error) {
    ledger.db.exec("ROLLBACK");
    if (error instanceof V4SponsorCashoutAbsenceError) throw error;
    throw new V4SponsorCashoutAbsenceError(
      "V4 sponsor cashout absence: atomic journal transition unavailable");
  }
}

/** Replay internal commitments before backup or halt clear. This cannot
 * establish historical truth after both providers have pruned their blocks. */
export function auditDurableV4SponsorCashoutAbsenceTranscript(ledger: V4SponsorLedger,
  cashoutKey: string): Readonly<{ blockDigest: string; transcriptSha256: string;
    blockCount: number; terminalSlot: number }> {
  try {
    ledger.snapshot();
    const row = ledger.db.prepare("SELECT * FROM v4_sponsor_cashout_intents WHERE cashout_key=?")
      .get(cashoutKey) as CashoutRow | undefined;
    const header = ledger.db.prepare(`SELECT proof_json,row_digest,transcript_sha256,block_count
      FROM v4_sponsor_cashout_absence_transcripts WHERE cashout_key=?`).get(cashoutKey) as {
        proof_json: string; row_digest: string; transcript_sha256: string;
        block_count: number } | undefined;
    if (!row || row.status !== "proven_absent" || !header ||
        !/^[0-9a-f]{64}$/.test(header.row_digest) ||
        !/^[0-9a-f]{64}$/.test(header.transcript_sha256) ||
        !Number.isSafeInteger(header.block_count) || header.block_count < 2 ||
        header.block_count > MAX_FORWARD_SLOTS + 1) {
      fail("durable cashout absence header is missing or corrupt");
    }
    const proof = JSON.parse(header.proof_json) as VerifiedV4SponsorCashoutAbsence;
    const placement = ledger.db.prepare(`SELECT play_bet_address FROM v4_sponsor_intents
      WHERE intent_key=? AND status IN ('finalized_success','rent_recovered')`).get(row.placement_key) as
        { play_bet_address: string } | undefined;
    if (proof.cashoutKey !== cashoutKey || proof.placementKey !== row.placement_key ||
        !placement || proof.playBetAddress !== placement.play_bet_address ||
        proof.genesisHash !== ledger.identity.genesisHash ||
        proof.programId !== ledger.identity.programId ||
        proof.programDataSha256 !== ledger.identity.programDataSha256 ||
        proof.sponsor !== ledger.identity.sponsor ||
        !Array.isArray(proof.providerHosts) || proof.providerHosts.length !== 2 ||
        proof.providerHosts.some((host) => typeof host !== "string" || !host ||
          host.includes(":") || host.includes("/") || host.includes("?")) ||
        proof.statusAtProof !== "signed" && proof.statusAtProof !== "reserved_unsigned" ||
        proof.messageSha256 !== row.message_sha256 ||
        proof.signedSignature !== (row.signature_hex === null ? null :
          base58(Buffer.from(row.signature_hex, "hex"))) ||
        proof.floorSlot !== decimal(row.finalized_floor_slot, "floor slot") ||
        proof.floorBlockHeight !== decimal(row.finalized_floor_block_height, "floor height") ||
        proof.floorBlockhash !== row.finalized_floor_blockhash ||
        proof.lastValidBlockHeight !== row.last_valid_block_height ||
        proof.blockDigest !== row.absence_digest ||
        proof.transcriptSha256 !== header.transcript_sha256) {
      fail("durable cashout absence proof differs from journal");
    }
    const prior = { ...row, status: proof.statusAtProof, actual_fee: null,
      finalized_slot: null, recorded_at: null,
      absence_digest: null, absence_terminal_slot: null,
      absence_terminal_block_height: null } as CashoutRow;
    if (rowDigest(prior) !== header.row_digest || proof.rowDigest !== header.row_digest) {
      fail("durable cashout absence prior-row commitment differs");
    }
    const entries = ledger.db.prepare(`SELECT sequence,slot,block_json,block_sha256
      FROM v4_sponsor_cashout_absence_blocks WHERE cashout_key=? ORDER BY sequence`)
      .all(cashoutKey) as Array<{ sequence: number; slot: number;
        block_json: string; block_sha256: string }>;
    if (entries.length !== header.block_count) fail("durable cashout absence block count differs");
    const transcript = createHash("sha256")
      .update("PARABOLA_V4_SPONSOR_CASHOUT_ABSENCE_TRANSCRIPT_V1\n");
    let totalBytes = 0;
    const checked: CheckedBlock[] = [];
    for (const [index, entry] of entries.entries()) {
      totalBytes += Buffer.byteLength(entry.block_json) + 1;
      if (totalBytes > MAX_TRANSCRIPT_BYTES || entry.sequence !== index ||
          hash(entry.block_json) !== entry.block_sha256) {
        fail("durable cashout absence block bytes differ");
      }
      transcript.update(entry.block_json).update("\n");
      const block = checkedStoredBlock(entry.block_json, entry.slot, ledger,
        proof.signedSignature, proof.playBetAddress);
      const previous = checked.at(-1);
      if (previous && (block.parentSlot !== previous.slot ||
          block.previousBlockhash !== previous.blockhash ||
          block.blockHeight !== previous.blockHeight + 1 ||
          block.slot <= previous.slot || previous.blockHeight >
            decimal(row.last_valid_block_height, "expiry height"))) {
        fail("durable cashout absence chain or expiry differs");
      }
      checked.push(block);
    }
    const first = checked[0]!, last = checked.at(-1)!;
    if (transcript.digest("hex") !== header.transcript_sha256 ||
        first.slot !== proof.floorSlot ||
        first.blockHeight !== proof.floorBlockHeight ||
        first.blockhash !== proof.floorBlockhash ||
        last.slot !== proof.throughSlot ||
        last.blockHeight !== proof.terminalBlockHeight ||
        last.slot.toString() !== row.absence_terminal_slot ||
        last.blockHeight.toString() !== row.absence_terminal_block_height ||
        last.blockHeight <= decimal(row.last_valid_block_height, "expiry height")) {
      fail("durable cashout absence terminal or transcript differs");
    }
    const binding = { cashoutKey, placementKey: proof.placementKey,
      playBetAddress: proof.playBetAddress,
      statusAtProof: proof.statusAtProof, messageSha256: proof.messageSha256,
      signedSignature: proof.signedSignature, genesisHash: proof.genesisHash,
      programId: proof.programId, programDataSha256: proof.programDataSha256,
      sponsor: proof.sponsor, providerHosts: proof.providerHosts,
      floorSlot: proof.floorSlot, floorBlockHeight: proof.floorBlockHeight,
      floorBlockhash: proof.floorBlockhash, throughSlot: proof.throughSlot,
      terminalBlockHeight: proof.terminalBlockHeight,
      lastValidBlockHeight: proof.lastValidBlockHeight, rowDigest: proof.rowDigest };
    const digest = hash("PARABOLA_V4_SPONSOR_CASHOUT_ABSENCE_V1\n" +
      JSON.stringify({ ...binding, blocks: checked.map((block) => block.digest) }));
    if (digest !== proof.blockDigest) fail("durable cashout absence digest differs");
    return Object.freeze({ blockDigest: digest,
      transcriptSha256: header.transcript_sha256,
      blockCount: checked.length, terminalSlot: last.slot });
  } catch (error) {
    if (error instanceof V4SponsorCashoutAbsenceError) throw error;
    throw new V4SponsorCashoutAbsenceError(
      "V4 sponsor cashout absence: durable transcript unavailable or corrupt");
  }
}
