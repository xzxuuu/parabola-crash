import { AnchorProvider, BN, Program, type Idl } from "@coral-xyz/anchor";
import { PublicKey, type Connection } from "@solana/web3.js";
import type { AnchorWallet } from "@solana/wallet-adapter-react";

export const PROGRAM_ID_TEXT = process.env.NEXT_PUBLIC_PROGRAM_ID?.trim() || "";

export function configuredProgramId(): PublicKey | null {
  if (!PROGRAM_ID_TEXT) return null;
  try { return new PublicKey(PROGRAM_ID_TEXT); }
  catch { return null; }
}

let idlPromise: Promise<Idl> | null = null;

export function loadProgramIdl(): Promise<Idl> {
  if (!idlPromise) {
    idlPromise = fetch("/idl/crash_bankroll.json", { cache: "force-cache" })
      .then((response) => {
        if (!response.ok) throw new Error("Program IDL is unavailable. Build and deploy the Anchor program first.");
        return response.json() as Promise<Idl>;
      })
      .catch((error) => {
        idlPromise = null;
        throw error;
      });
  }
  return idlPromise;
}

export async function makeProgram(connection: Connection, wallet: AnchorWallet): Promise<Program> {
  const programId = configuredProgramId();
  if (!programId) throw new Error("Set NEXT_PUBLIC_PROGRAM_ID to a deployed program address.");
  const idl = await loadProgramIdl();
  const provider = new AnchorProvider(connection, wallet, { commitment: "confirmed", preflightCommitment: "confirmed" });
  return new Program({ ...idl, address: programId.toBase58() }, provider);
}

export function u64le(value: bigint): Uint8Array {
  if (value < 0n || value > 0xffff_ffff_ffff_ffffn) throw new RangeError("value exceeds u64");
  const bytes = new Uint8Array(8);
  for (let i = 0; i < 8; i += 1) bytes[i] = Number((value >> BigInt(i * 8)) & 0xffn);
  return bytes;
}

export function roundPda(programId: PublicKey, roundId: string | bigint): PublicKey {
  return PublicKey.findProgramAddressSync([new TextEncoder().encode("round"), u64le(BigInt(roundId))], programId)[0];
}

export function vaultPda(programId: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([new TextEncoder().encode("vault")], programId)[0];
}

export function exitGuardPda(programId: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([new TextEncoder().encode("exit_guard"), vaultPda(programId).toBytes()], programId)[0];
}

export function positionPda(programId: PublicKey, owner: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([new TextEncoder().encode("position"), owner.toBytes()], programId)[0];
}

export function betPda(programId: PublicKey, round: PublicKey, owner: PublicKey, nonce: bigint): PublicKey {
  return PublicKey.findProgramAddressSync([new TextEncoder().encode("bet"), round.toBytes(), owner.toBytes(), u64le(nonce)], programId)[0];
}

export function toAtomic(value: string): bigint {
  if (!/^\d+(?:\.\d{0,9})?$/.test(value.trim())) throw new Error("Enter a positive amount with at most 9 decimal places.");
  const [whole, fraction = ""] = value.trim().split(".");
  const amount = BigInt(whole) * 1_000_000_000n + BigInt((fraction + "000000000").slice(0, 9));
  if (amount <= 0n) throw new Error("Amount must be greater than zero.");
  if (amount > 0xffff_ffff_ffff_ffffn) throw new Error("Amount is too large.");
  return amount;
}

export function toBN(value: bigint): BN { return new BN(value.toString()); }
