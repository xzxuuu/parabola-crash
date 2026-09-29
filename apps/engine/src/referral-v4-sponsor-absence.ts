import { createHash } from "node:crypto";
import { PublicKey, type Connection, type ParsedBlockResponse } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "./cluster.ts";
import { assertIndependentReferralRpc } from "./referral-campaign-chain.ts";
import type { V4SponsorLedger } from "./referral-v4-sponsor-ledger.ts";
import { requireV4SponsorExclusive, type V4SponsorWorkerLock }
  from "./referral-v4-sponsor-worker-lock.ts";

/** Source-only absence proof for a pending V4 sponsor placement. The bounded
 * scan can begin at a durable finalized pre-signing checkpoint. No signer,
 * send operation, or live V2 route imports this module. */
export type V4SponsorAbsenceRpc = Pick<Connection,
  "rpcEndpoint" | "getGenesisHash" | "getSlot" | "getFirstAvailableBlock" |
  "getBlocks" | "getParsedBlock" | "getAccountInfoAndContext">;

export type VerifiedV4SponsorAbsence = Readonly<{
  key: string;
  /** Omitted for existing referral proofs and transcripts. */
  routeKind?: "unbound";
  messageSha256: string;
  sponsor: string;
  programId: string;
  programDataSha256: string;
  genesisHash: string;
  providerHosts: readonly [string, string];
  statusAtProof: "reserved_unsigned" | "signed";
  signedSignature: string | null;
  observedSlot: number;
  observedBlockHeight: bigint;
  floorSource: "journal_finalized" | "deployment";
  fromSlot: number;
  fromBlockHeight: number;
  fromBlockhash: string;
  throughSlot: number;
  terminalBlockHeight: number;
  lastValidBlockHeight: bigint;
  blockDigest: string;
  transcriptSha256: string;
}>;

const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
export const MAX_FORWARD_SLOTS = 1_024;
const MAX_TRANSACTIONS_PER_BLOCK = 10_000;
export const MAX_TRANSCRIPT_BYTES = 128 * 1024 * 1024;
const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const certified = new WeakMap<VerifiedV4SponsorAbsence,
  { ledger: V4SponsorLedger; rowDigest: string; used: boolean;
    blocks: readonly string[]; transcriptSha256: string;
    operation: object | null }>();
type PendingRow = Record<string, unknown> & {
  intent_key: string; route_kind: "referral" | "unbound";
  status: string; message_sha256: string; signature_hex: string | null;
  observed_slot: string; observed_block_height: string; last_valid_block_height: string;
  play_bet_address: string; round: string; owner: string; owner_volume_address: string;
  finalized_floor_slot: string | null;
  finalized_floor_block_height: string | null;
  finalized_floor_blockhash: string | null;
};
export type CheckedBlock = Readonly<{
  slot: number; parentSlot: number; blockhash: string; previousBlockhash: string;
  blockHeight: number; transactions: ReadonlyArray<Readonly<{
    signature: string; payer: string; sponsorInKeys: boolean;
    programInKeys: boolean; invokesProgram: boolean;
    signedShape: string; shapeHash: string;
  }>>;
  digest: string;
}>;

export class V4SponsorAbsenceError extends Error {}
function fail(message: string): never {
  throw new V4SponsorAbsenceError(`V4 sponsor absence: ${message}`);
}
const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const compareKeys = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
function canonicalJson(value: unknown): string {
  // `jsonParsed` RPCs can emit the same object fields in different orders.
  // Sort record keys recursively, retaining array order and all values.
  return JSON.stringify(value, (_name, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => compareKeys(a, b)))
      : item);
}
const key = (value: string) => {
  try { const parsed = new PublicKey(value); return parsed.toBase58() === value; }
  catch { return false; }
};
const slots = (value: unknown, start: number, end: number): value is number[] =>
  Array.isArray(value) && value.every((slot, index) =>
    Number.isSafeInteger(slot) && slot >= start && slot <= end &&
    (index === 0 || slot > value[index - 1]));
const decimal = (value: string, label: string): bigint => {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) fail(`${label} is corrupt`);
  const parsed = BigInt(value);
  if (parsed > (1n << 64n) - 1n) fail(`${label} is out of range`);
  return parsed;
};
const safeNumber = (value: bigint, label: string): number => {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) fail(`${label} exceeds safe integer range`);
  return Number(value);
};
function rowDigest(row: PendingRow): string {
  // Include every persisted column. A concurrent receipt, journal edit, or
  // quote-field mutation between archive reads and transition invalidates the
  // proof, even if the short identity fields happen to match.
  return sha256(JSON.stringify(Object.entries(row).sort(([a], [b]) =>
    compareKeys(a, b)).map(([name, value]) => [name,
    value instanceof Uint8Array ? Buffer.from(value).toString("hex") : value])));
}
export function base58(bytes: Uint8Array): string {
  let number = BigInt("0x" + Buffer.from(bytes).toString("hex"));
  let encoded = "";
  while (number > 0n) { encoded = BASE58[Number(number % 58n)] + encoded; number /= 58n; }
  let zeroes = 0;
  while (zeroes < bytes.length && bytes[zeroes] === 0) zeroes++;
  return "1".repeat(zeroes) + encoded;
}

