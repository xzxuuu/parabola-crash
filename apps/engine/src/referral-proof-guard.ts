import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { VerifiedProgramDataHashes } from "./programdata-guard.ts";

const V3_INSTRUCTIONS: Record<string, { args: [string, string][]; accounts: string[] }> = {
  place_bet: {
    args: [["nonce", "u64"], ["stake", "u64"], ["max_cashout_bps", "u32"]],
    accounts: ["vault", "round", "bet", "player", "system_program"],
  },
  place_play_bet: {
    args: [["stake", "u64"], ["max_cashout_bps", "u32"]],
    accounts: ["vault", "round", "play", "session", "play_bet", "delegate", "sponsor", "system_program"],
  },
  settle_bet: {
    args: [["expected_payout", "u64"]],
    accounts: ["vault", "exit_guard", "round", "bet", "player"],
  },
  settle_play_bet: {
    args: [["expected_payout", "u64"]],
    accounts: ["vault", "exit_guard", "round", "play_bet", "play"],
  },
  collect_fees: {
    args: [["amount", "u64"]],
    accounts: ["vault", "fee_recipient"],
  },
};

/** A local validator may run staged V3 while the public IDL stays on Devnet V2.
 * Devnet must always use the IDL served to the browser. */
export function referralProofIdlBytes(network: "devnet" | "localnet", localIdlPath?: string): Buffer {
  if (localIdlPath && (network !== "localnet" || !isAbsolute(localIdlPath))) {
    throw new Error("referral proof IDL path override is allowed only as an absolute localnet path");
  }
  return readFileSync(localIdlPath || new URL("../../../packages/idl/crash_bankroll.json", import.meta.url));
}

/** The log-independent receipt verifier is valid only for the reviewed V3 ELF.
 * Its instruction decoder also depends on this exact checked-payout IDL. */
export function assertReferralV3ProofReady(
  network: "devnet" | "localnet",
  programData: VerifiedProgramDataHashes | null,
  idlBytes: Uint8Array,
  expectedIdlSha256: string | undefined,
  allowLocalnet: boolean,
): "v3-direct" {
  if (network === "devnet" && !programData?.reviewedReferralV3Elf) {
    throw new Error("paid referral proofs require the reviewed V3 ProgramData on Devnet");
  }
  if (network === "localnet" && !allowLocalnet) {
    throw new Error("localnet V3 referral proofs require explicit localnet enablement");
  }
  if (!expectedIdlSha256 || !/^[0-9a-fA-F]{64}$/.test(expectedIdlSha256)) {
    throw new Error("paid referral proofs require a pinned V3 IDL SHA-256");
  }
  const actualIdlSha256 = createHash("sha256").update(idlBytes).digest("hex");
  if (actualIdlSha256 !== expectedIdlSha256.toLowerCase()) {
    throw new Error("paid referral V3 IDL SHA-256 does not match the pinned file");
  }
  let idl: { instructions?: Array<{ name?: string; discriminator?: number[];
    args?: Array<{ name?: string; type?: string }>; accounts?: Array<{ name?: string }> }> };
  try { idl = JSON.parse(Buffer.from(idlBytes).toString("utf8")); }
  catch { throw new Error("paid referral V3 IDL is invalid JSON"); }
  if (!idl || !Array.isArray(idl.instructions)) {
    throw new Error("paid referral V3 IDL has no instructions");
  }
  for (const [name, expected] of Object.entries(V3_INSTRUCTIONS)) {
    const matches = idl.instructions.filter((entry) => entry.name === name);
    const ix = matches[0];
    const discriminator = createHash("sha256").update(`global:${name}`).digest().subarray(0, 8);
    if (matches.length !== 1 || !Buffer.from(ix?.discriminator ?? []).equals(discriminator) ||
        JSON.stringify(ix.args?.map((arg) => [arg.name, arg.type])) !== JSON.stringify(expected.args) ||
        JSON.stringify(ix.accounts?.map((account) => account.name)) !== JSON.stringify(expected.accounts)) {
      throw new Error(`paid referral V3 IDL ABI mismatch: ${name}`);
    }
  }
  return "v3-direct";
}
