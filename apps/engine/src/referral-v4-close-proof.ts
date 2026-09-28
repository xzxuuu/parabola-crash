import { createHash } from "node:crypto";
import { Connection, Message, PublicKey, Transaction,
  type AccountInfo, type VersionedTransactionResponse } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH } from "./cluster.ts";
import { assertIndependentReferralRpc } from "./referral-campaign-chain.ts";
import { pairedFinalizedFloor } from "./referral-v4-dual-rpc-quote.ts";
import { V4SponsorLedger, type V4SponsorCloseAdmission,
  type V4SponsorFinalizedClose, type V4SponsorFinalizedCloseFailure }
  from "./referral-v4-sponsor-ledger.ts";

/** Source-only close quote and finalized receipt gate. This module has no
 * signer, send, private key, or live V2 import. */
export type V4CloseRpc = Pick<Connection,
  "getGenesisHash" | "getMultipleAccountsInfoAndContext" |
  "getLatestBlockhashAndContext" | "getFeeForMessage" | "getBlockHeight" |
  "getTransaction" | "getSignatureStatuses" | "getSlot" | "getBlocks" |
  "getBlock"> & { readonly rpcEndpoint: string };
export type V4CloseReceiptResult =
  | { kind: "pending"; signatureHex: string }
  | { kind: "finalized_success" | "finalized_failure"; signatureHex: string;
      feeLamports: bigint; finalizedSlot: bigint };
export class V4CloseProofError extends Error {}
function fail(reason: string): never { throw new V4CloseProofError(`V4 close proof: ${reason}`); }
export class V4CloseNotReadyError extends V4CloseProofError {}
function notReady(reason: string): never { throw new V4CloseNotReadyError(`V4 close proof: ${reason}`); }
const hash = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const PLAY_DISC = createHash("sha256").update("account:PlayBetV4").digest().subarray(0, 8);
const CLOSE_DISC = createHash("sha256").update("global:close_referral_play_bet_v4").digest().subarray(0, 8);
const UNBOUND_PLAY_DISC = createHash("sha256").update("account:PlayBet").digest().subarray(0, 8);
const UNBOUND_CLOSE_DISC = createHash("sha256").update("global:close_play_bet").digest().subarray(0, 8);
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const RETENTION = 216_000n;

