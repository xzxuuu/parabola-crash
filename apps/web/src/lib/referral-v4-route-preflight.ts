import { PublicKey, SystemProgram, type Connection } from "@solana/web3.js";

/** Read-only candidate review. This module never issues VerifiedWagerRoutes or a transaction. */
type ReadConnection = Pick<Connection,
  "getGenesisHash" | "getMultipleAccountsInfoAndContext" | "getMinimumBalanceForRentExemption">;

export type V4RouteReview = Readonly<{
  programId: PublicKey;
  genesisHash: string;
  /** SHA-256 of the full finalized upgradeable-loader ProgramData account, not the ELF. */
  reviewedProgramDataSha256: string;
  /** SHA-256 of the exact raw deployment-specific candidate IDL bytes. */
  reviewedIdlSha256: string;
  idlBytes: Uint8Array;
  /** Reviewed campaign and terms hashes must be pinned independently of RPC state. */
  campaignIdHash: Uint8Array;
  policyHash: Uint8Array;
}>;

export type V4RouteSnapshot = Readonly<{
  kind: "source-only-v4-account-preflight";
  finalizedSlot: number;
  programId: string;
  programDataSha256: string;
  idlSha256: string;
  router: string;
  escrow: string;
  epoch: string;
  epochIndex: string;
  binding: string;
  referrer: string;
  ownerVolume: string;
  ownerVolumeExists: boolean;
  /** This is an account snapshot, not permission to submit or advertise V4 wagers. */
  placementBudgetLamports: string;
}>;

const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const SHA256 = /^[0-9a-f]{64}$/;
const U64_MAX = (1n << 64n) - 1n;
const utf8 = (value: string) => new TextEncoder().encode(value);

function fail(reason: string): never { throw new Error(`V4 wager preflight: ${reason}`); }
function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}
function key(data: Uint8Array, at: number): PublicKey { return new PublicKey(data.slice(at, at + 32)); }
function le64(data: Uint8Array, at: number): bigint {
  return new DataView(data.buffer, data.byteOffset + at, 8).getBigUint64(0, true);
}
function le128(data: Uint8Array, at: number): bigint { return le64(data, at) + (le64(data, at + 8) << 64n); }
function le16(data: Uint8Array, at: number): number {
  return new DataView(data.buffer, data.byteOffset + at, 2).getUint16(0, true);
}
function le32(data: Uint8Array, at: number): number {
  return new DataView(data.buffer, data.byteOffset + at, 4).getUint32(0, true);
}
function u64Bytes(value: bigint): Uint8Array {
  if (value < 0n || value > U64_MAX) fail("epoch index exceeds u64");
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value, true);
  return bytes;
}
async function sha256(bytes: Uint8Array): Promise<string> {
  const result = await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes));
  return Array.from(new Uint8Array(result), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
async function discriminator(kind: "account" | "global", name: string): Promise<Uint8Array> {
  const result = await crypto.subtle.digest("SHA-256", utf8(`${kind}:${name}`));
  return new Uint8Array(result).slice(0, 8);
}
function pda(program: PublicKey, seed: string, ...parts: Uint8Array[]): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([utf8(seed), ...parts], program);
}

type RawAccount = { owner: PublicKey; executable: boolean; data: Uint8Array; lamports: number } | null;
async function checkedAccount(info: RawAccount, program: PublicKey, name: string, size: number,
  expectedBump: number): Promise<Uint8Array> {
  if (!info || info.executable || !info.owner.equals(program) || info.data.length !== size ||
      !bytesEqual(info.data.slice(0, 8), await discriminator("account", name)) ||
      info.data[size - 1] !== expectedBump) {
    fail(`${name} account owner, discriminator, size, or PDA bump differs`);
  }
  return info.data;
}

type IdlField = { name: string; type: unknown };
type IdlInstruction = { name: string; discriminator: number[];
  accounts: Array<{ name: string; writable?: boolean; signer?: boolean; address?: string }>;
  args: IdlField[] };
type ReviewIdl = { address: string; metadata?: { name?: string };
  accounts: Array<{ name: string; discriminator: number[] }>;
  types: Array<{ name: string; type: { kind: string; fields: IdlField[] } }>;
  instructions: IdlInstruction[] };

function typeBytes(value: unknown): number {
  const widths: Record<string, number> = { pubkey: 32, u8: 1, bool: 1, u16: 2, u32: 4, u64: 8, u128: 16 };
  if (typeof value === "string" && widths[value]) return widths[value];
  if (value && typeof value === "object" && "array" in value && Array.isArray(value.array) &&
      value.array.length === 2 && Number.isSafeInteger(value.array[1]) && value.array[1] >= 0) {
    return typeBytes(value.array[0]) * value.array[1];
  }
  fail("candidate IDL has an unsupported fixed-account type");
}

