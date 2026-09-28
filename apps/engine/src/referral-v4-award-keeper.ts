import { createHash } from "node:crypto";
import { PublicKey, TransactionInstruction, type AccountInfo, type Connection }
  from "@solana/web3.js";
import { REVIEW_CANDIDATE_V4_IDL_SHA256 }
  from "./referral-v4-deployment-gate.ts";

type Rpc = Pick<Connection, "getMultipleAccountsInfoAndContext" | "getProgramAccounts">;
type Account = AccountInfo<Buffer> | null;
const U64_MAX = (1n << 64n) - 1n;
const ZERO = PublicKey.default;
const BPS = 10_000n;
const FINALITY_DELAY = 32n;
const ESCROW_BYTES = 318;
const EPOCH_BYTES = 204;
const OWNER_BYTES = 202;
const disc = (scope: "global" | "account", name: string) => createHash("sha256")
  .update(`${scope}:${name}`).digest().subarray(0, 8);
const key = (data: Buffer, offset: number) => new PublicKey(data.subarray(offset, offset + 32));
const u64 = (data: Buffer, offset: number) => data.readBigUInt64LE(offset);
const u128 = (data: Buffer, offset: number) => u64(data, offset) + (u64(data, offset + 8) << 64n);
const decimal = (value: bigint) => {
  if (value < 0n || value > U64_MAX) throw new Error("V4 award keeper value exceeds u64");
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(value);
  return bytes;
};
const wide = (value: bigint) => Buffer.concat([
  decimal(value & U64_MAX), decimal(value >> 64n),
]);
const minimum = (...values: bigint[]) => values.reduce((a, b) => a < b ? a : b);
const pda = (program: PublicKey, seed: string, ...parts: Buffer[]) =>
  PublicKey.findProgramAddressSync([Buffer.from(seed), ...parts], program);

const ABI = [
  ["publish_referral_epoch_v4", ["escrow", "epoch"], [true, true],
    [["index", "u64"], ["expected_pool", "u64"]]],
  ["finalize_owner_award_v4", ["escrow", "epoch", "owner_volume"],
    [true, true, true], []],
  ["claim_owner_award_v4", ["escrow", "epoch", "owner_volume", "referrer"],
    [true, false, true, true], []],
  ["release_unallocated_epoch_v4", ["escrow", "epoch"], [true, true], []],
] as const;

export function assertV4AwardKeeperAbi(idlBytes: Uint8Array, program: PublicKey): void {
  if (createHash("sha256").update(idlBytes).digest("hex") !==
      REVIEW_CANDIDATE_V4_IDL_SHA256) {
    throw new Error("V4 award keeper IDL differs from the pinned candidate");
  }
  let idl: { address?: string; instructions?: Array<{
    name: string; discriminator: number[];
    accounts: Array<{ name: string; writable?: boolean; signer?: boolean }>;
    args: Array<{ name: string; type: unknown }>;
  }> };
  try { idl = JSON.parse(Buffer.from(idlBytes).toString("utf8")); }
  catch { throw new Error("V4 award keeper IDL is invalid JSON"); }
  if (idl.address !== program.toBase58() || !Array.isArray(idl.instructions)) {
    throw new Error("V4 award keeper IDL program differs");
  }
  for (const [name, accountNames, writable, args] of ABI) {
    const matches = idl.instructions.filter((item) => item.name === name);
    const ix = matches[0];
    if (matches.length !== 1 ||
        !Buffer.from(ix.discriminator ?? []).equals(disc("global", name)) ||
        JSON.stringify(ix.accounts?.map((item) =>
          [item.name, !!item.writable, !!item.signer])) !==
          JSON.stringify(accountNames.map((account, index) =>
            [account, writable[index], false])) ||
        JSON.stringify(ix.args?.map((item) => [item.name, item.type])) !==
          JSON.stringify(args)) {
      throw new Error(`V4 award keeper ABI differs: ${name}`);
    }
  }
}

export type V4AwardAction = Readonly<{
  kind: "publish" | "finalize" | "claim" | "release";
  epochIndex: bigint;
  owner?: PublicKey;
  referrer?: PublicKey;
  expectedPool?: bigint;
  instruction: TransactionInstruction;
}>;