function key(value: string, label: string): PublicKey {
  try { const result = new PublicKey(value); if (result.toBase58() === value) return result; }
  catch { /* Fail without echoing untrusted input. */ }
  fail(`${label} is not a canonical public key`);
}
function safe(value: number | null | undefined, label: string): bigint {
  if (value === null || value === undefined || !Number.isSafeInteger(value) || value < 0) {
    fail(`${label} is not an exact integer`);
  }
  return BigInt(value);
}
function b58(bytes: Uint8Array): string {
  let number = BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
  let result = "";
  while (number > 0n) { result = B58[Number(number % 58n)] + result; number /= 58n; }
  let leading = 0;
  while (leading < bytes.length && bytes[leading] === 0) leading++;
  return "1".repeat(leading) + result;
}
function decodeB58(value: string): Buffer {
  let number = 0n;
  if (!value || value.length > 88) fail("receipt signature is not base58");
  for (const char of value) {
    const digit = B58.indexOf(char);
    if (digit < 0) fail("receipt signature is not base58");
    number = number * 58n + BigInt(digit);
  }
  const hex = number.toString(16);
  const body = number === 0n ? Buffer.alloc(0) :
    Buffer.from(hex.length % 2 ? `0${hex}` : hex, "hex");
  return Buffer.concat([Buffer.alloc(value.match(/^1*/)?.[0].length ?? 0), body]);
}
function independent(ledger: V4SponsorLedger, primary: V4CloseRpc,
  audit: V4CloseRpc, network: "devnet" | "localnet"): void {
  const journalNetwork = ledger.identity.genesisHash === DEVNET_GENESIS_HASH ? "devnet" : "localnet";
  if (network !== journalNetwork) fail("network differs from journal genesis");
  assertIndependentReferralRpc(primary.rpcEndpoint, audit.rpcEndpoint, network);
  if (network === "devnet" &&
      (new URL(primary.rpcEndpoint).protocol !== "https:" ||
       new URL(audit.rpcEndpoint).protocol !== "https:")) {
    fail("both Devnet providers must use HTTPS");
  }
}
async function genesis(ledger: V4SponsorLedger, rpcs: readonly [V4CloseRpc, V4CloseRpc]): Promise<void> {
  const values = await Promise.all(rpcs.map((rpc) => rpc.getGenesisHash()));
  if (values.some((value) => value !== ledger.identity.genesisHash)) fail("RPC genesis differs from journal");
}
function sameAccount(a: AccountInfo<Buffer> | null, b: AccountInfo<Buffer> | null): boolean {
  if (a === null || b === null) return a === null && b === null;
  return a.lamports === b.lamports && a.executable === b.executable &&
    a.owner.equals(b.owner) && Buffer.from(a.data).equals(Buffer.from(b.data));
}
function checkProgram(program: AccountInfo<Buffer> | null,
  data: AccountInfo<Buffer> | null, programData: PublicKey,
  ledger: V4SponsorLedger, atSlot: bigint): void {
  if (!program || !program.executable || !program.owner.equals(LOADER) ||
      program.data.length !== 36 || program.data.readUInt32LE(0) !== 2 ||
      !program.data.subarray(4, 36).equals(programData.toBuffer()) ||
      !data || data.executable || !data.owner.equals(LOADER) ||
      data.data.length <= 45 || data.data.readUInt32LE(0) !== 3 ||
      data.data.readBigUInt64LE(4) === 0n ||
      data.data.readBigUInt64LE(4) > atSlot ||
      hash(data.data) !== ledger.identity.programDataSha256) {
    fail("full ProgramData pin or executable link differs");
  }
}
type Placement = { intent_key: string; route_kind: "referral" | "unbound";
  status: string; round: string; owner: string;
  play_bet_address: string; actual_bet_rent: string | null; finalized_slot: string | null };
function placement(ledger: V4SponsorLedger, placementKey: string): Placement {
  const row = ledger.db.prepare("SELECT * FROM v4_sponsor_intents WHERE intent_key = ?")
    .get(placementKey) as Placement | undefined;
  if (!row || row.intent_key !== placementKey ||
      (row.route_kind !== "referral" && row.route_kind !== "unbound") ||
      row.status !== "finalized_success" ||
      !row.actual_bet_rent || !/^[1-9][0-9]*$/.test(row.actual_bet_rent)) {
    fail("placement has no outstanding sponsored rent");
  }
  return row;
}
function checkedMessage(raw: Buffer, ledger: V4SponsorLedger, placed: Placement): Transaction {
  let tx: Transaction;
  try { tx = Transaction.populate(Message.from(raw)); }
  catch { fail("close message is malformed"); }
  const instruction = tx.instructions[0];
  if (!tx.serializeMessage().equals(raw) ||
      !tx.feePayer?.equals(key(ledger.identity.sponsor, "sponsor")) ||
      tx.compileMessage().header.numRequiredSignatures !== 1 ||
      tx.instructions.length !== 1 || !instruction ||
      !instruction.programId.equals(key(ledger.identity.programId, "program")) ||
      !instruction.data.equals(placed.route_kind === "unbound"
        ? UNBOUND_CLOSE_DISC : CLOSE_DISC) || instruction.keys.length !== 2 ||
      !instruction.keys[0]?.pubkey.equals(key(placed.play_bet_address, "PlayBet")) ||
      !instruction.keys[0].isWritable || instruction.keys[0].isSigner ||
      !instruction.keys[1]?.pubkey.equals(key(ledger.identity.sponsor, "rent payer")) ||
      !instruction.keys[1].isWritable || !instruction.keys[1].isSigner) {
    fail("close message differs from exact reviewed ABI");
  }
  return tx;
}

/** Check a terminal account and an exact one-instruction fee quote from two
 * finalized RPCs before reserving sponsor close fees. Both providers must
 * agree on the account snapshot, fee, blockhash, and expiry. */