const ACCOUNT_LAYOUTS: Record<string, [number, Record<string, number>]> = {
  Vault: [198, { admin: 8, operator: 40, fee_recipient: 72, next_seed_commitment: 104,
    next_round_id: 136, active_round_id: 144, total_shares: 152, unsettled_stakes: 160,
    reserved_payout: 168, operator_bond: 176, accrued_fees: 184, protocol_fee_bps: 192,
    active: 194, paused: 195, chain_requires_rotation: 196, bump: 197 }],
  ReferralRouterV4: [73, { vault: 8, active_campaign: 40, bump: 72 }],
  ReferralEscrowV4: [318, { vault: 8, admin: 40, promotion_funder: 72, campaign_id_hash: 104,
    policy_hash: 136, starts_at_slot: 168, epoch_length_slots: 176, volume_bps: 184,
    fee_allocation_bps: 186, max_epoch_award: 188, budget_cap: 196,
    min_award_lamports: 204, per_owner_epoch_cap: 212, max_owners_per_epoch: 220,
    total_funded: 228, available: 236, potential_locked: 244, epoch_pool_locked: 252,
    award_reserved: 260, total_paid: 268, total_withdrawn: 276, pending_bets: 284,
    unpublished_wager_epochs: 292, activated_slot: 300, closed_slot: 308, phase: 316, bump: 317 }],
  ReferralEpochV4: [204, { escrow: 8, index: 40, end_slot: 48, open_bets: 56,
    pending_stake: 64, settled_volume: 80, owner_count: 96, finalized_owner_count: 104,
    unallocated_released: 112, earned_fees: 113, gross_reserve: 129, locked_max: 145,
    pool: 153, remaining_pool: 161, summary_hash: 169, ever_wagered: 201,
    published: 202, bump: 203 }],
  ReferralBinding: [81, { owner: 8, referrer: 40, bound_at_slot: 72, bump: 80 }],
  OwnerEpochVolumeV4: [202, { escrow: 8, epoch: 40, owner: 72, referrer: 104,
    pending_stake: 136, settled_volume: 152, earned_fees: 168, open_bets: 184,
    award_amount: 192, status: 200, bump: 201 }],
};

async function verifyIdl(review: V4RouteReview): Promise<string> {
  const idlSha256 = review.reviewedIdlSha256.toLowerCase();
  const bytes = Uint8Array.from(review.idlBytes);
  if (!SHA256.test(idlSha256) || bytes.length === 0 ||
      await sha256(bytes) !== idlSha256) fail("candidate IDL differs from reviewed raw-byte digest");
  let idl: ReviewIdl;
  try { idl = JSON.parse(new TextDecoder().decode(bytes)) as ReviewIdl; }
  catch { fail("candidate IDL is invalid JSON"); }
  if (idl.address !== review.programId.toBase58() || idl.metadata?.name !== "crash_bankroll" ||
      !Array.isArray(idl.accounts) || !Array.isArray(idl.types) || !Array.isArray(idl.instructions)) {
    fail("candidate IDL identity or structure differs");
  }
  for (const values of [idl.accounts, idl.types, idl.instructions]) {
    if (values.some((value) => typeof value?.name !== "string") ||
        new Set(values.map((value) => value.name)).size !== values.length) {
      fail("candidate IDL contains missing or repeated names");
    }
  }
  for (const [name, [size, offsets]] of Object.entries(ACCOUNT_LAYOUTS)) {
    const account = idl.accounts.find((item) => item.name === name);
    const layout = idl.types.find((item) => item.name === name)?.type;
    if (!account || layout?.kind !== "struct" || !Array.isArray(layout.fields) ||
        !bytesEqual(new Uint8Array(account.discriminator), await discriminator("account", name))) {
      fail(`candidate IDL ${name} account ABI differs`);
    }
    let at = 8;
    const actual: Record<string, number> = {};
    for (const field of layout.fields) {
      if (Object.hasOwn(actual, field.name)) fail(`candidate IDL ${name} has duplicate fields`);
      actual[field.name] = at;
      at += typeBytes(field.type);
    }
    if (at !== size || JSON.stringify(actual) !== JSON.stringify(offsets)) {
      fail(`candidate IDL ${name} layout differs from source decoder`);
    }
  }
  for (const [name, accounts, args] of [
    ["place_referral_bet_v4", "vault:w,round:w,router,escrow:w,epoch:w,binding,referrer,owner_volume:w,bet:w,player:ws,system_program", "nonce:u64,stake:u64,max_cashout_bps:u32"],
    ["place_referral_play_bet_v4", "vault:w,round:w,play:w,session:w,router,escrow:w,epoch:w,binding,referrer,owner_volume:w,play_bet_v4:w,delegate:s,sponsor:ws,system_program", "stake:u64,max_cashout_bps:u32"],
  ] as const) {
    const instruction = idl.instructions.find((item) => item.name === name);
    if (!instruction || !bytesEqual(new Uint8Array(instruction.discriminator), await discriminator("global", name)) ||
        instruction.accounts?.map((item) => {
          const flags = `${item.writable ? "w" : ""}${item.signer ? "s" : ""}`;
          return `${item.name}${flags ? `:${flags}` : ""}`;
        }).join(",") !== accounts ||
        instruction.accounts?.at(-1)?.address !== SystemProgram.programId.toBase58() ||
        instruction.args?.map((item) => `${item.name}:${item.type}`).join(",") !== args) {
      fail(`candidate IDL ${name} instruction ABI differs`);
    }
  }
  return idlSha256;
}

