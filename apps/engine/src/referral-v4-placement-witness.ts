import { createHash } from "node:crypto";
import { PublicKey, type AccountInfo, type Connection } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "./cluster.ts";
import type { V4PlacementResolver, V4PlacementWitness }
  from "./referral-v4-placement-ingress.ts";
import type { V4UnboundPlacementWitness }
  from "./v4-unbound-placement-ingress.ts";

/** One server-owned RPC supplies only a candidate witness. The serial worker
 * independently checks every value against two RPCs before reserving fees. */
type WitnessRpc = Pick<Connection,
  "rpcEndpoint" | "getGenesisHash" | "getMultipleAccountsInfoAndContext" | "getSlot">;
type Account = AccountInfo<Buffer> | null;
const U64_MAX = 0xffff_ffff_ffff_ffffn;
const program = new PublicKey(DEVNET_PROGRAM_ID);
const pda = (name: string, ...seeds: Uint8Array[]) =>
  PublicKey.findProgramAddressSync([Buffer.from(name), ...seeds], program);
const read64 = (data: Buffer, at: number) => data.readBigUInt64LE(at);
const key = (data: Buffer, at: number) => new PublicKey(data.subarray(at, at + 32));
const fail = (reason: string): never => {
  throw new Error(`V4 placement witness: ${reason}`);
};

/** This is a candidate read. The serial quote checks both providers before
 * reserving funds. Bound provider lag and use the newer tip for all timing
 * gates, so a slow bank cannot make an expired betting window look open. */
async function freshWitnessSnapshot(rpc: WitnessRpc, addresses: PublicKey[],
  reason: string) {
  let floor: number | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    const snapshot = await rpc.getMultipleAccountsInfoAndContext(addresses,
      { commitment: "processed",
        ...(floor === undefined ? {} : { minContextSlot: floor }) });
    const head = await rpc.getSlot("processed");
    const bank = snapshot.context.slot;
    if (!Number.isSafeInteger(bank) || bank <= 0 ||
        !Number.isSafeInteger(head) || head < 0) fail(reason);
    if (head >= bank && head - bank <= 16) {
      return Object.freeze({ snapshot, head });
    }
    floor = Math.max(bank, head);
  }
  return fail(reason);
}

function checked(info: Account, name: string, size: number, bump: number): Buffer {
  const discriminator = createHash("sha256").update(`account:${name}`)
    .digest().subarray(0, 8);
  if (!info || info.executable || !info.owner.equals(program) ||
      info.data.length !== size || info.data[size - 1] !== bump ||
      !info.data.subarray(0, 8).equals(discriminator)) {
    fail(`${name} account differs from the reviewed ABI`);
  }
  return Buffer.from(info!.data);
}