function anchored(account: Account, program: PublicKey, name: string,
  bytes: number): Buffer {
  if (!account || account.executable || !account.owner.equals(program) ||
      account.data.length !== bytes ||
      !account.data.subarray(0, 8).equals(disc("account", name))) {
    throw new Error(`V4 award keeper ${name} account is invalid`);
  }
  return account.data;
}
function sameAccount(a: Account, b: Account): boolean {
  return a === null ? b === null : Boolean(b &&
    a.owner.equals(b.owner) && a.executable === b.executable &&
    a.lamports === b.lamports && a.data.equals(b.data));
}
function checkedSlot(value: number, floor: number): void {
  if (!Number.isSafeInteger(value) || value < floor) {
    throw new Error("V4 award keeper finalized context is stale");
  }
}

/** Read-only one-epoch planner. The caller must independently verify the exact
 * deployed ProgramData on both RPCs before using an instruction. No signer or
 * send method is exposed, and every amount and recipient comes from canonical
 * on-chain accounts. One instruction is prepared per pass. */
export class SourceOnlyV4AwardKeeper {
  readonly program: PublicKey;
  readonly escrow: PublicKey;
  private readonly providers: readonly [Rpc, Rpc];
  private readonly campaignIdHash: Buffer;
  private readonly policyHash: Buffer;

  constructor(input: {
    providers: readonly [Rpc, Rpc]; program: PublicKey;
    idlBytes: Uint8Array; campaignIdHash: Uint8Array;
    policyHash: Uint8Array;
  }) {
    assertV4AwardKeeperAbi(input.idlBytes, input.program);
    if (input.providers.length !== 2 || !input.providers[0] ||
        !input.providers[1] || input.providers[0] === input.providers[1] ||
        input.campaignIdHash.length !== 32 || input.policyHash.length !== 32) {
      throw new Error("V4 award keeper provider or campaign identity is invalid");
    }
    this.providers = input.providers;
    this.program = input.program;
    this.escrow = pda(input.program, "referral_escrow_v4",
      Buffer.from(input.campaignIdHash))[0];
    this.campaignIdHash = Buffer.from(input.campaignIdHash);
    this.policyHash = Buffer.from(input.policyHash);
  }

  private instruction(name: (typeof ABI)[number][0],
    keys: Array<[PublicKey, boolean]>, args: Buffer[] = []): TransactionInstruction {
    return new TransactionInstruction({ programId: this.program,
      keys: keys.map(([pubkey, isWritable]) => ({ pubkey, isWritable,
        isSigner: false })),
      data: Buffer.concat([disc("global", name), ...args]) });
  }

