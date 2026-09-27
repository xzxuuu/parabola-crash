import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { PublicKey, SystemProgram, Transaction,
  type Connection } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "./cluster.ts";
import { assertIndependentReferralRpc } from "./referral-campaign-chain.ts";
import type { V4SponsorCashoutAdmission, V4SponsorLedger }
  from "./referral-v4-sponsor-ledger.ts";
import { assertClaimedV4CashoutTicket,
  type ClaimedV4CashoutTicket } from "./referral-v4-cashout-ticket.ts";
import { requireV4SponsorExclusive, type V4SponsorWorkerLock }
  from "./referral-v4-sponsor-worker-lock.ts";

const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");

/** This handle can only be made after a two-RPC quote and a fresh ticket
 * claim. The local signer requires its exact in-process identity. */
export type PreparedV4CashoutFee = Readonly<{
  admission: V4SponsorCashoutAdmission;
  journalPath: string;
}>;
const prepared = new WeakMap<PreparedV4CashoutFee, string>();
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export type CertifiedV4CashoutClickBalance = Readonly<{
  lamports: bigint; contextSlot: bigint;
}>;
const balances = new WeakMap<CertifiedV4CashoutClickBalance, {
  ledger: V4SponsorLedger; certifiedAt: number }>();

export function assertFreshV4CashoutClickBalance(ledger: V4SponsorLedger,
  clickBalance: CertifiedV4CashoutClickBalance,
  worker?: V4SponsorWorkerLock): void {
  requireV4SponsorExclusive(ledger, worker);
  const certificate = balances.get(clickBalance);
  const age = certificate ? performance.now() - certificate.certifiedAt : Infinity;
  if (certificate?.ledger !== ledger || age < 0 || age > 2_000) {
    throw new Error("V4 cashout click balance certificate expired before send");
  }
}
type BalanceRpc = Pick<Connection, "getMultipleAccountsInfoAndContext"> & {
  readonly rpcEndpoint: string };

/** Re-read the sponsor wallet and deployed code in the same processed bank on
 * both providers after the click tip. This certificate supports a fast first
 * send; retries still require the full receipt-first review. */
export async function verifyV4CashoutClickBalance(ledger: V4SponsorLedger,
  rpcs: readonly [BalanceRpc, BalanceRpc], minimumSlot: bigint,
  worker?: V4SponsorWorkerLock): Promise<CertifiedV4CashoutClickBalance> {
  requireV4SponsorExclusive(ledger, worker);
  if (ledger.identity.genesisHash !== DEVNET_GENESIS_HASH ||
      rpcs[0] === rpcs[1] || minimumSlot < 1n ||
      minimumSlot > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("V4 cashout click balance requires canonical independent providers");
  }
  assertIndependentReferralRpc(rpcs[0].rpcEndpoint, rpcs[1].rpcEndpoint, "devnet");
  if (rpcs.some((rpc) => new URL(rpc.rpcEndpoint).protocol !== "https:")) {
    throw new Error("V4 cashout click balance requires HTTPS providers");
  }
  const sponsor = new PublicKey(ledger.identity.sponsor);
  const program = new PublicKey(ledger.identity.programId);
  const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], LOADER);
  let views: Awaited<ReturnType<BalanceRpc["getMultipleAccountsInfoAndContext"]>>[];
  try {
    views = await Promise.all(rpcs.map((rpc) =>
      rpc.getMultipleAccountsInfoAndContext([sponsor, program, programData], {
        commitment: "processed", minContextSlot: Number(minimumSlot),
      })));
  } catch {
    throw new Error("V4 cashout click balance providers are unavailable");
  }
  const slots = views.map((view) => view.context.slot);
  const accounts = views.map((view) => view.value[0] ?? null);
  if (slots.some((slot) => !Number.isSafeInteger(slot) ||
        BigInt(slot) < minimumSlot) ||
      Math.abs(slots[0]! - slots[1]!) > 2 ||
      views.some((view) => view.value.length !== 3) ||
      accounts.some((account) => !account || account.executable ||
        !account.owner.equals(SystemProgram.programId) ||
        account.data.length !== 0 ||
        !Number.isSafeInteger(account.lamports) || account.lamports < 0) ||
      accounts[0]!.lamports !== accounts[1]!.lamports) {
    throw new Error("V4 cashout click balance providers disagree");
  }
  for (const view of views) {
    const code = view.value[1];
    const data = view.value[2];
    if (!code?.executable || !code.owner.equals(LOADER) ||
        code.data.length !== 36 || code.data.readUInt32LE(0) !== 2 ||
        !Buffer.from(code.data).subarray(4).equals(programData.toBuffer()) ||
        !data || data.executable || !data.owner.equals(LOADER) ||
        data.data.length <= 45 || data.data.readUInt32LE(0) !== 3 ||
        data.data.readBigUInt64LE(4) === 0n ||
        data.data.readBigUInt64LE(4) > BigInt(view.context.slot) ||
        hash(data.data) !== ledger.identity.programDataSha256) {
      throw new Error("V4 cashout click ProgramData pin differs");
    }
  }
  if (views[0]!.value.slice(1).some((account, index) => {
    const other = views[1]!.value[index + 1];
    return !account || !other || account.lamports !== other.lamports ||
      account.executable !== other.executable ||
      !account.owner.equals(other.owner) ||
      !Buffer.from(account.data).equals(Buffer.from(other.data));
  })) {
    throw new Error("V4 cashout click ProgramData providers disagree");
  }
  const proof = Object.freeze({ lamports: BigInt(accounts[0]!.lamports),
    contextSlot: BigInt(Math.max(...slots)) });
  balances.set(proof, { ledger, certifiedAt: performance.now() });
  return proof;
}