function pendingRow(ledger: V4SponsorLedger, intentKey: string): PendingRow {
  // snapshot() validates every persisted signed byte and signature before this
  // narrower query. A malformed journal cannot be turned into an absence proof.
  ledger.snapshot();
  const row = ledger.db.prepare("SELECT * FROM v4_sponsor_intents WHERE intent_key = ?")
    .get(intentKey) as PendingRow | undefined;
  if (!row) fail("pending journal intent is missing or corrupt");
  if (row.intent_key !== intentKey ||
      (row.route_kind !== "referral" && row.route_kind !== "unbound") ||
      (row.status !== "reserved_unsigned" && row.status !== "signed") ||
      !/^[0-9a-f]{64}$/.test(row.message_sha256) ||
      ![row.play_bet_address, row.round, row.owner, row.owner_volume_address].every(key) ||
      (row.status === "signed" && !/^[0-9a-f]{128}$/.test(row.signature_hex ?? "")) ||
      ([row.finalized_floor_slot, row.finalized_floor_block_height,
        row.finalized_floor_blockhash].filter((value) => value !== null).length !== 0 &&
       [row.finalized_floor_slot, row.finalized_floor_block_height,
        row.finalized_floor_blockhash].filter((value) => value !== null).length !== 3)) {
    fail("pending journal intent is missing or corrupt");
  }
  return row;
}

function checkedBlock(slot: number, value: ParsedBlockResponse | null,
  programId: string, sponsor: string): CheckedBlock {
  if (!value) fail(`finalized block ${slot} is unavailable or malformed`);
  if (!key(value.blockhash) || !key(value.previousBlockhash) ||
      !Number.isSafeInteger(value.parentSlot) || value.parentSlot >= slot ||
      !Number.isSafeInteger(value.blockHeight) || value.blockHeight! < 0 ||
      !Array.isArray(value.transactions) ||
      value.transactions.length > MAX_TRANSACTIONS_PER_BLOCK) {
    fail(`finalized block ${slot} is unavailable or malformed`);
  }
  const seen = new Set<string>();
  const transactions = value.transactions.map((item) => {
    const message = item.transaction?.message;
    const signatures = item.transaction?.signatures;
    const meta = item.meta;
    if (!message || !Array.isArray(signatures) || !signatures[0] ||
        !signatures.every((signature) => SIGNATURE.test(signature)) ||
        seen.has(signatures[0]) ||
        !key(message.recentBlockhash) || !Array.isArray(message.accountKeys) ||
        message.accountKeys.length === 0 || !Array.isArray(message.instructions) ||
        message.instructions.length === 0 ||
        !meta || meta.err === undefined ||
        !Number.isSafeInteger(meta.fee) || meta.fee < 0 ||
        !Array.isArray(meta.preBalances) || !Array.isArray(meta.postBalances) ||
        meta.preBalances.length !== message.accountKeys.length ||
        meta.postBalances.length !== message.accountKeys.length ||
        meta.preBalances.some((value) => !Number.isSafeInteger(value) || value < 0) ||
        meta.postBalances.some((value) => !Number.isSafeInteger(value) || value < 0) ||
        (item.version !== undefined && item.version !== "legacy" &&
          item.version !== 0 && item.version !== 1)) {
      fail(`finalized transaction at slot ${slot} is incomplete`);
    }
    seen.add(signatures[0]);
    const accountKeys = message.accountKeys.map((entry) => {
      if (!entry || !key(entry.pubkey.toBase58()) ||
          typeof entry.signer !== "boolean" || typeof entry.writable !== "boolean") {
        fail(`finalized account keys at slot ${slot} are incomplete`);
      }
      return { address: entry.pubkey.toBase58(), signer: entry.signer, writable: entry.writable };
    });
    const instructions = message.instructions.map((instruction) => {
      if (!instruction || !key(instruction.programId.toBase58())) {
        fail(`finalized instruction at slot ${slot} is not fully parsed`);
      }
      if ("accounts" in instruction && "data" in instruction) {
        if (!Array.isArray(instruction.accounts) ||
            !instruction.accounts.every((address) => key(address.toBase58())) ||
            typeof instruction.data !== "string") {
          fail(`finalized instruction at slot ${slot} is not fully parsed`);
        }
        return { program: instruction.programId.toBase58(),
          accounts: instruction.accounts.map((address) => address.toBase58()),
          data: instruction.data };
      }
      if (instruction.programId.toBase58() === programId ||
          !("parsed" in instruction)) {
        fail(`V4 instruction at slot ${slot} lacks raw account and data bytes`);
      }
      return { program: instruction.programId.toBase58(), accounts: null,
        data: canonicalJson(instruction.parsed) };
    });
    if (!accountKeys[0]!.signer ||
        accountKeys.filter((entry) => entry.signer).length !== signatures.length) {
      fail(`finalized signer list at slot ${slot} is incomplete`);
    }
    const shape = canonicalJson({ signatures, recentBlockhash: message.recentBlockhash,
      accountKeys, instructions, addressTableLookups: message.addressTableLookups ?? null,
      transactionConfig: message.transactionConfig ?? null,
      version: item.version ?? "legacy", err: meta.err, fee: meta.fee,
      preBalances: meta.preBalances, postBalances: meta.postBalances });
    return { signature: signatures[0], payer: accountKeys[0]!.address,
      sponsorInKeys: accountKeys.some((entry) => entry.address === sponsor),
      programInKeys: accountKeys.some((entry) => entry.address === programId),
      invokesProgram: instructions.some((entry) => entry.program === programId),
      signedShape: shape, shapeHash: sha256(shape) };
  });
  const digest = sha256(JSON.stringify({ slot, parentSlot: value.parentSlot,
    blockhash: value.blockhash, previousBlockhash: value.previousBlockhash,
    blockHeight: value.blockHeight, transactions }));
  return { slot, parentSlot: value.parentSlot, blockhash: value.blockhash,
    previousBlockhash: value.previousBlockhash, blockHeight: value.blockHeight!,
    transactions, digest };
}