export async function reserveVerifiedV4CloseFee(ledger: V4SponsorLedger,
  placementKey: string, message: Buffer, primary: V4CloseRpc, audit: V4CloseRpc,
  network: "devnet" | "localnet", nowMs = Date.now()): Promise<V4SponsorCloseAdmission> {
  try {
    independent(ledger, primary, audit, network);
    const rpcs = [primary, audit] as const;
    const placed = placement(ledger, placementKey);
    const tx = checkedMessage(message, ledger, placed);
    await genesis(ledger, rpcs);
    const program = key(ledger.identity.programId, "program");
    const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], LOADER);
    const bet = key(placed.play_bet_address, "PlayBet");
    const sponsor = key(ledger.identity.sponsor, "sponsor");
    const snapshots = await Promise.all(rpcs.map((rpc) =>
      rpc.getMultipleAccountsInfoAndContext([program, programData, bet, sponsor], "finalized")));
    const slots = snapshots.map((snapshot) => safe(snapshot.context.slot, "snapshot slot"));
    snapshots.forEach((snapshot, index) => {
      if (snapshot.value.length !== 4) fail("close account snapshot is incomplete");
      checkProgram(snapshot.value[0] ?? null, snapshot.value[1] ?? null,
        programData, ledger, slots[index]!);
    });
    if (slots[0]! > slots[1]! + 2n || slots[1]! > slots[0]! + 2n ||
        snapshots[0].value.some((value, index) =>
          !sameAccount(value ?? null, snapshots[1].value[index] ?? null))) {
      fail("close account snapshots differ between providers");
    }
    const betAccount = snapshots[0].value[2];
    const sponsorAccount = snapshots[0].value[3];
    if (!betAccount || betAccount.executable || !betAccount.owner.equals(program) ||
        betAccount.data.length !== (placed.route_kind === "unbound" ? 186 : 298) ||
        !betAccount.data.subarray(0, 8).equals(placed.route_kind === "unbound"
          ? UNBOUND_PLAY_DISC : PLAY_DISC) ||
        !betAccount.data.subarray(8, 40).equals(key(placed.round, "round").toBuffer()) ||
        !betAccount.data.subarray(40, 72).equals(key(placed.owner, "owner").toBuffer()) ||
        !betAccount.data.subarray(104, 136).equals(sponsor.toBuffer()) ||
        betAccount.data[placed.route_kind === "unbound" ? 184 : 296] !== 1 ||
        BigInt(betAccount.lamports) !== BigInt(placed.actual_bet_rent!)) {
      fail("terminal PlayBet identity, rent payer, or rent differs");
    }
    const [canonical, bump] = PublicKey.findProgramAddressSync(
      [Buffer.from(placed.route_kind === "unbound" ? "play_bet" : "play_bet_v4"),
        key(placed.round, "round").toBuffer(),
        key(placed.owner, "owner").toBuffer()], program);
    if (!canonical.equals(bet) ||
        betAccount.data[placed.route_kind === "unbound" ? 185 : 297] !== bump) {
      fail("terminal PlayBet PDA or bump differs");
    }
    const settledSlot = betAccount.data.readBigUInt64LE(
      placed.route_kind === "unbound" ? 176 : 288);
    const retentionSlot = settledSlot + RETENTION;
    if (settledSlot === 0n || settledSlot < BigInt(placed.finalized_slot ?? "0")) {
      fail("terminal PlayBet settlement slot is inconsistent");
    }
    if (slots.some((slot) => slot < retentionSlot)) {
      notReady("terminal PlayBet is before retention deadline");
    }
    if (!sponsorAccount || !sponsorAccount.owner.equals(new PublicKey("11111111111111111111111111111111")) ||
        sponsorAccount.executable || sponsorAccount.data.length !== 0) {
      fail("sponsor wallet account is not a plain System account");
    }
    const [latest, fees, heights] = await Promise.all([
      Promise.all(rpcs.map((rpc) => rpc.getLatestBlockhashAndContext("finalized"))),
      Promise.all(rpcs.map((rpc) => rpc.getFeeForMessage(tx.compileMessage(), "finalized"))),
      Promise.all(rpcs.map((rpc) => rpc.getBlockHeight("finalized"))),
    ]);
    const latestSlots = latest.map((value) => safe(value.context.slot, "blockhash slot"));
    const checkedHeights = heights.map((value) => safe(value, "height"));
    // A finalized hash can advance while the caller builds the message and
    // this quote reads both RPCs. No reservation exists yet, so this is an
    // ordinary retry condition rather than a journal halt.
    if (latest.some((value) => value.value.blockhash !== tx.recentBlockhash)) {
      notReady("finalized blockhash advanced before the close quote");
    }
    if (latest.some((value, index) => latestSlots[index]! < slots[index]!) ||
        latestSlots[0]! > latestSlots[1]! + 2n ||
        latestSlots[1]! > latestSlots[0]! + 2n ||
        checkedHeights[0]! > checkedHeights[1]! + 2n ||
        checkedHeights[1]! > checkedHeights[0]! + 2n ||
        latest[0].value.lastValidBlockHeight !== latest[1].value.lastValidBlockHeight ||
        fees.some((value) => value.value === null) ||
        fees[0].value !== fees[1].value ||
        fees.some((value, index) => safe(value.context.slot, "fee slot") < slots[index]!) ||
        checkedHeights.some((value) => value + 20n >
          BigInt(latest[0].value.lastValidBlockHeight))) {
      fail("exact close fee, blockhash, or validity window differs");
    }
    const fee = safe(fees[0].value!, "close fee");
    if (fee === 0n) fail("close fee must be positive");
    // The floor is observed on both finalized RPCs before any signer sees
    // this reserved close. A later processed quote slot is not a safe floor.
    const deploymentSlot = Buffer.from(snapshots[0].value[1]!.data)
      .readBigUInt64LE(4);
    const floor = await pairedFinalizedFloor(rpcs, slots[0]!, checkedHeights[0]!,
      deploymentSlot + 1n, false);
    if (floor.finalizedFloorBlockHeight >=
        BigInt(latest[0].value.lastValidBlockHeight)) {
      fail("finalized close floor reached blockhash expiry");
    }
    await genesis(ledger, rpcs);
    return ledger.reserveCloseFee({ placementKey, message,
      lastValidBlockHeight: BigInt(latest[0].value.lastValidBlockHeight),
      observedSlot: slots[0]!, observedBlockHeight: checkedHeights[0]!,
      observedSponsorBalanceLamports: safe(sponsorAccount.lamports, "sponsor balance"),
      maximumFeeLamports: fee, retentionSlot,
      playBetDataSha256: hash(betAccount.data), ...floor }, nowMs);
  } catch (error) {
    if (error instanceof V4CloseNotReadyError) throw error;
    if (error instanceof Error && /V4 sponsor close (fee permanent budget reached|wallet reserve would be breached)/.test(error.message)) {
      throw new V4CloseNotReadyError("V4 close proof: sponsor close budget is unavailable");
    }
    ledger.halt("V4 close quote failed or providers disagreed; review before new sponsorship");
    if (error instanceof V4CloseProofError) throw error;
    throw new V4CloseProofError("V4 close proof: quote unavailable or journal rejected it");
  }
}

