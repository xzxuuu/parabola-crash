import type { Idl } from "@coral-xyz/anchor";
import { PublicKey, type AccountInfo } from "@solana/web3.js";
import { decodePlaySessionGrant, playSessionPda, type PlaySessionGrant } from "./play-session.ts";

export type PlayBalance = { balance: bigint; totalFunded: bigint };

function lamports(value: unknown, label: string): bigint {
  const text = String(value);
  if (!/^(0|[1-9]\d*)$/.test(text)) throw new Error(`${label} is missing from the on-chain account.`);
  const amount = BigInt(text);
  if (amount > 0xffff_ffff_ffff_ffffn) throw new Error(`${label} is invalid on-chain.`);
  return amount;
}

/** Return only after both owner and session accounts have been validated. */
export function validatePlayAccountSnapshot(
  playRaw: Record<string, unknown> | null,
  sessionInfo: AccountInfo<Buffer> | null,
  idl: Idl,
  programId: PublicKey,
  owner: PublicKey,
): { balance: PlayBalance | null; grant: PlaySessionGrant | null } {
  let balance: PlayBalance | null = null;
  if (playRaw) {
    if (!(playRaw.owner instanceof PublicKey) || !playRaw.owner.equals(owner)) {
      throw new Error("Play Balance owner differs from the connected wallet.");
    }
    balance = {
      balance: lamports(playRaw.balance, "Play Balance"),
      totalFunded: lamports(playRaw.total_funded, "Total funding"),
    };
  }
  const grant = sessionInfo
    ? decodePlaySessionGrant(idl, programId, owner, playSessionPda(programId, owner), sessionInfo)
    : null;
  return { balance, grant };
}