export async function sameFinalizedBlock(slot: number,
  primary: V4SponsorAbsenceRpc, audit: V4SponsorAbsenceRpc,
  programId: string, sponsor: string): Promise<CheckedBlock> {
  // Current Devnet blocks contain version 1 transactions. Both selected
  // providers must return their full parsed contents or absence fails closed.
  const config = { commitment: "finalized", maxSupportedTransactionVersion: 1,
    transactionDetails: "full", rewards: false } as const;
  let pair: [unknown, unknown] | null = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const reads = await Promise.allSettled([
      primary.getParsedBlock(slot, config), audit.getParsedBlock(slot, config),
    ]);
    if (reads[0].status === "fulfilled" && reads[1].status === "fulfilled") {
      pair = [reads[0].value, reads[1].value];
      break;
    }
    if (process.env.V4_ABSENCE_DIAGNOSTIC === "1") {
      process.stderr.write(`V4 absence block transport retry: slot ${slot}, ` +
        `attempt ${attempt + 1}, failed provider ` +
        `${reads.map((entry, index) => entry.status === "rejected" ? index + 1 : null)
          .filter(Boolean).join(",")}\n`);
    }
    if (attempt === 4) throw new Error("dual finalized block transport unavailable");
    await new Promise((resolve) => setTimeout(resolve,
      [2_000, 5_000, 10_000, 20_000][attempt]));
  }
  const [one, two] = pair!;
  const left = checkedBlock(slot, one as unknown as ParsedBlockResponse | null, programId, sponsor);
  const right = checkedBlock(slot, two as unknown as ParsedBlockResponse | null, programId, sponsor);
  if (left.digest !== right.digest) fail(`finalized block ${slot} differs between providers`);
  return left;
}

export function assertNoPossibleSponsorPlacement(block: CheckedBlock,
  signedSignature: string | null): void {
  for (const tx of block.transactions) {
    if (tx.signature === signedSignature ||
        (tx.sponsorInKeys && (tx.programInKeys || tx.invokesProgram))) {
      fail(`possible sponsor V4 transaction is included at slot ${block.slot}`);
    }
  }
}

export async function pinnedProgramDataForIdentity(primary: V4SponsorAbsenceRpc,
  audit: V4SponsorAbsenceRpc,
  identity: Readonly<{ programId: string; programDataSha256: string }>,
  minimumSlot: number): Promise<number> {
  const program = new PublicKey(identity.programId);
  const [dataAddress] = PublicKey.findProgramAddressSync([program.toBuffer()], LOADER);
  const responses = await Promise.all([primary, audit].map((rpc) =>
    Promise.all([rpc.getAccountInfoAndContext(program, "finalized"),
      rpc.getAccountInfoAndContext(dataAddress, "finalized")])));
  let deploymentSlot = -1;
  for (const [programResponse, dataResponse] of responses) {
    const info = programResponse!.value;
    const data = dataResponse!.value;
    if (!data) fail("current finalized ProgramData differs from reviewed journal pin");
    if (!Number.isSafeInteger(programResponse!.context.slot) ||
        !Number.isSafeInteger(dataResponse!.context.slot) ||
        programResponse!.context.slot < minimumSlot ||
        dataResponse!.context.slot < minimumSlot ||
        !info?.executable || !info.owner.equals(LOADER) || info.data.length !== 36 ||
        Buffer.from(info.data).readUInt32LE(0) !== 2 ||
        !Buffer.from(info.data).subarray(4, 36).equals(dataAddress.toBuffer()) ||
        data.executable || !data.owner.equals(LOADER) ||
        data.data.length <= 45 || Buffer.from(data.data).readUInt32LE(0) !== 3 ||
        sha256(data.data) !== identity.programDataSha256) {
      fail("current finalized ProgramData differs from reviewed journal pin");
    }
    const slot = safeNumber(Buffer.from(data.data).readBigUInt64LE(4), "deployment slot");
    if (slot < 1 || slot >= minimumSlot ||
        (deploymentSlot !== -1 && deploymentSlot !== slot)) {
      fail("V4 deployment slot is not before the earliest possible inclusion");
    }
    deploymentSlot = slot;
  }
  return deploymentSlot;
}

export async function pinnedProgramData(primary: V4SponsorAbsenceRpc,
  audit: V4SponsorAbsenceRpc, ledger: V4SponsorLedger,
  minimumSlot: number): Promise<number> {
  return pinnedProgramDataForIdentity(primary, audit, ledger.identity, minimumSlot);
}

/** Read two complete finalized block streams. A missing/pruned block, old
 * version, provider disagreement, uncertain earliest slot, or any sponsor V4
 * transaction leaves the reservation held. The terminal block itself has a
 * checked height above the saved last-valid height. A processed quote slot can
 * be on a dropped fork, so this also inspects the pinned deployment block. */