type CloseJournalRow = { close_key: string; placement_key: string; status: string;
  signed_transaction: Uint8Array | null; signed_sha256: string | null;
  signature_hex: string | null; message_sha256: string;
  maximum_fee: string; retention_slot: string; observed_slot: string;
  last_valid_block_height: string; play_bet_data_sha256: string };
function checkedReceipt(value: VersionedTransactionResponse, tx: Transaction,
  row: CloseJournalRow, placed: Placement, signature: string) {
  const meta = value.meta;
  if (!meta || !Number.isSafeInteger(value.slot) || value.slot < 1 ||
      BigInt(value.slot) < BigInt(row.observed_slot) ||
      value.version !== undefined && value.version !== "legacy" ||
      value.transaction.signatures.length !== 1 ||
      value.transaction.signatures[0] !== signature ||
      !Buffer.from(value.transaction.message.serialize()).equals(tx.serializeMessage()) ||
      !decodeB58(value.transaction.signatures[0]).equals(tx.signatures[0]!.signature!) ||
      (meta.loadedAddresses?.writable.length ?? 0) !== 0 ||
      (meta.loadedAddresses?.readonly.length ?? 0) !== 0) {
    fail("finalized close differs from saved signed transaction");
  }
  const keys = tx.compileMessage().accountKeys;
  if (meta.preBalances.length !== keys.length || meta.postBalances.length !== keys.length ||
      keys[0]?.toBase58() !== tx.feePayer?.toBase58()) {
    fail("finalized close balance vector differs from signed message");
  }
  const betIndex = keys.findIndex((account) => account.toBase58() === placed.play_bet_address);
  if (betIndex < 0 || betIndex === 0) fail("saved PlayBet is absent from close message");
  const sponsorPre = safe(meta.preBalances[0], "sponsor pre balance");
  const sponsorPost = safe(meta.postBalances[0], "sponsor post balance");
  const betPre = safe(meta.preBalances[betIndex], "PlayBet pre balance");
  const betPost = safe(meta.postBalances[betIndex], "PlayBet post balance");
  const fee = safe(meta.fee, "close fee");
  const rent = BigInt(placed.actual_bet_rent!);
  const succeeded = meta.err === null;
  if (fee === 0n || fee > BigInt(row.maximum_fee) || betPre !== rent ||
      (succeeded && (BigInt(value.slot) < BigInt(row.retention_slot) ||
        betPost !== 0n || sponsorPost - sponsorPre !== rent - fee)) ||
      (!succeeded && (betPost !== betPre || sponsorPre - sponsorPost !== fee))) {
    fail("finalized close fee, rent, or sponsor delta differs from reservation");
  }
  return { slot: BigInt(value.slot), fee, sponsorPre, sponsorPost, succeeded };
}

