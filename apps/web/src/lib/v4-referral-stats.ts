import { PublicKey, type AccountInfo, type Connection } from "@solana/web3.js";
import type { V4DeploymentReview } from "./v4-game-activation.ts";

type Rpc = Pick<Connection, "getGenesisHash" | "getMultipleAccountsInfoAndContext" |
  "getProgramAccounts">;
type Account = AccountInfo<Buffer> | null;
type Epoch = Readonly<{ address: PublicKey; index: bigint; published: boolean;
  pool: bigint; settledVolume: bigint }>;

export type V4ReferralStats = Readonly<{
  escrow: PublicKey;
  referrer: PublicKey;
  phase: "funding" | "active" | "closing" | "closed";
  observedSlot: number;
  referredWallets: number;
  cohortRecords: number;
  epochs: number;
  settledVolume: bigint;
  pendingVolume: bigint;
  accruedFees: bigint;
  claimable: bigint;
  paid: bigint;
  pendingFinalizations: number;
  claimableAwards: number;
  paidAwards: number;
  payableAwards: readonly Readonly<{ address: PublicKey; epoch: PublicKey;
    owner: PublicKey; amount: bigint }> [];
}>;

const MAX_RECORDS = 2_048;
const MAX_U64 = (1n << 64n) - 1n;
const encoder = new TextEncoder();
const key = (data: Uint8Array, at: number) => new PublicKey(data.subarray(at, at + 32));
const u64 = (data: Uint8Array, at: number) =>
  new DataView(data.buffer, data.byteOffset + at, 8).getBigUint64(0, true);
const u128 = (data: Uint8Array, at: number) =>
  u64(data, at) + (u64(data, at + 8) << 64n);
const u16 = (data: Uint8Array, at: number) =>
  new DataView(data.buffer, data.byteOffset + at, 2).getUint16(0, true);
const same = (left: Uint8Array, right: Uint8Array) =>
  left.length === right.length && left.every((byte, index) => byte === right[index]);
const min = (...values: bigint[]) => values.reduce((a, b) => a < b ? a : b);

function fail(reason: string): never {
  throw new Error(`V4 referral activity: ${reason}`);
}
function u64Bytes(value: bigint): Uint8Array {
  if (value < 0n || value > MAX_U64) fail("epoch index is invalid");
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value, true);
  return bytes;
}
function pda(program: PublicKey, seed: string, ...parts: Uint8Array[]) {
  return PublicKey.findProgramAddressSync([encoder.encode(seed), ...parts], program);
}
async function checked(info: Account, program: PublicKey, name: string,
  length: number, bump: number): Promise<Uint8Array> {
  if (!info || info.executable || !info.owner.equals(program) ||
      info.data.length !== length || info.data[length - 1] !== bump) {
    fail(`${name} owner, size, or canonical bump differs`);
  }
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode(`account:${name}`));
  if (!same(info.data.subarray(0, 8), new Uint8Array(hash).subarray(0, 8))) {
    fail(`${name} discriminator differs`);
  }
  return info.data;
}

/** Finalized, bounded account scan. The permanent owner/epoch accounts are the
 * source of settled volume and awards; old off-chain invite activity is never
 * mixed into this result. An oversized scan fails instead of showing a partial
 * total. An RPC is still a trust dependency until independently indexed. */