async function proveV4PlacementAbsentForRoute(ledger: V4SponsorLedger,
  intentKey: string, primary: V4SponsorAbsenceRpc,
  audit: V4SponsorAbsenceRpc,
  worker: V4SponsorWorkerLock | undefined,
  routeKind: "referral" | "unbound"): Promise<VerifiedV4SponsorAbsence> {
  const operation = requireV4SponsorExclusive(ledger, worker);
  const route = ledger.db.prepare(`SELECT route_kind FROM v4_sponsor_intents
    WHERE intent_key = ?`).get(intentKey) as { route_kind: string } | undefined;
  if (!route || route.route_kind !== routeKind) {
    fail(`${routeKind} absence path cannot release a different placement route`);
  }
  // Prevent a still-live process from signing or admitting while reads run.
  ledger.halt("V4 sponsor absence proof in progress; pending intent remains held");
  let providerStage = "identity";
  try {
    if (ledger.identity.genesisHash !== DEVNET_GENESIS_HASH ||
        ledger.identity.programId !== DEVNET_PROGRAM_ID ||
        !/^[0-9a-f]{64}$/.test(ledger.identity.programDataSha256)) {
      fail("journal is not pinned to canonical Devnet V4 program");
    }
    if (primary === audit) fail("two separate archival RPC clients are required");
    assertIndependentReferralRpc(primary.rpcEndpoint, audit.rpcEndpoint, "devnet");
    if (new URL(primary.rpcEndpoint).protocol !== "https:") {
      fail("both Devnet archival RPC URLs must use HTTPS");
    }
    const providerHosts = [new URL(primary.rpcEndpoint).hostname,
      new URL(audit.rpcEndpoint).hostname] as const;
    const original = pendingRow(ledger, intentKey);
    const originalDigest = rowDigest(original);
    const observedSlot = safeNumber(decimal(original.observed_slot, "observed slot"), "observed slot");
    const observedHeight = decimal(original.observed_block_height, "observed block height");
    const lastValid = decimal(original.last_valid_block_height, "last valid height");
    if (observedSlot < 1 || observedHeight > lastValid) {
      fail("earliest possible inclusion is not bounded");
    }
    const signedSignature = original.signature_hex === null ? null :
      base58(Buffer.from(original.signature_hex, "hex"));
    const providers = [primary, audit] as const;
    const genesis = await Promise.all(providers.map((rpc) => rpc.getGenesisHash()));
    if (genesis.some((value) => value !== DEVNET_GENESIS_HASH)) fail("archival RPC genesis differs");
    providerStage = "deployment pin";
    const deploymentSlot = await pinnedProgramData(primary, audit, ledger, observedSlot);
    const hasFloor = original.finalized_floor_slot !== null;
    const floorSlot = hasFloor ? safeNumber(decimal(original.finalized_floor_slot!,
      "finalized floor slot"), "finalized floor slot") : deploymentSlot;
    const floorHeight = hasFloor ? safeNumber(decimal(original.finalized_floor_block_height!,
      "finalized floor height"), "finalized floor height") : null;
    const floorHash = hasFloor ? original.finalized_floor_blockhash : null;
    if (floorSlot < deploymentSlot || floorSlot >= observedSlot ||
        floorHeight !== null && BigInt(floorHeight) >= observedHeight ||
        floorHash !== null && !key(floorHash)) {
      fail("journaled finalized floor is not before the sponsor quote");
    }
    const from = floorSlot + 1;
    if (!Number.isSafeInteger(from)) fail("activation slot exceeds safe integer range");
    providerStage = "archival heads";
    const [heads, firstAvailable] = await Promise.all([
      Promise.all(providers.map((rpc) => rpc.getSlot("finalized"))),
      Promise.all(providers.map((rpc) => rpc.getFirstAvailableBlock())),
    ]);
    if ([...heads, ...firstAvailable].some((value) => !Number.isSafeInteger(value) || value < 0)) {
      fail("archival finalized head or retention boundary is invalid");
    }
    // `getBlocks` includes both endpoints. Keep the saved floor anchor plus at
    // most MAX_FORWARD_SLOTS subsequent slots within this bounded read.
    // The terminal is just beyond the saved hash expiry. Avoid requesting
    // hundreds of unrelated near-tip slots, where otherwise independent
    // finalized providers can briefly report different produced-slot lists.
    // A short or skipped interval still fails closed below.
    const estimated = floorHeight === null ? BigInt(MAX_FORWARD_SLOTS) :
      (lastValid - BigInt(floorHeight) + 1n) * 2n;
    const horizon = floorHeight === null ? MAX_FORWARD_SLOTS :
      Number(estimated > BigInt(MAX_FORWARD_SLOTS)
        ? BigInt(MAX_FORWARD_SLOTS) : estimated < 256n ? 256n : estimated);
    const end = Math.min(heads[0]!, heads[1]!, floorSlot + horizon);
    if (end < from || firstAvailable.some((value) => value > floorSlot)) {
      fail("complete pre-inclusion anchor and finalized interval are unavailable");
    }
    providerStage = "produced block lists";
    const [anchors, otherAnchors, produced, otherProduced] = await Promise.all([
      primary.getBlocks(floorSlot, floorSlot, "finalized"),
      audit.getBlocks(floorSlot, floorSlot, "finalized"),
      primary.getBlocks(from, end, "finalized"),
      audit.getBlocks(from, end, "finalized"),
    ]);
    if (!slots(anchors, floorSlot, floorSlot) || anchors.length !== 1 ||
        !slots(otherAnchors, floorSlot, floorSlot) ||
        JSON.stringify(anchors) !== JSON.stringify(otherAnchors) ||
        !slots(produced, from, end) || !slots(otherProduced, from, end) ||
        JSON.stringify(produced) !== JSON.stringify(otherProduced)) {
      fail("dual finalized produced-slot coverage or pre-inclusion anchor differs");
    }
    providerStage = "anchor block";
    const anchor = await sameFinalizedBlock(anchors.at(-1)!, primary, audit,
      ledger.identity.programId, ledger.identity.sponsor);
    if (floorHeight !== null && (anchor.blockHeight !== floorHeight ||
        anchor.blockhash !== floorHash)) {
      fail("journaled finalized floor differs from canonical block");
    }
    assertNoPossibleSponsorPlacement(anchor, signedSignature);
    const transcript: string[] = [];
    const transcriptHash = createHash("sha256").update(routeKind === "unbound"
      ? "PARABOLA_V4_SPONSOR_UNBOUND_ABSENCE_TRANSCRIPT_V1\n"
      : "PARABOLA_V4_SPONSOR_ABSENCE_TRANSCRIPT_V1\n");
    let transcriptBytes = 0;
    const recordBlock = (block: CheckedBlock) => {
      const encoded = JSON.stringify(block);
      transcriptBytes += Buffer.byteLength(encoded) + 1;
      if (transcriptBytes > MAX_TRANSCRIPT_BYTES) {
        fail("checked absence transcript exceeds durable storage bound");
      }
      transcript.push(encoded);
      transcriptHash.update(encoded).update("\n");
    };
    recordBlock(anchor);
    let previous = anchor;
    let terminal: CheckedBlock | null = null;
    const digest = createHash("sha256").update(routeKind === "unbound"
      ? "PARABOLA_V4_SPONSOR_UNBOUND_ABSENCE_V1\n"
      : "PARABOLA_V4_SPONSOR_ABSENCE_V1\n")
      .update(`${ledger.identity.genesisHash}:${ledger.identity.programId}:` +
        `${ledger.identity.programDataSha256}:${ledger.identity.sponsor}:` +
        `${providerHosts[0]}:${providerHosts[1]}:` +
        `${intentKey}:${original.status}:${original.message_sha256}:` +
        `${signedSignature ?? "unsigned"}:${observedSlot}:${observedHeight}:` +
        `${hasFloor ? "journal_finalized" : "deployment"}:` +
        `${from}:${lastValid}:${originalDigest}:${anchor.slot}:${anchor.digest}\n`);
    for (const slot of produced) {
      // The archival proof is deliberately offline. Pace complete parsed
      // blocks so provider rate limits cannot turn a valid interval into a
      // partially checked transcript.
      await new Promise((resolve) => setTimeout(resolve, 500));
      providerStage = `full block ${slot}`;
      const block = await sameFinalizedBlock(slot, primary, audit,
        ledger.identity.programId, ledger.identity.sponsor);
      if (block.parentSlot !== previous.slot ||
          block.previousBlockhash !== previous.blockhash ||
          block.blockHeight !== previous.blockHeight + 1) {
        fail(`finalized parent chain has a gap before slot ${slot}`);
      }
      assertNoPossibleSponsorPlacement(block, signedSignature);
      recordBlock(block);
      digest.update(`${slot}:${block.digest}\n`);
      previous = block;
      if (BigInt(block.blockHeight) > lastValid) { terminal = block; break; }
    }
    const finalBlock = terminal as CheckedBlock | null;
    if (!finalBlock) fail("bounded finalized blocks do not reach blockhash expiry");
    providerStage = "final deployment pin";
    if (await pinnedProgramData(primary, audit, ledger, observedSlot) !== deploymentSlot) {
      fail("ProgramData deployment changed during absence proof");
    }
    providerStage = "final genesis";
    const finalGenesis = await Promise.all(providers.map((rpc) => rpc.getGenesisHash()));
    if (finalGenesis.some((value) => value !== DEVNET_GENESIS_HASH)) {
      fail("archival RPC genesis changed during absence proof");
    }
    const current = pendingRow(ledger, intentKey);
    if (rowDigest(current) !== originalDigest) {
      fail("sponsor journal intent changed while proving absence");
    }
    const proof: VerifiedV4SponsorAbsence = Object.freeze({
      key: intentKey, messageSha256: original.message_sha256,
      ...(routeKind === "unbound" ? { routeKind: "unbound" as const } : {}),
      sponsor: ledger.identity.sponsor, programId: ledger.identity.programId,
      programDataSha256: ledger.identity.programDataSha256,
      genesisHash: ledger.identity.genesisHash,
      providerHosts,
      statusAtProof: original.status as "reserved_unsigned" | "signed",
      signedSignature,
      observedSlot, observedBlockHeight: observedHeight,
      floorSource: hasFloor ? "journal_finalized" : "deployment",
      fromSlot: floorSlot, fromBlockHeight: anchor.blockHeight,
      fromBlockhash: anchor.blockhash,
      throughSlot: finalBlock.slot,
      terminalBlockHeight: finalBlock.blockHeight,
      lastValidBlockHeight: lastValid, blockDigest: digest.digest("hex"),
      transcriptSha256: transcriptHash.digest("hex"),
    });
    certified.set(proof, { ledger, rowDigest: originalDigest, used: false,
      blocks: transcript, transcriptSha256: proof.transcriptSha256,
      operation });
    return proof;
  } catch (error) {
    // Keep the journal halted. Never expose provider URL credentials in errors.
    if (error instanceof V4SponsorAbsenceError) throw error;
    if (process.env.V4_ABSENCE_DIAGNOSTIC === "1") {
      // Error names and stacks are provider-controlled, including getters.
      // Diagnostics cannot expose them or replace the fail-closed result.
      try { process.stderr.write(`V4 absence diagnostic: unavailable at ${providerStage}\n`); }
      catch { /* Logging is observational. */ }
    }
    throw new V4SponsorAbsenceError(
      `V4 sponsor absence: archival RPC or journal proof unavailable at ${providerStage}`);
  }
}