/** Reconcile a saved signed close. Pruned or ambiguous history never releases
 * fee budget or PlayBet float. Both providers must prove the same finalized
 * receipt, deployment pin, and resulting account state. */
export async function reconcileV4SponsorClose(ledger: V4SponsorLedger, closeKey: string,
  primary: V4CloseRpc, audit: V4CloseRpc,
  network: "devnet" | "localnet", nowMs = Date.now()): Promise<V4CloseReceiptResult> {
  const row = ledger.db.prepare("SELECT * FROM v4_sponsor_close_intents WHERE close_key = ?")
    .get(closeKey) as CloseJournalRow | undefined;
  if (!row || row.close_key !== closeKey) fail("close journal attempt is missing");
  if (row.status === "reserved_unsigned") {
    ledger.halt("unsigned V4 close after restart needs exhaustive archival reconciliation");
    fail("unsigned close has no persisted signature");
  }
  if (row.status !== "signed") fail("close journal attempt is not pending signed");
  try {
    independent(ledger, primary, audit, network);
    const rpcs = [primary, audit] as const;
    const placed = placement(ledger, row.placement_key);
    if (!row.signed_transaction || !row.signature_hex ||
        hash(row.signed_transaction) !== row.signed_sha256) fail("saved close bytes are missing or altered");
    const tx = Transaction.from(Buffer.from(row.signed_transaction));
    checkedMessage(tx.serializeMessage(), ledger, placed);
    if (!tx.verifySignatures() || tx.signatures.length !== 1 ||
        tx.signatures[0]?.signature?.toString("hex") !== row.signature_hex ||
        hash(tx.serializeMessage()) !== row.message_sha256 ||
        !tx.serialize({ requireAllSignatures: true }).equals(Buffer.from(row.signed_transaction))) {
      fail("saved close signature, message, or bytes differ");
    }
    const signature = b58(tx.signatures[0]!.signature!);
    await genesis(ledger, rpcs);
    const [receipts, statuses] = await Promise.all([
      Promise.all(rpcs.map((rpc) => rpc.getTransaction(signature,
        { commitment: "finalized", maxSupportedTransactionVersion: 0 }))),
      Promise.all(rpcs.map((rpc) => rpc.getSignatureStatuses([signature],
        { searchTransactionHistory: true }))),
    ]);
    if (receipts.every((receipt) => receipt === null) &&
        statuses.every((status) => status.value.length === 1 && status.value[0] === null)) {
      const heights = await Promise.all(rpcs.map((rpc) => rpc.getBlockHeight("finalized")));
      if (heights.every((height) => safe(height, "height") <= BigInt(row.last_valid_block_height))) {
        return { kind: "pending", signatureHex: row.signature_hex };
      }
      fail("close receipt absent after possible expiry or archival pruning");
    }
    if (!receipts[0] || !receipts[1]) fail("providers disagree on finalized close availability");
    const proof = receipts.map((receipt, index) => {
      const status = statuses[index];
      if (!status || safe(status.context.slot, "status slot") < BigInt(receipt!.slot) ||
          status.value.length !== 1 || status.value[0]?.confirmationStatus !== "finalized" ||
          status.value[0]?.slot !== receipt!.slot ||
          JSON.stringify(status.value[0]?.err) !== JSON.stringify(receipt!.meta?.err)) {
        fail("finalized close status and receipt disagree");
      }
      return checkedReceipt(receipt!, tx, row, placed, signature);
    });
    if (JSON.stringify(receipts[0].meta?.err) !== JSON.stringify(receipts[1].meta?.err) ||
        proof[0]!.slot !== proof[1]!.slot || proof[0]!.fee !== proof[1]!.fee ||
        proof[0]!.sponsorPre !== proof[1]!.sponsorPre ||
        proof[0]!.sponsorPost !== proof[1]!.sponsorPost) {
      fail("finalized close receipts disagree on result, fee, slot, or balance");
    }
    const program = key(ledger.identity.programId, "program");
    const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], LOADER);
    const bet = key(placed.play_bet_address, "PlayBet");
    const after = await Promise.all(rpcs.map((rpc) =>
      rpc.getMultipleAccountsInfoAndContext([program, programData, bet], "finalized")));
    after.forEach((snapshot) => {
      const atSlot = safe(snapshot.context.slot, "post-close slot");
      if (atSlot < proof[0]!.slot || snapshot.value.length !== 3) {
        fail("post-close account snapshot predates receipt");
      }
      checkProgram(snapshot.value[0] ?? null, snapshot.value[1] ?? null,
        programData, ledger, proof[0]!.slot);
      if (proof[0]!.succeeded ? snapshot.value[2] !== null :
          !snapshot.value[2] || !snapshot.value[2]!.owner.equals(program) ||
          hash(snapshot.value[2]!.data) !== row.play_bet_data_sha256) {
        fail("post-close PlayBet state differs from finalized result");
      }
    });
    if (after[0].value.some((value, index) =>
      !sameAccount(value ?? null, after[1].value[index] ?? null))) {
      fail("post-close providers disagree on account state");
    }
    await genesis(ledger, rpcs);
    if (proof[0]!.succeeded) {
      const success: V4SponsorFinalizedClose = {
        closeSignatureHex: row.signature_hex, finalizedSlot: proof[0]!.slot,
        retentionSlot: BigInt(row.retention_slot), terminal: true,
        rentPayer: ledger.identity.sponsor, playBetAddress: placed.play_bet_address,
        sponsorPreLamports: proof[0]!.sponsorPre,
        sponsorPostLamports: proof[0]!.sponsorPost,
        closeFeeLamports: proof[0]!.fee,
        rentReturnedLamports: BigInt(placed.actual_bet_rent!),
      };
      ledger.recordFinalizedClose(closeKey, success, nowMs);
    } else {
      const failure: V4SponsorFinalizedCloseFailure = {
        closeSignatureHex: row.signature_hex, finalizedSlot: proof[0]!.slot,
        sponsorPreLamports: proof[0]!.sponsorPre,
        sponsorPostLamports: proof[0]!.sponsorPost,
        closeFeeLamports: proof[0]!.fee,
      };
      ledger.recordFinalizedCloseFailure(closeKey, failure, nowMs);
    }
    return { kind: proof[0]!.succeeded ? "finalized_success" : "finalized_failure",
      signatureHex: row.signature_hex, feeLamports: proof[0]!.fee,
      finalizedSlot: proof[0]!.slot };
  } catch (error) {
    ledger.halt("V4 sponsor finalized close is ambiguous; manual reconciliation required");
    if (error instanceof V4CloseProofError) throw error;
    throw new V4CloseProofError("V4 close proof: RPC or journal evidence unavailable");
  }
}