export async function readV4ReferralStats(input: {
  connection: Rpc;
  deployment: V4DeploymentReview;
  referrer: PublicKey;
}): Promise<V4ReferralStats> {
  const { connection, deployment, referrer } = input;
  const { review } = deployment;
  const program = review.programId;
  if (referrer.equals(PublicKey.default) ||
      await connection.getGenesisHash() !== review.genesisHash) {
    fail("referrer or RPC network differs from reviewed deployment");
  }
  const [vault] = pda(program, "vault");
  const [escrow, escrowBump] = pda(program, "referral_escrow_v4",
    review.campaignIdHash);
  const scan = await connection.getProgramAccounts(program, {
    commitment: "finalized", withContext: true,
    filters: [{ dataSize: 202 },
      { memcmp: { offset: 104, bytes: referrer.toBase58() } }],
  });
  if (!Number.isSafeInteger(scan.context.slot) ||
      scan.context.slot < deployment.finalizedSlot ||
      scan.value.length > MAX_RECORDS ||
      new Set(scan.value.map((item) => item.pubkey.toBase58())).size !==
        scan.value.length) {
    fail("finalized scan is stale, duplicated, or exceeds the bounded view");
  }
  const escrowRead = await connection.getMultipleAccountsInfoAndContext(
    [escrow], { commitment: "finalized", minContextSlot: scan.context.slot });
  if (!Number.isSafeInteger(escrowRead.context.slot) ||
      escrowRead.context.slot < scan.context.slot ||
      escrowRead.value.length !== 1) fail("campaign snapshot regressed");
  const e = await checked(escrowRead.value[0], program, "ReferralEscrowV4",
    318, escrowBump);
  if (!key(e, 8).equals(vault) ||
      !same(e.subarray(104, 136), review.campaignIdHash) ||
      !same(e.subarray(136, 168), review.policyHash) || e[316] > 3) {
    fail("campaign identity or phase differs from release pins");
  }
  const phase = (["funding", "active", "closing", "closed"] as const)[e[316]];
  const startsAt = u64(e, 168);
  const epochLength = u64(e, 176);
  const volumeBps = u16(e, 184);
  const feeBps = u16(e, 186);
  const maxEpochAward = u64(e, 188);
  const minAward = u64(e, 204);
  const ownerCap = u64(e, 212);
  const maxOwners = u64(e, 220);
  const obligations = u64(e, 236) + u64(e, 244) + u64(e, 252) +
    u64(e, 260) + u64(e, 268) + u64(e, 276);
  if (epochLength === 0n || volumeBps === 0 || volumeBps > 10_000 ||
      feeBps > 10_000 || maxEpochAward === 0n || minAward === 0n ||
      minAward > ownerCap || ownerCap > maxEpochAward ||
      maxOwners === 0n || maxOwners > 1_024n ||
      obligations !== u64(e, 228)) {
    fail("campaign policy or accounting invariant differs");
  }

  const matched: Array<{ address: PublicKey; account: AccountInfo<Buffer> }> = [];
  const epochAddresses = new Map<string, PublicKey>();
  for (const item of scan.value) {
    if (!item.account.owner.equals(program) || item.account.executable ||
        item.account.data.length !== 202) fail("foreign V4 owner/epoch account");
    const data = item.account.data;
    if (!key(data, 104).equals(referrer)) fail("referrer scan returned another wallet");
    if (!key(data, 8).equals(escrow)) continue;
    matched.push({ address: item.pubkey, account: item.account });
    const epoch = key(data, 40);
    epochAddresses.set(epoch.toBase58(), epoch);
  }
  const epochMap = new Map<string, Epoch>();
  const addresses = [...epochAddresses.values()];
  for (let start = 0; start < addresses.length; start += 20) {
    const batch = addresses.slice(start, start + 20);
    const response = await connection.getMultipleAccountsInfoAndContext(batch,
      { commitment: "finalized", minContextSlot: scan.context.slot });
    if (!Number.isSafeInteger(response.context.slot) ||
        response.context.slot < scan.context.slot ||
        response.value.length !== batch.length) fail("epoch snapshot regressed");
    for (let index = 0; index < batch.length; index += 1) {
      const address = batch[index];
      const info = response.value[index];
      if (!info || !info.owner.equals(program) || info.executable ||
          info.data.length !== 204) fail("V4 epoch is missing or foreign");
      const epochIndex = u64(info.data, 40);
      const [canonical, bump] = pda(program, "referral_epoch_v4",
        escrow.toBytes(), u64Bytes(epochIndex));
      if (!canonical.equals(address)) fail("V4 epoch PDA differs");
      const data = await checked(info, program, "ReferralEpochV4", 204, bump);
      const endSlot = startsAt + (epochIndex + 1n) * epochLength - 1n;
      if (!key(data, 8).equals(escrow) || endSlot > MAX_U64 ||
          u64(data, 48) !== endSlot || data[201] !== 1 ||
          data[202] > 1 || u64(data, 96) > maxOwners) {
        fail("V4 epoch identity or counters differ");
      }
      epochMap.set(address.toBase58(), { address, index: epochIndex,
        published: data[202] === 1, pool: u64(data, 153),
        settledVolume: u128(data, 80) });
    }
  }

  let settledVolume = 0n;
  let pendingVolume = 0n;
  let accruedFees = 0n;
  let claimable = 0n;
  let paid = 0n;
  let pendingFinalizations = 0;
  let claimableAwards = 0;
  let paidAwards = 0;
  const payableAwards: Array<{ address: PublicKey; epoch: PublicKey;
    owner: PublicKey; amount: bigint }> = [];
  const owners = new Set<string>();
  for (const record of matched) {
    const epochAddress = key(record.account.data, 40);
    const epoch = epochMap.get(epochAddress.toBase58());
    if (!epoch) fail("V4 owner/epoch parent is missing");
    const owner = key(record.account.data, 72);
    const [canonical, bump] = pda(program, "referral_owner_epoch_v4",
      escrow.toBytes(), u64Bytes(epoch.index), owner.toBytes());
    if (!record.address.equals(canonical) || owner.equals(referrer)) {
      fail("V4 owner/epoch account PDA or self-referral differs");
    }
    const data = await checked(record.account, program,
      "OwnerEpochVolumeV4", 202, bump);
    const pending = u128(data, 136);
    const settled = u128(data, 152);
    const fees = u128(data, 168);
    const award = u64(data, 192);
    const status = data[200];
    if (!key(data, 8).equals(escrow) ||
        !key(data, 40).equals(epochAddress) ||
        !key(data, 104).equals(referrer) ||
        status > 3 || pending + settled > MAX_U64 ||
        (status < 2 && award !== 0n) ||
        (status >= 2 && (!epoch.published || award === 0n)) ||
        (status !== 0 && (pending !== 0n || u64(data, 184) !== 0n))) {
      fail("V4 owner/epoch identity or award status differs");
    }
    if (status !== 0) {
      const raw = epoch.settledVolume === 0n ? 0n :
        epoch.pool * settled / epoch.settledVolume;
      const ownerFee = fees * BigInt(feeBps) / 10_000n;
      const clipped = min(raw, ownerCap, ownerFee);
      const expected = clipped < minAward ? 0n : clipped;
      if (award !== expected || (status === 1) !== (expected === 0n)) {
        fail("V4 award differs from the published on-chain formula");
      }
    } else if (epoch.published) pendingFinalizations += 1;
    owners.add(owner.toBase58());
    pendingVolume += pending;
    settledVolume += settled;
    accruedFees += fees;
    if (status === 2) {
      claimable += award; claimableAwards += 1;
      payableAwards.push(Object.freeze({ address: record.address,
        epoch: epochAddress, owner, amount: award }));
    }
    if (status === 3) { paid += award; paidAwards += 1; }
  }
  if (claimable > u64(e, 260) || paid > u64(e, 268)) {
    fail("scanned awards exceed current campaign liabilities or paid total");
  }
  return Object.freeze({ escrow, referrer, phase, observedSlot: scan.context.slot,
    referredWallets: owners.size, cohortRecords: matched.length,
    epochs: epochMap.size, settledVolume, pendingVolume, accruedFees,
    claimable, paid, pendingFinalizations, claimableAwards, paidAwards,
    payableAwards: Object.freeze(payableAwards.sort((a, b) =>
      a.address.toBase58().localeCompare(b.address.toBase58()))) });
}