export function proveV4SponsorPlacementAbsent(ledger: V4SponsorLedger,
  intentKey: string, primary: V4SponsorAbsenceRpc,
  audit: V4SponsorAbsenceRpc,
  worker?: V4SponsorWorkerLock): Promise<VerifiedV4SponsorAbsence> {
  return proveV4PlacementAbsentForRoute(ledger, intentKey, primary, audit,
    worker, "referral");
}

/** The archive scan is instruction-agnostic and blocks any sponsor/program
 * interaction. Unbound proofs use a distinct route and digest domain. */
export function proveV4UnboundPlacementAbsent(ledger: V4SponsorLedger,
  intentKey: string, primary: V4SponsorAbsenceRpc,
  audit: V4SponsorAbsenceRpc,
  worker?: V4SponsorWorkerLock): Promise<VerifiedV4SponsorAbsence> {
  return proveV4PlacementAbsentForRoute(ledger, intentKey, primary, audit,
    worker, "unbound");
}

/** A copied JSON object, another ledger instance, or a stale journal row is
 * never sufficient authority to free reserved rent or sponsor budget. */
export function assertVerifiedV4SponsorAbsence(proof: VerifiedV4SponsorAbsence,
  ledger: V4SponsorLedger, intentKey: string): void {
  const state = certified.get(proof);
  if (!state || state.ledger !== ledger || state.used || proof.key !== intentKey ||
      proof.genesisHash !== ledger.identity.genesisHash ||
      proof.programId !== ledger.identity.programId ||
      proof.programDataSha256 !== ledger.identity.programDataSha256 ||
      proof.sponsor !== ledger.identity.sponsor ||
      ledger.haltReason() === null) {
    fail("absence proof is not certified for this halted sponsor journal");
  }
  const row = pendingRow(ledger, intentKey);
  if ((row.route_kind === "unbound" ? proof.routeKind !== "unbound"
    : proof.routeKind !== undefined) ||
      rowDigest(row) !== state.rowDigest ||
      row.status !== proof.statusAtProof || row.message_sha256 !== proof.messageSha256 ||
      (row.signature_hex === null ? null :
        base58(Buffer.from(row.signature_hex, "hex"))) !== proof.signedSignature ||
      decimal(row.observed_slot, "observed slot") !== BigInt(proof.observedSlot) ||
      decimal(row.observed_block_height, "observed block height") !== proof.observedBlockHeight ||
      decimal(row.last_valid_block_height, "last valid height") !== proof.lastValidBlockHeight) {
    fail("absence proof no longer matches the pending journal intent");
  }
}