export function createSourceOnlyV4PlacementWitnessResolver(input: {
  rpc: WitnessRpc; campaignIdHash: Uint8Array; policyHash: Uint8Array;
  minimumRemainingSlots?: bigint;
}): V4PlacementResolver {
  const { rpc } = input;
  const lead = input.minimumRemainingSlots ?? 3n;
  if (!rpc || new URL(rpc.rpcEndpoint).protocol !== "https:" ||
      !(input.campaignIdHash instanceof Uint8Array) ||
      input.campaignIdHash.length !== 32 ||
      input.campaignIdHash.every((byte) => byte === 0) ||
      !(input.policyHash instanceof Uint8Array) ||
      input.policyHash.length !== 32 ||
      input.policyHash.every((byte) => byte === 0) ||
      typeof lead !== "bigint" || lead < 3n || lead > 50n) {
    throw new Error("V4 placement witness configuration is invalid");
  }
  const campaign = Buffer.from(input.campaignIdHash);
  const policy = Buffer.from(input.policyHash);
  const vault = pda("vault")[0];
  const [routerAddress, routerBump] = pda("referral_router_v4",
    vault.toBuffer());
  const [escrowAddress, escrowBump] = pda("referral_escrow_v4", campaign);

  return async (owner: PublicKey, roundId: bigint): Promise<V4PlacementWitness> => {
    if (!(owner instanceof PublicKey) || owner.equals(PublicKey.default) ||
        typeof roundId !== "bigint" || roundId < 0n || roundId > U64_MAX) {
      return fail("owner or round ID is invalid");
    }
    const roundSeed = Buffer.alloc(8);
    roundSeed.writeBigUInt64LE(roundId);
    const [roundAddress, roundBump] = pda("round", roundSeed);
    const [bindingAddress, bindingBump] = pda("referral_binding",
      owner.toBuffer());
    const [genesis, fresh] = await Promise.all([
      rpc.getGenesisHash(),
      freshWitnessSnapshot(rpc,
        [routerAddress, escrowAddress, bindingAddress, roundAddress],
        "RPC account context has fallen behind the processed tip"),
    ]);
    const { snapshot, head } = fresh;
    if (genesis !== DEVNET_GENESIS_HASH ||
        !Number.isSafeInteger(snapshot.context.slot) ||
        snapshot.context.slot <= 0 || snapshot.value.length !== 4) {
      return fail("RPC network or account context is invalid");
    }
    const slot = BigInt(head);
    const router = checked(snapshot.value[0] ?? null, "ReferralRouterV4",
      73, routerBump);
    const escrow = checked(snapshot.value[1] ?? null, "ReferralEscrowV4",
      318, escrowBump);
    const binding = checked(snapshot.value[2] ?? null, "ReferralBinding",
      81, bindingBump);
    const round = checked(snapshot.value[3] ?? null, "Round", 191, roundBump);
    const startsAt = read64(escrow, 168);
    const epochLength = read64(escrow, 176);
    const start = read64(round, 48);
    const end = read64(round, 56);
    const referrer = key(binding, 40);
    if (!key(router, 8).equals(vault) ||
        !key(router, 40).equals(escrowAddress) ||
        !key(escrow, 8).equals(vault) ||
        !escrow.subarray(104, 136).equals(campaign) ||
        !escrow.subarray(136, 168).equals(policy) ||
        escrow[316] !== 1 || read64(escrow, 300) === 0n ||
        read64(escrow, 300) > slot || read64(escrow, 308) !== 0n ||
        startsAt > slot || epochLength === 0n ||
        !key(binding, 8).equals(owner) ||
        read64(binding, 72) === 0n || read64(binding, 72) >= slot ||
        referrer.equals(PublicKey.default) || referrer.equals(owner) ||
        !key(round, 8).equals(vault) || read64(round, 40) !== roundId ||
        round[189] !== 0 || start <= slot + lead || end <= start ||
        round.subarray(64, 96).every((byte) => byte === 0)) {
      return fail("campaign, binding, or betting round is ineligible");
    }
    const epochIndex = (slot - startsAt) / epochLength;
    const epochEnd = startsAt + (epochIndex + 1n) * epochLength - 1n;
    if (epochIndex > U64_MAX || epochEnd > U64_MAX ||
        epochEnd < slot + lead) {
      return fail("referral epoch expires before placement can land");
    }
    return Object.freeze({ referrer, epochIndex,
      roundStartSlot: start, roundEndSlot: end,
      seedCommitment: Uint8Array.from(round.subarray(64, 96)) });
  };
}

/** Candidate round read for an unbound wager. The serial worker's two-RPC
 * quote independently verifies this round and the absence of a binding. */
export function createSourceOnlyV4UnboundWitnessResolver(input: {
  rpc: WitnessRpc; minimumRemainingSlots?: bigint;
}): (owner: PublicKey, roundId: bigint) => Promise<V4UnboundPlacementWitness> {
  const { rpc } = input;
  const lead = input.minimumRemainingSlots ?? 3n;
  if (!rpc || new URL(rpc.rpcEndpoint).protocol !== "https:" ||
      typeof lead !== "bigint" || lead < 3n || lead > 50n) {
    throw new Error("V4 unbound witness configuration is invalid");
  }
  const vault = pda("vault")[0];
  return async (owner: PublicKey, roundId: bigint) => {
    if (!(owner instanceof PublicKey) || owner.equals(PublicKey.default) ||
        typeof roundId !== "bigint" || roundId < 0n || roundId > U64_MAX) {
      return fail("unbound owner or round ID is invalid");
    }
    const roundSeed = Buffer.alloc(8);
    roundSeed.writeBigUInt64LE(roundId);
    const [roundAddress, roundBump] = pda("round", roundSeed);
    const [bindingAddress] = pda("referral_binding", owner.toBuffer());
    const [genesis, fresh] = await Promise.all([
      rpc.getGenesisHash(),
      freshWitnessSnapshot(rpc, [roundAddress, bindingAddress],
        "unbound round context fell behind the processed tip"),
    ]);
    const { snapshot, head } = fresh;
    if (genesis !== DEVNET_GENESIS_HASH ||
        !Number.isSafeInteger(snapshot.context.slot) ||
        snapshot.context.slot <= 0 || snapshot.value.length !== 2 ||
        snapshot.value[1] !== null) {
      return fail("unbound round or binding snapshot is ineligible");
    }
    const round = checked(snapshot.value[0] ?? null, "Round", 191, roundBump);
    const start = read64(round, 48);
    const end = read64(round, 56);
    const slot = BigInt(head);
    if (!key(round, 8).equals(vault) || read64(round, 40) !== roundId ||
        round[189] !== 0 || start <= slot + lead || end <= start ||
        round.subarray(64, 96).every((byte) => byte === 0)) {
      return fail("unbound betting round is ineligible");
    }
    return Object.freeze({ roundStartSlot: start, roundEndSlot: end,
      seedCommitment: Uint8Array.from(round.subarray(64, 96)) });
  };
}
