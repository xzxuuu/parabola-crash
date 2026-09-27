import { createHash } from "node:crypto";
import { PublicKey, type Connection } from "@solana/web3.js";

const UPGRADEABLE_LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
export const LIVE_V2_DEVNET_PROGRAMDATA_SHA256 =
  "ebefa5f8bb2f808e482008de0e934dae74155bc0feb9b48ed87e820b42ea3f03";
/** Reviewed staged Devnet V3 build with the binding and escrow ABI. A new build needs
 * an explicit hash review before its binding UI can be advertised. */
export const REVIEWED_REFERRAL_V3_ELF_SHA256 =
  "1bf0f67cbee3bc16afa0a803f722bdfb7512f840e3ee209dde5c4c3c8f1448d5";
export const REVIEWED_REFERRAL_V3_ELF_BYTES = 863_960;
/** Staged V4 governance/Play candidate. This identifies a candidate binary;
 * it does not imply independent review or enable its runtime ABI. */
export const STAGED_REFERRAL_V4_ELF_SHA256 =
  "e8ad8cc923cff7f47ceb2aa852d292114c31cf93eb49e6b5d492d4521fd0ffd8";
export const STAGED_REFERRAL_V4_ELF_BYTES = 1_300_104;

export interface VerifiedProgramDataHashes {
  programDataSha256: string;
  reviewedReferralV3Elf: boolean;
  stagedReferralV4Elf: boolean;
  deploymentSlot: number;
}

/** Until the coordinated V4 engine and IDL rollout is complete, an operator
 * cannot make an unrecognized Devnet binary look compatible by changing only
 * ENGINE_PROGRAMDATA_SHA256. */
export function assertEngineDeploymentMatchesServedAbi(
  verified: VerifiedProgramDataHashes | null,
  servedSettlementPayoutArgument: boolean,
): void {
  if (!verified) throw new Error("Devnet engine ProgramData was not verified");
  if (verified.stagedReferralV4Elf) {
    throw new Error("staged V4 candidate requires the coordinated V4 engine and IDL rollout");
  }
  if (servedSettlementPayoutArgument) {
    if (!verified.reviewedReferralV3Elf) {
      throw new Error("checked-payout settlement IDL requires the reviewed V3 ELF");
    }
  } else if (verified.programDataSha256 !== LIVE_V2_DEVNET_PROGRAMDATA_SHA256) {
    throw new Error("V2 settlement IDL requires the exact live V2 ProgramData");
  }
}

function matchesPaddedElf(executable: Buffer, bytes: number, sha256: string): boolean {
  return executable.length >= bytes &&
    createHash("sha256").update(executable.subarray(0, bytes)).digest("hex") === sha256 &&
    executable.subarray(bytes).every((byte) => byte === 0);
}

/** Pin the full finalized ProgramData account for the approved Devnet deployment. */
export async function verifyStartupProgramData(
  connection: Pick<Connection, "getAccountInfo">,
  programId: PublicKey,
  network: "devnet" | "localnet",
  expectedSha256: string | undefined,
): Promise<VerifiedProgramDataHashes | null> {
  if (network === "localnet") return null;
  if (!expectedSha256) throw new Error("ENGINE_PROGRAMDATA_SHA256 is required on Devnet");
  if (!/^[0-9a-fA-F]{64}$/.test(expectedSha256)) {
    throw new Error("ENGINE_PROGRAMDATA_SHA256 must be 64 hex characters");
  }

  const program = await connection.getAccountInfo(programId, "finalized");
  if (!program?.executable || !program.owner.equals(UPGRADEABLE_LOADER) ||
      program.data.length !== 36 || program.data.readUInt32LE(0) !== 2) {
    throw new Error("Devnet program is not a finalized upgradeable deployment");
  }
  const programDataAddress = new PublicKey(program.data.subarray(4, 36));
  const derivedAddress = PublicKey.findProgramAddressSync([programId.toBuffer()], UPGRADEABLE_LOADER)[0];
  if (!programDataAddress.equals(derivedAddress)) {
    throw new Error("Devnet ProgramData address does not match the program PDA");
  }
  const programData = await connection.getAccountInfo(programDataAddress, "finalized");
  if (!programData || !programData.owner.equals(UPGRADEABLE_LOADER) || programData.executable ||
      programData.data.length <= 45 || programData.data.readUInt32LE(0) !== 3 ||
      (programData.data[12] !== 0 && programData.data[12] !== 1)) {
    throw new Error("Devnet ProgramData is not a finalized upgradeable loader account");
  }
  const actualSha256 = createHash("sha256").update(programData.data).digest("hex");
  if (actualSha256 !== expectedSha256.toLowerCase()) {
    throw new Error("Devnet ProgramData SHA-256 does not match ENGINE_PROGRAMDATA_SHA256");
  }
  const deploymentSlotBigint = programData.data.readBigUInt64LE(4);
  if (deploymentSlotBigint > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("Devnet ProgramData deployment slot exceeds safe integer range");
  }
  const deploymentSlot = Number(deploymentSlotBigint);
  const executable = programData.data.subarray(45);
  const reviewedReferralV3Elf = matchesPaddedElf(executable,
    REVIEWED_REFERRAL_V3_ELF_BYTES, REVIEWED_REFERRAL_V3_ELF_SHA256);
  const stagedReferralV4Elf = matchesPaddedElf(executable,
    STAGED_REFERRAL_V4_ELF_BYTES, STAGED_REFERRAL_V4_ELF_SHA256);
  return { programDataSha256: actualSha256, reviewedReferralV3Elf,
    stagedReferralV4Elf, deploymentSlot };
}