/** Apply a certified archival absence to exactly the journal object that
 * produced it. The proof remains in-process only; the transition commits its
 * digest and terminal block to the durable journal. The intent key stays
 * burned to prevent a later duplicate sponsor signature for this wager. */
function resolveProvenAbsentV4PlacementForRoute(ledger: V4SponsorLedger,
  proof: VerifiedV4SponsorAbsence,
  worker: V4SponsorWorkerLock | undefined,
  routeKind: "referral" | "unbound"): Readonly<{ key: string; blockDigest: string;
    terminalSlot: number; terminalBlockHeight: number }> {
  const operation = requireV4SponsorExclusive(ledger, worker);
  if (routeKind === "unbound" ? proof.routeKind !== "unbound"
    : proof.routeKind !== undefined) {
    fail("absence proof route differs from release path");
  }
  assertVerifiedV4SponsorAbsence(proof, ledger, proof.key);
  const state = certified.get(proof)!;
  if (state.operation !== operation) {
    fail("absence proof must resolve in the same exclusive operation");
  }
  ledger.db.exec("BEGIN IMMEDIATE");
  try {
    const row = ledger.db.prepare("SELECT * FROM v4_sponsor_intents WHERE intent_key = ?")
      .get(proof.key) as PendingRow | undefined;
    if (!row || rowDigest(row) !== state.rowDigest ||
        row.status !== proof.statusAtProof || ledger.haltReason() === null) {
      fail("absence proof journal state changed before atomic transition");
    }
    if (state.transcriptSha256 !== proof.transcriptSha256 ||
        state.blocks.length === 0 || state.blocks.length > MAX_FORWARD_SLOTS + 1) {
      fail("checked absence transcript differs from certified proof");
    }
    ledger.db.exec(`CREATE TABLE IF NOT EXISTS v4_sponsor_absence_transcripts (
      intent_key TEXT PRIMARY KEY REFERENCES v4_sponsor_intents(intent_key),
      proof_json TEXT NOT NULL, row_digest TEXT NOT NULL,
      transcript_sha256 TEXT NOT NULL, block_count INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS v4_sponsor_absence_transcript_blocks (
      intent_key TEXT NOT NULL REFERENCES v4_sponsor_absence_transcripts(intent_key),
      sequence INTEGER NOT NULL, slot INTEGER NOT NULL,
      block_json TEXT NOT NULL, block_sha256 TEXT NOT NULL,
      PRIMARY KEY(intent_key, sequence), UNIQUE(intent_key, slot)
    );`);
    const proofJson = JSON.stringify(proof, (_name, value: unknown) =>
      typeof value === "bigint" ? value.toString() : value);
    ledger.db.prepare(`INSERT INTO v4_sponsor_absence_transcripts
      (intent_key,proof_json,row_digest,transcript_sha256,block_count)
      VALUES (?,?,?,?,?)`).run(proof.key, proofJson, state.rowDigest,
      state.transcriptSha256, state.blocks.length);
    const insertBlock = ledger.db.prepare(`INSERT INTO v4_sponsor_absence_transcript_blocks
      (intent_key,sequence,slot,block_json,block_sha256) VALUES (?,?,?,?,?)`);
    state.blocks.forEach((encoded, index) => {
      const block = JSON.parse(encoded) as CheckedBlock;
      insertBlock.run(proof.key, index, block.slot, encoded, sha256(encoded));
    });
    const changed = ledger.db.prepare(`UPDATE v4_sponsor_intents SET
      status='proven_absent', actual_owner_rent='0', actual_bet_rent='0',
      actual_fee='0', absence_digest=?, absence_terminal_slot=?,
      absence_terminal_block_height=?
      WHERE intent_key=? AND status=? AND message_sha256=?`).run(
      proof.blockDigest, proof.throughSlot.toString(),
      proof.terminalBlockHeight.toString(), proof.key, proof.statusAtProof,
      proof.messageSha256).changes;
    if (changed !== 1) fail("absence proof journal update raced");
    ledger.snapshot();
    ledger.db.exec("COMMIT");
    state.used = true;
    return Object.freeze({ key: proof.key, blockDigest: proof.blockDigest,
      terminalSlot: proof.throughSlot,
      terminalBlockHeight: proof.terminalBlockHeight });
  } catch (error) {
    ledger.db.exec("ROLLBACK");
    if (error instanceof V4SponsorAbsenceError) throw error;
    throw new V4SponsorAbsenceError("V4 sponsor absence: atomic journal transition unavailable");
  }
}