/**
 * Read a canonical, finalized V4 account snapshot. The returned data cannot
 * enable `referral-v4` in referral-wager-mode.ts: that private issuer does not
 * exist while routing, sponsor accounting, and release review are incomplete.
 */
export async function readFinalizedV4RoutePreflight(
  connection: ReadConnection, review: V4RouteReview, owner: PublicKey, stake: bigint,
): Promise<V4RouteSnapshot> {
  const programDataSha256 = review.reviewedProgramDataSha256.toLowerCase();
  const campaignPin = Uint8Array.from(review.campaignIdHash);
  const policyPin = Uint8Array.from(review.policyHash);
  if (!SHA256.test(programDataSha256) || !review.genesisHash ||
      review.programId.equals(PublicKey.default) || owner.equals(PublicKey.default) ||
      campaignPin.length !== 32 || policyPin.length !== 32 ||
      campaignPin.every((byte) => byte === 0) || policyPin.every((byte) => byte === 0) ||
      stake < 10_000_000n || stake > 10_000_000_000n) fail("review pin, identity, or stake is invalid");
  const idlSha256 = await verifyIdl(review);
  if (await connection.getGenesisHash() !== review.genesisHash) fail("RPC genesis differs from review");
  const program = review.programId;
  const [vaultAddress, vaultBump] = pda(program, "vault");
  const [routerAddress, routerBump] = pda(program, "referral_router_v4", vaultAddress.toBytes());
  const [bindingAddress, bindingBump] = pda(program, "referral_binding", owner.toBytes());
  const first = await connection.getMultipleAccountsInfoAndContext(
    [routerAddress, bindingAddress], "finalized");
  const firstRouter = Uint8Array.from(await checkedAccount(first.value[0], program, "ReferralRouterV4", 73, routerBump));
  const firstBinding = Uint8Array.from(await checkedAccount(first.value[1], program, "ReferralBinding", 81, bindingBump));
  const escrowAddress = key(firstRouter, 40);
  const referrerAddress = key(firstBinding, 40);
  if (!key(firstRouter, 8).equals(vaultAddress) || escrowAddress.equals(PublicKey.default) ||
      !key(firstBinding, 8).equals(owner) || referrerAddress.equals(owner) ||
      referrerAddress.equals(PublicKey.default)) fail("router or immutable binding identity differs");
  const second = await connection.getMultipleAccountsInfoAndContext(
    [escrowAddress], { commitment: "finalized", minContextSlot: first.context.slot });
  if (!Number.isSafeInteger(second.context.slot) || second.context.slot < first.context.slot) {
    fail("finalized campaign context regressed");
  }
  const escrowPrefix = second.value[0];
  if (!escrowPrefix || escrowPrefix.data.length !== 318) fail("active V4 escrow is missing");
  const startsAt = le64(escrowPrefix.data, 168);
  const epochLength = le64(escrowPrefix.data, 176);
  if (epochLength === 0n || startsAt > BigInt(second.context.slot)) fail("V4 campaign is not in a wager epoch");
  const epochIndex = (BigInt(second.context.slot) - startsAt) / epochLength;
  const [epochAddress, epochBump] = pda(program, "referral_epoch_v4", escrowAddress.toBytes(), u64Bytes(epochIndex));
  const [ownerVolumeAddress, ownerVolumeBump] = pda(program, "referral_owner_epoch_v4",
    escrowAddress.toBytes(), u64Bytes(epochIndex), owner.toBytes());
  const programDataAddress = PublicKey.findProgramAddressSync([program.toBytes()], LOADER)[0];
  const snapshot = await connection.getMultipleAccountsInfoAndContext([
    program, programDataAddress, vaultAddress, routerAddress, escrowAddress,
    epochAddress, bindingAddress, referrerAddress, ownerVolumeAddress,
  ], { commitment: "finalized", minContextSlot: second.context.slot });
  const [programInfo, programDataInfo, vaultInfo, routerInfo, escrowInfo,
    epochInfo, bindingInfo, referrerInfo, ownerVolumeInfo] = snapshot.value;
  const slot = snapshot.context.slot;
  if (!Number.isSafeInteger(slot) || slot < second.context.slot) fail("finalized account context is invalid");
  if (!programInfo || !programInfo.executable || !programInfo.owner.equals(LOADER) ||
      programInfo.data.length !== 36 || le32(programInfo.data, 0) !== 2 ||
      !bytesEqual(programInfo.data.slice(4, 36), programDataAddress.toBytes()) ||
      !programDataInfo || programDataInfo.executable || !programDataInfo.owner.equals(LOADER) ||
      programDataInfo.data.length <= 45 || le32(programDataInfo.data, 0) !== 3 ||
      le64(programDataInfo.data, 4) === 0n || le64(programDataInfo.data, 4) > BigInt(slot) ||
      (programDataInfo.data[12] !== 0 && programDataInfo.data[12] !== 1) ||
      await sha256(programDataInfo.data) !== programDataSha256) {
    fail("finalized program and full ProgramData do not match reviewed deployment");
  }
  const vault = await checkedAccount(vaultInfo, program, "Vault", 198, vaultBump);
  const router = await checkedAccount(routerInfo, program, "ReferralRouterV4", 73, routerBump);
  const escrowBump = pda(program, "referral_escrow_v4", escrowInfo?.data.slice(104, 136) ?? new Uint8Array(32))[1];
  const escrow = await checkedAccount(escrowInfo, program, "ReferralEscrowV4", 318, escrowBump);
  const epoch = await checkedAccount(epochInfo, program, "ReferralEpochV4", 204, epochBump);
  const binding = await checkedAccount(bindingInfo, program, "ReferralBinding", 81, bindingBump);
  if (!bytesEqual(firstRouter, router) || !bytesEqual(firstBinding, binding) ||
      !key(router, 8).equals(vaultAddress) || !key(router, 40).equals(escrowAddress) ||
      !key(escrow, 8).equals(vaultAddress) ||
      !pda(program, "referral_escrow_v4", escrow.slice(104, 136))[0].equals(escrowAddress) ||
      !key(escrow, 40).equals(key(vault, 8)) ||
      !key(escrow, 72).equals(key(vault, 72)) ||
      !key(epoch, 8).equals(escrowAddress) || !key(binding, 8).equals(owner) ||
      !key(binding, 40).equals(referrerAddress) ||
      [vaultAddress, routerAddress, escrowAddress, epochAddress, ownerVolumeAddress].some(
        (address) => address.equals(referrerAddress))) {
    fail("canonical V4 router, campaign, epoch, vault, or binding identity differs");
  }
  const boundAt = le64(binding, 72);
  const recipientRent = await connection.getMinimumBalanceForRentExemption(0, "finalized");
  if (boundAt === 0n || boundAt >= BigInt(slot) ||
      !referrerInfo || !referrerInfo.owner.equals(SystemProgram.programId) ||
      referrerInfo.executable || referrerInfo.data.length !== 0 ||
      !Number.isSafeInteger(recipientRent) || recipientRent <= 0 ||
      !Number.isSafeInteger(referrerInfo.lamports) || referrerInfo.lamports < recipientRent) {
    fail("binding is too recent or referrer is not a funded System wallet");
  }
  const campaignIdHash = escrow.slice(104, 136);
  const policyHash = escrow.slice(136, 168);
  if (campaignIdHash.every((byte) => byte === 0) || policyHash.every((byte) => byte === 0) ||
      !bytesEqual(campaignIdHash, campaignPin) || !bytesEqual(policyHash, policyPin) ||
      escrow[316] !== 1 || le64(escrow, 300) === 0n ||
      le64(escrow, 300) > BigInt(slot) || le64(escrow, 308) !== 0n ||
      startsAt !== le64(escrow, 168) || epochLength !== le64(escrow, 176) ||
      BigInt(slot) < startsAt || epochLength === 0n ||
      epochIndex !== (BigInt(slot) - startsAt) / epochLength) {
    fail("active campaign policy or finalized epoch changed");
  }
  const endSlot = startsAt + (epochIndex + 1n) * epochLength - 1n;
  const volumeBps = le16(escrow, 184);
  const feeBps = le16(escrow, 186);
  const maxAward = le64(escrow, 188);
  const budgetCap = le64(escrow, 196);
  const minAward = le64(escrow, 204);
  const ownerCap = le64(escrow, 212);
  const maxOwners = le64(escrow, 220);
  const totalFunded = le64(escrow, 228);
  const available = le64(escrow, 236);
  const potential = le64(escrow, 244);
  const epochPool = le64(escrow, 252);
  const awardReserved = le64(escrow, 260);
  const totalPaid = le64(escrow, 268);
  const totalWithdrawn = le64(escrow, 276);
  const grossReserve = le128(epoch, 129);
  const obligations = available + potential + epochPool + awardReserved;
  const escrowRent = await connection.getMinimumBalanceForRentExemption(318, "finalized");
  if (endSlot > U64_MAX || !key(epoch, 8).equals(escrowAddress) ||
      le64(epoch, 40) !== epochIndex || le64(epoch, 48) !== endSlot ||
      epoch[202] !== 0 || epoch[201] > 1 || epoch[112] !== 0 ||
      vault[195] !== 0 || vault[194] > 1 ||
      volumeBps === 0 || volumeBps > 10_000 || feeBps > 10_000 ||
      maxAward === 0n || maxAward > budgetCap || minAward < BigInt(recipientRent) ||
      minAward > ownerCap || ownerCap > maxAward ||
      maxOwners === 0n || maxOwners > 1_024n || totalFunded === 0n ||
      totalFunded > budgetCap ||
      obligations + totalPaid + totalWithdrawn !== totalFunded ||
      !Number.isSafeInteger(escrowInfo?.lamports) ||
      BigInt(escrowInfo!.lamports) < BigInt(escrowRent) + obligations ||
      le64(epoch, 145) !== (grossReserve < maxAward ? grossReserve : maxAward)) {
    fail("campaign, epoch, or escrow budget is ineligible");
  }
  let ownerVolumeExists = false;
  if (ownerVolumeInfo) {
    const ownerVolume = await checkedAccount(ownerVolumeInfo, program, "OwnerEpochVolumeV4", 202, ownerVolumeBump);
    if (!key(ownerVolume, 8).equals(escrowAddress) || !key(ownerVolume, 40).equals(epochAddress) ||
        !key(ownerVolume, 72).equals(owner) || !key(ownerVolume, 104).equals(referrerAddress) ||
        ownerVolume[200] !== 0 || le64(epoch, 96) === 0n || le64(epoch, 96) > maxOwners) {
      fail("owner V4 epoch account identity or status differs");
    }
    ownerVolumeExists = true;
  } else if (le64(epoch, 96) >= maxOwners) {
    fail("campaign owner cohort is full");
  }
  const reserve = (stake * BigInt(volumeBps) + 9_999n) / 10_000n;
  if (grossReserve + reserve > (1n << 128n) - 1n) fail("campaign reserve exceeds u128");
  const newLock = grossReserve + reserve < maxAward ? grossReserve + reserve : maxAward;
  const currentLock = grossReserve < maxAward ? grossReserve : maxAward;
  const needed = newLock - currentLock;
  if (available < needed ||
      le128(epoch, 80) + le128(epoch, 64) + stake > U64_MAX ||
      (ownerVolumeExists && ownerVolumeInfo &&
        le128(ownerVolumeInfo.data, 152) + le128(ownerVolumeInfo.data, 136) + stake > U64_MAX)) {
    fail("campaign has insufficient placement budget or volume headroom");
  }
  if (await connection.getGenesisHash() !== review.genesisHash) fail("RPC genesis changed during preflight");
  return { kind: "source-only-v4-account-preflight", finalizedSlot: slot,
    programId: program.toBase58(), programDataSha256, idlSha256,
    router: routerAddress.toBase58(), escrow: escrowAddress.toBase58(),
    epoch: epochAddress.toBase58(), epochIndex: epochIndex.toString(),
    binding: bindingAddress.toBase58(), referrer: referrerAddress.toBase58(),
    ownerVolume: ownerVolumeAddress.toBase58(), ownerVolumeExists,
    placementBudgetLamports: needed.toString() };
}
