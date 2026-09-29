import { createHash } from "node:crypto";
import { Connection, PublicKey, Transaction,
  type VersionedTransactionResponse } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH } from "./cluster.ts";
import { assertIndependentReferralRpc } from "./referral-campaign-chain.ts";
import { base58 } from "./referral-v4-sponsor-absence.ts";
import { V4SponsorLedger } from "./referral-v4-sponsor-ledger.ts";
import { requireV4SponsorExclusive, type V4SponsorWorkerLock }
  from "./referral-v4-sponsor-worker-lock.ts";

/** Source-only finalized receipt gate. No signer or transport is imported. */
export type V4CashoutReceiptRpc = Pick<Connection, "getGenesisHash" |
  "getTransaction" | "getSignatureStatuses" | "getBlockHeight" |
  "getMultipleAccountsInfoAndContext"> & { readonly rpcEndpoint: string };
export type V4CashoutReceiptResult = Readonly<
  | { kind: "pending"; signatureHex: string }
  | { kind: "finalized_success" | "finalized_failure";
      signatureHex: string; finalizedSlot: bigint; feeLamports: bigint }
>;
export class V4CashoutProofError extends Error {}
function fail(reason: string): never {
  throw new V4CashoutProofError(`V4 cashout proof: ${reason}`);
}
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const safe = (value: number | null | undefined, label: string): bigint => {
  if (value === null || value === undefined ||
      !Number.isSafeInteger(value) || value < 0) fail(`${label} is not exact`);
  return BigInt(value as number);
};
type SavedCashout = { cashout_key: string; status: string;
  signed_transaction: Uint8Array | null; signed_sha256: string | null;
  signature_hex: string | null; message_sha256: string;
  maximum_fee: string; observed_slot: string; last_valid_block_height: string };

function checkedReceipt(value: VersionedTransactionResponse,
  transaction: Transaction, saved: SavedCashout, signature: string) {
  if (!value.meta) fail("finalized receipt has no metadata");
  const meta = value.meta;
  const message = transaction.compileMessage();
  if (safe(value.slot, "receipt slot") < BigInt(saved.observed_slot) ||
      (value.version !== undefined && value.version !== "legacy") ||
      value.transaction.signatures.length !== 2 ||
      value.transaction.signatures[0] !== signature ||
      value.transaction.signatures[1] !== base58(transaction.signatures[1]!.signature!) ||
      !Buffer.from(value.transaction.message.serialize()).equals(transaction.serializeMessage()) ||
      (meta.loadedAddresses?.writable.length ?? 0) !== 0 ||
      (meta.loadedAddresses?.readonly.length ?? 0) !== 0 ||
      meta.preBalances.length !== message.accountKeys.length ||
      meta.postBalances.length !== message.accountKeys.length ||
      !message.accountKeys[0]?.equals(transaction.feePayer!)) {
    fail("finalized receipt differs from saved signed cashout");
  }
  const fee = safe(meta.fee, "cashout fee");
  const pre = safe(meta.preBalances[0], "sponsor pre balance");
  const post = safe(meta.postBalances[0], "sponsor post balance");
  if (fee === 0n || fee > BigInt(saved.maximum_fee) || pre - post !== fee) {
    fail("sponsor fee or balance differs from reserved cashout");
  }
  return { slot: BigInt(value.slot), fee, pre, post,
    success: meta.err === null, error: JSON.stringify(meta.err) };
}

/** Only agreeing finalized receipts may release a signed fee reservation.
 * Missing history after expiry remains an operational halt, not an absence
 * proof; a separate checked archive scan is required to recover it. */