  async prepare(epochIndex: bigint, minContextSlot = 0): Promise<V4AwardAction | null> {
    if (epochIndex < 0n || epochIndex > U64_MAX ||
        !Number.isSafeInteger(minContextSlot) || minContextSlot < 0) {
      throw new Error("V4 award keeper epoch or context is invalid");
    }
    const [epoch, epochBump] = pda(this.program, "referral_epoch_v4",
      this.escrow.toBuffer(), decimal(epochIndex));
    const snapshots = await Promise.all(this.providers.map((rpc) =>
      rpc.getMultipleAccountsInfoAndContext([this.escrow, epoch], {
        commitment: "finalized", minContextSlot })));
    for (const snapshot of snapshots) {
      checkedSlot(snapshot.context.slot, minContextSlot);
      if (snapshot.value.length !== 2) {
        throw new Error("V4 award keeper campaign snapshot is incomplete");
      }
    }
    if (!sameAccount(snapshots[0].value[0], snapshots[1].value[0]) ||
        !sameAccount(snapshots[0].value[1], snapshots[1].value[1])) {
      throw new Error("V4 award keeper finalized providers disagree");
    }
    const escrowData = anchored(snapshots[0].value[0], this.program,
      "ReferralEscrowV4", ESCROW_BYTES);
    const vault = pda(this.program, "vault")[0];
    const escrowBump = pda(this.program, "referral_escrow_v4",
      this.campaignIdHash)[1];
    const phase = escrowData[316];
    const volumeBps = escrowData.readUInt16LE(184);
    const feeBps = escrowData.readUInt16LE(186);
    const maxEpochAward = u64(escrowData, 188);
    const minAward = u64(escrowData, 204);
    const ownerCap = u64(escrowData, 212);
    const maxOwners = u64(escrowData, 220);
    const obligations = [236, 244, 252, 260, 268, 276]
      .reduce((sum, offset) => sum + u64(escrowData, offset), 0n);
    if (!key(escrowData, 8).equals(vault) ||
        !escrowData.subarray(104, 136).equals(this.campaignIdHash) ||
        !escrowData.subarray(136, 168).equals(this.policyHash) ||
        escrowData[317] !== escrowBump ||
        phase > 3 || volumeBps === 0 || feeBps > 10_000 ||
        maxEpochAward === 0n || minAward === 0n || minAward > ownerCap ||
        ownerCap > maxEpochAward || maxOwners === 0n || maxOwners > 1_024n ||
        obligations !== u64(escrowData, 228) ||
        !Number.isSafeInteger(snapshots[0].value[0]!.lamports) ||
        BigInt(snapshots[0].value[0]!.lamports) <
          u64(escrowData, 236) + u64(escrowData, 244) +
          u64(escrowData, 252) + u64(escrowData, 260)) {
      throw new Error("V4 award keeper escrow policy or accounting differs");
    }
    if (!snapshots[0].value[1]) return null;
    const data = anchored(snapshots[0].value[1], this.program,
      "ReferralEpochV4", EPOCH_BYTES);
    const startsAt = u64(escrowData, 168);
    const length = u64(escrowData, 176);
    const end = startsAt + (epochIndex + 1n) * length - 1n;
    const ownerCount = u64(data, 96);
    const finalizedCount = u64(data, 104);
    const published = data[202] === 1;
    const released = data[112] === 1;
    const everWagered = data[201] === 1;
    const settled = u128(data, 80);
    const fees = u128(data, 113);
    const lockedMax = u64(data, 145);
    const pool = u64(data, 153);
    const remaining = u64(data, 161);
    const expectedPool = minimum(settled * BigInt(volumeBps) / BPS,
      fees * BigInt(feeBps) / BPS, maxEpochAward, lockedMax);
    const summary = createHash("sha256").update(Buffer.concat([
      Buffer.from("PARABOLA_REFERRAL_V4_SUMMARY_V1"), this.escrow.toBuffer(),
      decimal(epochIndex), decimal(end), this.policyHash,
      wide(settled), wide(fees), decimal(lockedMax), decimal(pool),
      decimal(ownerCount),
    ])).digest();
    if (length === 0n || end > U64_MAX ||
        !key(data, 8).equals(this.escrow) || u64(data, 40) !== epochIndex ||
        u64(data, 48) !== end || data[203] !== epochBump ||
        data[112] > 1 || data[201] > 1 || data[202] > 1 ||
        ownerCount > maxOwners || finalizedCount > ownerCount ||
        settled > U64_MAX || lockedMax > maxEpochAward ||
        lockedMax !== minimum(u128(data, 129), maxEpochAward) ||
        (!everWagered && ownerCount !== 0n) ||
        (everWagered && ownerCount === 0n) ||
        (!published && phase === 3) ||
        (published && (pool !== expectedPool || remaining > pool ||
          !data.subarray(169, 201).equals(summary))) ||
        (!published && (pool !== 0n || remaining !== 0n ||
          finalizedCount !== 0n || released))) {
      throw new Error("V4 award keeper epoch identity or accounting differs");
    }
    if (!everWagered) return null;
    const floor = Math.max(minContextSlot, snapshots[0].context.slot,
      snapshots[1].context.slot);
    const scans = await Promise.all(this.providers.map((rpc) =>
      rpc.getProgramAccounts(this.program, { commitment: "finalized",
        withContext: true, minContextSlot: floor,
        filters: [{ dataSize: OWNER_BYTES },
          { memcmp: { offset: 40, bytes: epoch.toBase58() } }] })));
    for (const scan of scans) checkedSlot(scan.context.slot, floor);
    const sorted = scans.map((scan) => [...scan.value].sort((a, b) =>
      a.pubkey.toBase58().localeCompare(b.pubkey.toBase58())));
    if (sorted.some((rows) => rows.length !== Number(ownerCount)) ||
        sorted.some((rows) => rows.some((row, index) => index > 0 &&
          row.pubkey.equals(rows[index - 1].pubkey))) ||
        sorted[0].some((row, index) =>
          !row.pubkey.equals(sorted[1][index].pubkey) ||
          !sameAccount(row.account, sorted[1][index].account))) {
      throw new Error("V4 award keeper owner scans disagree or are incomplete");
    }
    let sumPending = 0n;
    let sumSettled = 0n;
    let sumFees = 0n;
    let sumOpen = 0n;
    let sumAwards = 0n;
    let countedFinal = 0n;
    let firstPayable: { address: PublicKey; owner: PublicKey;
      referrer: PublicKey } | null = null;
    let firstOpen: { address: PublicKey; owner: PublicKey } | null = null;
    for (const row of sorted[0]) {
      const ownerData = anchored(row.account, this.program,
        "OwnerEpochVolumeV4", OWNER_BYTES);
      const owner = key(ownerData, 72);
      const referrer = key(ownerData, 104);
      const expected = pda(this.program, "referral_owner_epoch_v4",
        this.escrow.toBuffer(), decimal(epochIndex), owner.toBuffer());
      const status = ownerData[200];
      const ownerPending = u128(ownerData, 136);
      const ownerSettled = u128(ownerData, 152);
      const ownerFees = u128(ownerData, 168);
      const ownerOpen = u64(ownerData, 184);
      const award = u64(ownerData, 192);
      if (!row.pubkey.equals(expected[0]) || ownerData[201] !== expected[1] ||
          !key(ownerData, 8).equals(this.escrow) ||
          !key(ownerData, 40).equals(epoch) ||
          owner.equals(ZERO) || referrer.equals(ZERO) ||
          referrer.equals(owner) || status > 3 ||
          ownerPending + ownerSettled > U64_MAX ||
          (status !== 0 && (ownerPending !== 0n || ownerOpen !== 0n))) {
        throw new Error("V4 award keeper owner identity or counters differ");
      }
      const raw = settled === 0n ? 0n : pool * ownerSettled / settled;
      const ownerFeeCap = ownerFees * BigInt(feeBps) / BPS;
      const clipped = minimum(raw, ownerFeeCap, ownerCap);
      const expectedAward = clipped < minAward ? 0n : clipped;
      if (status === 0 ? award !== 0n :
          award !== expectedAward || (status === 1) !== (award === 0n)) {
        throw new Error("V4 award keeper owner award differs from contract formula");
      }
      if (status !== 0) { countedFinal += 1n; sumAwards += award; }
      if (status === 2 && !firstPayable) firstPayable = {
        address: row.pubkey, owner, referrer };
      if (status === 0 && !firstOpen) firstOpen = { address: row.pubkey, owner };
      sumPending += ownerPending;
      sumSettled += ownerSettled;
      sumFees += ownerFees;
      sumOpen += ownerOpen;
    }
    if (sumPending !== u128(data, 64) || sumSettled !== settled ||
        sumFees !== fees || sumOpen !== u64(data, 56) ||
        countedFinal !== finalizedCount || sumAwards > pool ||
        (!released && published && remaining + sumAwards !== pool) ||
        (released && remaining !== 0n)) {
      throw new Error("V4 award keeper aggregate does not match canonical owners");
    }
    if (!published) {
      const now = BigInt(Math.min(scans[0].context.slot, scans[1].context.slot));
      if ((phase !== 1 && phase !== 2) || sumOpen !== 0n ||
          sumPending !== 0n || now <= end + FINALITY_DELAY) return null;
      return { kind: "publish", epochIndex, expectedPool,
        instruction: this.instruction("publish_referral_epoch_v4",
          [[this.escrow, true], [epoch, true]],
          [decimal(epochIndex), decimal(expectedPool)]) };
    }
    if (firstPayable) return { kind: "claim", epochIndex,
      owner: firstPayable.owner, referrer: firstPayable.referrer,
      instruction: this.instruction("claim_owner_award_v4",
        [[this.escrow, true], [epoch, false], [firstPayable.address, true],
          [firstPayable.referrer, true]]) };
    if (firstOpen) return { kind: "finalize", epochIndex,
      owner: firstOpen.owner,
      instruction: this.instruction("finalize_owner_award_v4",
        [[this.escrow, true], [epoch, true], [firstOpen.address, true]]) };
    if (!released && finalizedCount === ownerCount) return {
      kind: "release", epochIndex,
      instruction: this.instruction("release_unallocated_epoch_v4",
        [[this.escrow, true], [epoch, true]]) };
    return null;
  }
}