export function reserveClaimedV4CashoutFee(ledger: V4SponsorLedger,
  placementKey: string, claim: ClaimedV4CashoutTicket,
  clickBalance: CertifiedV4CashoutClickBalance,
  nowMs = Date.now(), worker?: V4SponsorWorkerLock): PreparedV4CashoutFee {
  requireV4SponsorExclusive(ledger, worker);
  assertClaimedV4CashoutTicket(claim);
  if (!ledger.journalPath) throw new Error("V4 cashout requires a persistent sponsor journal");
  const quote = claim.quote;
  const balanceCertification = balances.get(clickBalance);
  if (balanceCertification?.ledger !== ledger ||
      clickBalance.contextSlot < quote.observedSlot) {
    throw new Error("V4 cashout click balance is not certified for this quote");
  }
  assertFreshV4CashoutClickBalance(ledger, clickBalance, worker);
  if (ledger.identity.genesisHash !== DEVNET_GENESIS_HASH ||
      ledger.identity.programId !== DEVNET_PROGRAM_ID ||
      ledger.identity.programDataSha256 !== quote.inspected.programDataSha256) {
    throw new Error("V4 cashout quote differs from sponsor journal deployment pin");
  }
  if (!Transaction.from(claim.delegateSignedBytes).serializeMessage()
    .equals(quote.inspected.message)) {
    throw new Error("V4 cashout claim differs from certified transaction");
  }
  const admission = ledger.reserveCashoutFee({ placementKey,
    delegateSignedTransaction: Buffer.from(claim.delegateSignedBytes),
    lastValidBlockHeight: quote.lastValidBlockHeight,
    observedSlot: quote.observedSlot,
    observedBlockHeight: quote.observedBlockHeight,
    observedSponsorBalanceLamports: clickBalance.lamports < quote.sponsorBalanceLamports
      ? clickBalance.lamports : quote.sponsorBalanceLamports,
    maximumFeeLamports: quote.networkFeeLamports,
    finalizedFloorSlot: quote.finalizedFloorSlot,
    finalizedFloorBlockHeight: quote.finalizedFloorBlockHeight,
    finalizedFloorBlockhash: quote.finalizedFloorBlockhash }, nowMs);
  if (admission.status !== "reserved_unsigned") {
    throw new Error("V4 cashout reservation is not freshly unsigned");
  }
  const result = Object.freeze({ admission, journalPath: ledger.journalPath });
  prepared.set(result, hash(claim.delegateSignedBytes));
  return result;
}

export function sponsorSignableV4Cashout(handle: PreparedV4CashoutFee,
  ledger: V4SponsorLedger): Buffer {
  if (!handle || !ledger.journalPath || handle.journalPath !== ledger.journalPath) {
    throw new Error("V4 cashout handle differs from sponsor journal");
  }
  const bytes = ledger.reservedCashoutDelegateTransaction(handle.admission.key);
  if (prepared.get(handle) !== hash(bytes)) {
    throw new Error("V4 cashout handle was not prepared from a certified claim");
  }
  return bytes;
}