export async function reconcileV4SponsorCashout(ledger: V4SponsorLedger,
  cashoutKey: string, primary: V4CashoutReceiptRpc,
  audit: V4CashoutReceiptRpc, network: "devnet" | "localnet",
  nowMs = Date.now(), worker?: V4SponsorWorkerLock): Promise<V4CashoutReceiptResult> {
  requireV4SponsorExclusive(ledger, worker);
  const row = ledger.db.prepare("SELECT * FROM v4_sponsor_cashout_intents WHERE cashout_key=?")
    .get(cashoutKey) as SavedCashout | undefined;
  if (!row || row.cashout_key !== cashoutKey) fail("cashout attempt is missing");
  if (row.status === "reserved_unsigned") {
    ledger.halt("unsigned V4 cashout needs archival reconciliation");
    fail("unsigned cashout has no persisted sponsor signature");
  }
  if (row.status !== "signed") fail("cashout is not pending signed");
  try {
    const expectedNetwork = ledger.identity.genesisHash === DEVNET_GENESIS_HASH
      ? "devnet" : "localnet";
    if (network !== expectedNetwork || primary === audit) fail("cashout RPC network differs");
    assertIndependentReferralRpc(primary.rpcEndpoint, audit.rpcEndpoint, network);
    if (network === "devnet" &&
        (new URL(primary.rpcEndpoint).protocol !== "https:" ||
         new URL(audit.rpcEndpoint).protocol !== "https:")) {
      fail("cashout Devnet RPCs require HTTPS");
    }
    if (!row.signed_transaction || !row.signature_hex ||
        hash(row.signed_transaction) !== row.signed_sha256) {
      fail("signed cashout bytes are missing or altered");
    }
    const tx = Transaction.from(Buffer.from(row.signed_transaction));
    if (!tx.verifySignatures() || tx.signatures.length !== 2 ||
        tx.signatures[0]?.signature?.toString("hex") !== row.signature_hex ||
        hash(tx.serializeMessage()) !== row.message_sha256 ||
        !tx.serialize().equals(Buffer.from(row.signed_transaction))) {
      fail("saved cashout signature or message differs");
    }
    const signature = base58(tx.signatures[0]!.signature!);
    const rpcs = [primary, audit] as const;
    const genesis = await Promise.all(rpcs.map((rpc) => rpc.getGenesisHash()));
    if (genesis.some((value) => value !== ledger.identity.genesisHash)) {
      fail("cashout RPC genesis differs from journal");
    }
    const [receipts, statuses] = await Promise.all([
      Promise.all(rpcs.map((rpc) => rpc.getTransaction(signature,
        { commitment: "finalized", maxSupportedTransactionVersion: 0 }))),
      Promise.all(rpcs.map((rpc) => rpc.getSignatureStatuses([signature],
        { searchTransactionHistory: true }))),
    ]);
    // A click acknowledgement or early status poll can arrive before the
    // cashout finalizes. Agreeing nonfinal inclusion is pending evidence, not
    // a finalized receipt conflict. Keep the saved signature and full fee held;
    // only the existing two-provider finalized proof may book a result.
    const nonfinal = statuses.map((response) => response.value[0]);
    const matchingNonfinal = statuses.every((response, index) => {
      const status = nonfinal[index];
      return response.value.length === 1 && status != null &&
        Number.isSafeInteger(response.context.slot) &&
        Number.isSafeInteger(status.slot) &&
        BigInt(status.slot) >= BigInt(row.observed_slot) &&
        response.context.slot >= status.slot && status.err === null &&
        (status.confirmationStatus === "processed" ||
          status.confirmationStatus === "confirmed");
    }) && nonfinal[0]!.slot === nonfinal[1]!.slot &&
      nonfinal[0]!.confirmationStatus === nonfinal[1]!.confirmationStatus;
    if (receipts.every((value) => value === null) &&
        (statuses.every((value) => value.value.length === 1 && value.value[0] === null) ||
          matchingNonfinal)) {
      const heights = await Promise.all(rpcs.map((rpc) => rpc.getBlockHeight("finalized")));
      if (heights.every((value) => safe(value, "finalized height") <=
          BigInt(row.last_valid_block_height))) {
        return Object.freeze({ kind: "pending", signatureHex: row.signature_hex });
      }
      fail("cashout receipt is absent after possible expiry or pruning");
    }
    if (!receipts[0] || !receipts[1]) fail("RPCs disagree on cashout receipt availability");
    const proofs = receipts.map((receipt, index) => {
      const status = statuses[index];
      if (!status || safe(status.context.slot, "status slot") < BigInt(receipt!.slot) ||
          status.value.length !== 1 ||
          status.value[0]?.confirmationStatus !== "finalized" ||
          status.value[0]?.slot !== receipt!.slot ||
          JSON.stringify(status.value[0]?.err) !== JSON.stringify(receipt!.meta?.err)) {
        fail("cashout finalized status disagrees with receipt");
      }
      return checkedReceipt(receipt!, tx, row, signature);
    });
    if (proofs[0]!.slot !== proofs[1]!.slot ||
        proofs[0]!.fee !== proofs[1]!.fee || proofs[0]!.pre !== proofs[1]!.pre ||
        proofs[0]!.post !== proofs[1]!.post ||
        proofs[0]!.error !== proofs[1]!.error) {
      fail("cashout receipts disagree on result, slot, fee, or balance");
    }
    const program = new PublicKey(ledger.identity.programId);
    const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], LOADER);
    const code = await Promise.all(rpcs.map((rpc) =>
      rpc.getMultipleAccountsInfoAndContext([program, programData], "finalized")));
    code.forEach((snapshot) => {
      const slot = safe(snapshot.context.slot, "program snapshot slot");
      const [programInfo, dataInfo] = snapshot.value;
      if (slot < proofs[0]!.slot || snapshot.value.length !== 2 ||
          !programInfo || !programInfo.executable ||
          !programInfo.owner.equals(LOADER) || programInfo.data.length !== 36 ||
          programInfo.data.readUInt32LE(0) !== 2 ||
          !Buffer.from(programInfo.data).subarray(4).equals(programData.toBuffer()) ||
          !dataInfo || dataInfo.executable || !dataInfo.owner.equals(LOADER) ||
          dataInfo.data.length <= 45 || dataInfo.data.readUInt32LE(0) !== 3 ||
          dataInfo.data.readBigUInt64LE(4) > proofs[0]!.slot ||
          hash(dataInfo.data) !== ledger.identity.programDataSha256) {
        fail("cashout ProgramData pin differs at reconciliation");
      }
    });
    if (code[0].value.some((value, index) => {
      const other = code[1].value[index];
      return !value || !other || value.lamports !== other.lamports ||
        value.executable !== other.executable || !value.owner.equals(other.owner) ||
        !Buffer.from(value.data).equals(Buffer.from(other.data));
    })) fail("cashout RPCs disagree on ProgramData");
    const again = await Promise.all(rpcs.map((rpc) => rpc.getGenesisHash()));
    if (again.some((value) => value !== ledger.identity.genesisHash)) {
      fail("cashout RPC genesis changed during proof");
    }
    const proof = proofs[0]!;
    requireV4SponsorExclusive(ledger, worker);
    ledger.recordFinalizedCashout(cashoutKey, {
      signatureHex: row.signature_hex, finalizedSlot: proof.slot,
      sponsorPreLamports: proof.pre, sponsorPostLamports: proof.post,
      feeLamports: proof.fee, success: proof.success,
    }, nowMs);
    return Object.freeze({ kind: proof.success ? "finalized_success" : "finalized_failure",
      signatureHex: row.signature_hex, finalizedSlot: proof.slot, feeLamports: proof.fee });
  } catch (error) {
    ledger.halt("V4 sponsor finalized cashout is ambiguous; manual reconciliation required");
    if (error instanceof V4CashoutProofError) throw error;
    throw new V4CashoutProofError("V4 cashout proof: RPC or journal evidence unavailable");
  }
}
