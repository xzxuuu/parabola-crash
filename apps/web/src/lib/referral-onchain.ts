import type { Idl } from "@coral-xyz/anchor";
import { PublicKey, SystemProgram, TransactionInstruction, type Connection } from "@solana/web3.js";

export type BindingCapability = {
  version: 1;
  enabled: boolean;
  reason: string;
  programId: string;
  genesisHash: string;
};

export type FinalizedReferralBinding = {
  address: string;
  owner: string;
  referrer: string;
  boundAtSlot: string;
  finalizedThroughSlot: string;
};

const BIND_DISCRIMINATOR = [45, 172, 18, 187, 3, 160, 196, 176];
const ACCOUNT_DISCRIMINATOR = [22, 207, 5, 244, 67, 215, 130, 156];
export const REFERRAL_BINDING_ACCOUNT_BYTES = 8 + 32 + 32 + 8 + 1;

export function parseBindingCapability(value: unknown): BindingCapability {
  if (!value || typeof value !== "object") throw new Error("Referral deployment check returned an invalid response.");
  const item = value as Record<string, unknown>;
  if (item.version !== 1 || typeof item.enabled !== "boolean" || typeof item.reason !== "string" ||
      typeof item.programId !== "string" || typeof item.genesisHash !== "string") {
    throw new Error("Referral deployment check returned an incomplete response.");
  }
  if (item.enabled) {
    try { new PublicKey(item.programId); }
    catch { throw new Error("Referral deployment check returned an invalid program."); }
    if (!item.genesisHash) throw new Error("Referral deployment check omitted its network.");
  }
  return item as BindingCapability;
}

export function assertBindingCapability(capability: BindingCapability, programId: PublicKey, genesisHash: string): void {
  if (!capability.enabled) throw new Error(capability.reason || "On-chain invite binding is not deployed on this network.");
  if (capability.programId !== programId.toBase58() || capability.genesisHash !== genesisHash) {
    throw new Error("Referral deployment, site program, and wallet RPC do not match.");
  }
}

export function referralBindingPda(programId: PublicKey, owner: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([new TextEncoder().encode("referral_binding"), owner.toBytes()], programId);
}

export function assertReferralBindingIdl(idl: Idl): void {
  const instruction = idl.instructions.find((item) => item.name === "bind_referrer");
  const account = idl.accounts?.find((item) => item.name === "ReferralBinding");
  const accountType = idl.types?.find((item) => item.name === "ReferralBinding");
  const metas = instruction?.accounts as Array<{ name: string; writable?: boolean; signer?: boolean; address?: string;
    pda?: { seeds: unknown[] } }> | undefined;
  if (!instruction || !account || !accountType ||
      JSON.stringify(instruction.discriminator) !== JSON.stringify(BIND_DISCRIMINATOR) ||
      JSON.stringify(metas?.map((meta) => ({ name: meta.name, writable: !!meta.writable, signer: !!meta.signer }))) !==
        JSON.stringify([
          { name: "binding", writable: true, signer: false },
          { name: "owner", writable: true, signer: true },
          { name: "system_program", writable: false, signer: false },
        ]) ||
      JSON.stringify(metas?.[0]?.pda?.seeds) !== JSON.stringify([
        { kind: "const", value: [...new TextEncoder().encode("referral_binding")] },
        { kind: "account", path: "owner" },
      ]) ||
      metas?.[2]?.address !== SystemProgram.programId.toBase58() ||
      JSON.stringify(instruction.args.map((arg) => ({ name: arg.name, type: arg.type }))) !==
        JSON.stringify([{ name: "referrer", type: "pubkey" }]) ||
      JSON.stringify(account.discriminator) !== JSON.stringify(ACCOUNT_DISCRIMINATOR) ||
      accountType.type.kind !== "struct" ||
      JSON.stringify(accountType.type.fields) !== JSON.stringify([
        { name: "owner", type: "pubkey" },
        { name: "referrer", type: "pubkey" },
        { name: "bound_at_slot", type: "u64" },
        { name: "bump", type: "u8" },
      ])) {
    throw new Error("The served referral IDL does not match the wallet binding ABI.");
  }
}

let previewIdlPromise: Promise<Idl> | null = null;

/** The tracked Devnet IDL stays on the deployed ABI until a new deployment is pinned. */
export function loadReferralPreviewIdl(): Promise<Idl> {
  if (!previewIdlPromise) {
    previewIdlPromise = fetch("/idl/crash_bankroll.referral.preview.json", { cache: "force-cache" })
      .then((response) => {
        if (!response.ok) throw new Error("Referral binding IDL is unavailable.");
        return response.json() as Promise<Idl>;
      })
      .then((idl) => { assertReferralBindingIdl(idl); return idl; })
      .catch((cause) => { previewIdlPromise = null; throw cause; });
  }
  return previewIdlPromise;
}

function readU64Le(bytes: Uint8Array): bigint {
  let value = 0n;
  for (let i = 0; i < 8; i += 1) value |= BigInt(bytes[i]) << BigInt(i * 8);
  return value;
}

/** Finalized account state is the sole proof of an immutable payable relationship. */
export async function readFinalizedReferralBinding(
  connection: Pick<Connection, "getGenesisHash" | "getAccountInfoAndContext">,
  programId: PublicKey,
  owner: PublicKey,
  expectedGenesisHash: string,
): Promise<FinalizedReferralBinding | null> {
  const [address, bump] = referralBindingPda(programId, owner);
  const [genesisHash, result] = await Promise.all([
    connection.getGenesisHash(), connection.getAccountInfoAndContext(address, "finalized"),
  ]);
  if (genesisHash !== expectedGenesisHash) throw new Error("The wallet RPC network changed while checking the invite.");
  const info = result.value;
  if (!info) return null;
  const data = new Uint8Array(info.data);
  if (info.executable || !info.owner.equals(programId) || data.length !== REFERRAL_BINDING_ACCOUNT_BYTES ||
      ACCOUNT_DISCRIMINATOR.some((byte, index) => data[index] !== byte) || data[80] !== bump) {
    throw new Error("The on-chain referral account has an unexpected owner or layout.");
  }
  const savedOwner = new PublicKey(data.slice(8, 40));
  const referrer = new PublicKey(data.slice(40, 72));
  const boundAtSlot = readU64Le(data.slice(72, 80));
  if (!savedOwner.equals(owner) || referrer.equals(owner) || referrer.equals(PublicKey.default) ||
      boundAtSlot === 0n || boundAtSlot > BigInt(result.context.slot)) {
    throw new Error("The on-chain referral account does not match this wallet.");
  }
  return {
    address: address.toBase58(), owner: savedOwner.toBase58(), referrer: referrer.toBase58(),
    boundAtSlot: boundAtSlot.toString(), finalizedThroughSlot: String(result.context.slot),
  };
}

export function bindReferrerInstruction(idl: Idl, programId: PublicKey, owner: PublicKey, referrer: PublicKey): TransactionInstruction {
  assertReferralBindingIdl(idl);
  if (referrer.equals(owner) || referrer.equals(PublicKey.default)) throw new Error("A wallet cannot refer itself.");
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: referralBindingPda(programId, owner)[0], isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([...BIND_DISCRIMINATOR, ...referrer.toBytes()]),
  });
}