export function resolveProvenAbsentV4SponsorPlacement(ledger: V4SponsorLedger,
  proof: VerifiedV4SponsorAbsence,
  worker?: V4SponsorWorkerLock): Readonly<{ key: string; blockDigest: string;
    terminalSlot: number; terminalBlockHeight: number }> {
  return resolveProvenAbsentV4PlacementForRoute(ledger, proof, worker, "referral");
}

export function resolveProvenAbsentV4UnboundPlacement(ledger: V4SponsorLedger,
  proof: VerifiedV4SponsorAbsence,
  worker?: V4SponsorWorkerLock): Readonly<{ key: string; blockDigest: string;
    terminalSlot: number; terminalBlockHeight: number }> {
  return resolveProvenAbsentV4PlacementForRoute(ledger, proof, worker, "unbound");
}

/** Recheck the durable normalized transcript after a process restart. This
 * verifies its internal commitments and classification, not the historical
 * truth of two RPC responses once their blocks have been pruned. */
export function auditDurableV4SponsorAbsenceTranscript(ledger: V4SponsorLedger,
  intentKey: string): Readonly<{ blockDigest: string; transcriptSha256: string;
    blockCount: number; terminalSlot: number }> {
  try {
    ledger.snapshot();
    const row = ledger.db.prepare("SELECT * FROM v4_sponsor_intents WHERE intent_key=?")
      .get(intentKey) as PendingRow | undefined;
    const header = ledger.db.prepare(`SELECT proof_json,row_digest,transcript_sha256,block_count
      FROM v4_sponsor_absence_transcripts WHERE intent_key=?`).get(intentKey) as {
        proof_json: string; row_digest: string; transcript_sha256: string;
        block_count: number;
      } | undefined;
    if (!row || row.status !== "proven_absent" || !header ||
        !/^[0-9a-f]{64}$/.test(header.row_digest) ||
        !/^[0-9a-f]{64}$/.test(header.transcript_sha256) ||
        !Number.isSafeInteger(header.block_count) || header.block_count < 2 ||
        header.block_count > MAX_FORWARD_SLOTS + 1) {
      fail("durable absence transcript header is missing or corrupt");
    }
    const proof = JSON.parse(header.proof_json) as Record<string, unknown>;
    const observedHeight = decimal(String(proof.observedBlockHeight), "stored observed height");
    const lastValid = decimal(String(proof.lastValidBlockHeight), "stored expiry height");
    if ((row.route_kind === "unbound" ? proof.routeKind !== "unbound"
        : proof.routeKind !== undefined) ||
        proof.key !== intentKey || proof.genesisHash !== ledger.identity.genesisHash ||
        proof.programId !== ledger.identity.programId ||
        proof.programDataSha256 !== ledger.identity.programDataSha256 ||
        proof.sponsor !== ledger.identity.sponsor ||
        !Array.isArray(proof.providerHosts) || proof.providerHosts.length !== 2 ||
        proof.providerHosts.some((host) => typeof host !== "string" || !host ||
          host.includes(":") || host.includes("/") || host.includes("?")) ||
        proof.messageSha256 !== row.message_sha256 ||
        proof.blockDigest !== row.absence_digest ||
        proof.transcriptSha256 !== header.transcript_sha256 ||
        proof.statusAtProof !== "signed" && proof.statusAtProof !== "reserved_unsigned" ||
        proof.signedSignature !== (row.signature_hex === null ? null :
          base58(Buffer.from(row.signature_hex, "hex"))) ||
        proof.observedSlot !== Number(row.observed_slot) ||
        observedHeight !== BigInt(row.observed_block_height) ||
        lastValid !== BigInt(row.last_valid_block_height) ||
        proof.floorSource !== (row.finalized_floor_slot === null ? "deployment" : "journal_finalized") ||
        row.finalized_floor_slot !== null &&
          (proof.fromSlot !== Number(row.finalized_floor_slot) ||
           proof.fromBlockHeight !== Number(row.finalized_floor_block_height) ||
           proof.fromBlockhash !== row.finalized_floor_blockhash)) {
      fail("durable absence transcript differs from terminal journal row");
    }
    const prior = { ...row, status: proof.statusAtProof,
      actual_owner_rent: null, actual_bet_rent: null, actual_fee: null,
      absence_digest: null, absence_terminal_slot: null,
      absence_terminal_block_height: null } as PendingRow;
    if (rowDigest(prior) !== header.row_digest) {
      fail("durable absence transcript prior-row commitment differs");
    }
    const blocks = ledger.db.prepare(`SELECT sequence,slot,block_json,block_sha256
      FROM v4_sponsor_absence_transcript_blocks WHERE intent_key=? ORDER BY sequence`)
      .all(intentKey) as Array<{ sequence: number; slot: number;
        block_json: string; block_sha256: string }>;
    if (blocks.length !== header.block_count) fail("durable absence block count differs");
    const transcriptHash = createHash("sha256").update(row.route_kind === "unbound"
      ? "PARABOLA_V4_SPONSOR_UNBOUND_ABSENCE_TRANSCRIPT_V1\n"
      : "PARABOLA_V4_SPONSOR_ABSENCE_TRANSCRIPT_V1\n");
    let totalBytes = 0;
    const checked: CheckedBlock[] = [];
    for (const [index, entry] of blocks.entries()) {
      totalBytes += Buffer.byteLength(entry.block_json) + 1;
      if (totalBytes > MAX_TRANSCRIPT_BYTES || entry.sequence !== index ||
          !/^[0-9a-f]{64}$/.test(entry.block_sha256) ||
          sha256(entry.block_json) !== entry.block_sha256) {
        fail("durable absence block bytes or sequence differ");
      }
      transcriptHash.update(entry.block_json).update("\n");
      const block = JSON.parse(entry.block_json) as CheckedBlock;
      if (!Number.isSafeInteger(block.slot) || block.slot !== entry.slot ||
          !Number.isSafeInteger(block.parentSlot) || block.parentSlot >= block.slot ||
          !Number.isSafeInteger(block.blockHeight) || block.blockHeight < 0 ||
          !key(block.blockhash) || !key(block.previousBlockhash) ||
          !Array.isArray(block.transactions) || block.transactions.length > MAX_TRANSACTIONS_PER_BLOCK) {
        fail("durable absence block header is corrupt");
      }
      for (const tx of block.transactions) {
        if (typeof tx.signedShape !== "string" ||
            sha256(tx.signedShape) !== tx.shapeHash ||
            !SIGNATURE.test(tx.signature)) fail("durable absence transaction shape differs");
        const shape = JSON.parse(tx.signedShape) as {
          signatures: string[];
          accountKeys: Array<{ address: string; signer: boolean }>;
          instructions: Array<{ program: string }>;
        };
        if (!Array.isArray(shape.signatures) || shape.signatures[0] !== tx.signature ||
            !Array.isArray(shape.accountKeys) || shape.accountKeys.length === 0 ||
            !Array.isArray(shape.instructions) ||
            shape.accountKeys.some((account) => !key(account.address)) ||
            shape.instructions.some((instruction) => !key(instruction.program)) ||
            tx.payer !== shape.accountKeys[0]!.address ||
            tx.sponsorInKeys !== shape.accountKeys.some((account) =>
              account.address === ledger.identity.sponsor) ||
            tx.programInKeys !== shape.accountKeys.some((account) =>
              account.address === ledger.identity.programId) ||
            tx.invokesProgram !== shape.instructions.some((instruction) =>
              instruction.program === ledger.identity.programId)) {
          fail("durable absence transaction classification differs");
        }
      }
      const recomputed = sha256(JSON.stringify({ slot: block.slot,
        parentSlot: block.parentSlot, blockhash: block.blockhash,
        previousBlockhash: block.previousBlockhash,
        blockHeight: block.blockHeight, transactions: block.transactions }));
      if (recomputed !== block.digest) fail("durable absence block digest differs");
      assertNoPossibleSponsorPlacement(block,
        proof.signedSignature as string | null);
      const previous = checked.at(-1);
      if (previous && (block.parentSlot !== previous.slot ||
          block.previousBlockhash !== previous.blockhash ||
          block.blockHeight !== previous.blockHeight + 1 ||
          block.slot <= previous.slot || BigInt(previous.blockHeight) > lastValid)) {
        fail("durable absence parent chain or expiry boundary differs");
      }
      checked.push(block);
    }
    if (transcriptHash.digest("hex") !== header.transcript_sha256) {
      fail("durable absence transcript digest differs");
    }
    const first = checked[0]!;
    const last = checked.at(-1)!;
    if (first.slot !== proof.fromSlot || first.blockHeight !== proof.fromBlockHeight ||
        first.blockhash !== proof.fromBlockhash || last.slot !== proof.throughSlot ||
        last.blockHeight !== proof.terminalBlockHeight ||
        last.slot.toString() !== row.absence_terminal_slot ||
        last.blockHeight.toString() !== row.absence_terminal_block_height ||
        BigInt(last.blockHeight) <= lastValid) {
      fail("durable absence terminal block differs");
    }
    const digest = createHash("sha256").update(row.route_kind === "unbound"
      ? "PARABOLA_V4_SPONSOR_UNBOUND_ABSENCE_V1\n"
      : "PARABOLA_V4_SPONSOR_ABSENCE_V1\n")
      .update(`${proof.genesisHash}:${proof.programId}:` +
        `${proof.programDataSha256}:${proof.sponsor}:` +
        `${(proof.providerHosts as string[])[0]}:${(proof.providerHosts as string[])[1]}:` +
        `${intentKey}:${proof.statusAtProof}:${proof.messageSha256}:` +
        `${proof.signedSignature ?? "unsigned"}:${proof.observedSlot}:${observedHeight}:` +
        `${proof.floorSource}:${first.slot + 1}:${lastValid}:${header.row_digest}:` +
        `${first.slot}:${first.digest}\n`);
    for (const block of checked.slice(1)) digest.update(`${block.slot}:${block.digest}\n`);
    if (digest.digest("hex") !== row.absence_digest) {
      fail("durable absence stream digest differs from terminal journal");
    }
    return Object.freeze({ blockDigest: row.absence_digest,
      transcriptSha256: header.transcript_sha256,
      blockCount: blocks.length, terminalSlot: last.slot });
  } catch (error) {
    if (error instanceof V4SponsorAbsenceError) throw error;
    throw new V4SponsorAbsenceError("V4 sponsor absence: durable transcript is unavailable or corrupt");
  }
}

/** Source-only recovery entrypoint. Replay every released absence transcript
 * while holding the SQLite writer lock, then clear the journal halt. A future
 * production recovery worker must use this boundary, plus its other receipt
 * and provider checks, instead of calling the bare ledger method directly. */
export function clearV4SponsorHaltAfterAbsenceAudit(ledger: V4SponsorLedger): number {
  ledger.clearHaltAfterReconciliation();
  return (ledger.db.prepare(`SELECT COUNT(*) AS count FROM v4_sponsor_intents
    WHERE status='proven_absent'`).get() as { count: number }).count;
}
