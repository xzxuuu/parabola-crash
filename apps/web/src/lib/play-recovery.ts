import type { Connection } from "@solana/web3.js";
import { PublicKey } from "@solana/web3.js";
import { assertTransactionCluster, DEVNET_GENESIS_HASH } from "./cluster.ts";

// Public, finalized V2 ProgramData fingerprint. The relay may be unavailable,
// but owner cashout, withdrawal and session revocation must still be reachable.
const DEVNET_V2_PROGRAM_ID = "9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB";
const DEVNET_V2_PROGRAMDATA_SHA256 = "ebefa5f8bb2f808e482008de0e934dae74155bc0feb9b48ed87e820b42ea3f03";
const UPGRADEABLE_LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");

type RecoveryConnection = Pick<Connection, "getGenesisHash" | "getMultipleAccountsInfoAndContext">;

function recoveryPin(programId: PublicKey, genesisHash: string, configuredPin: string | undefined): string {
  if (configuredPin) {
    if (!/^[0-9a-f]{64}$/i.test(configuredPin)) throw new Error("Play recovery ProgramData pin is invalid.");
    return configuredPin.toLowerCase();
  }
  if (genesisHash === DEVNET_GENESIS_HASH && programId.toBase58() === DEVNET_V2_PROGRAM_ID) {
    return DEVNET_V2_PROGRAMDATA_SHA256;
  }
  throw new Error("Play recovery needs a reviewed ProgramData pin for this deployment.");
}

/** Independently authorize owner-only recovery when the relay cannot answer. */
export async function verifyPlayRecoveryDeployment(
  connection: RecoveryConnection, programId: PublicKey, network: string,
  configuredPin = process.env.NEXT_PUBLIC_PLAY_RECOVERY_PROGRAMDATA_SHA256,
): Promise<{ genesisHash: string; programDataSha256: string }> {
  const genesisHash = await connection.getGenesisHash();
  assertTransactionCluster(genesisHash, network,
    process.env.NEXT_PUBLIC_ALLOW_MAINNET_TRANSACTIONS === "true", programId.toBase58());
  const expected = recoveryPin(programId, genesisHash, configuredPin);
  const programDataAddress = PublicKey.findProgramAddressSync([programId.toBuffer()], UPGRADEABLE_LOADER)[0];
  const { value: [program, programData] } = await connection.getMultipleAccountsInfoAndContext(
    [programId, programDataAddress], "finalized",
  );
  if (!program || !programData || !program.executable || !program.owner.equals(UPGRADEABLE_LOADER) ||
      program.data.length < 36 || program.data.readUInt32LE(0) !== 2 ||
      !program.data.subarray(4, 36).equals(programDataAddress.toBuffer()) ||
      programData.executable || !programData.owner.equals(UPGRADEABLE_LOADER) ||
      programData.data.length < 45 || programData.data.readUInt32LE(0) !== 3) {
    throw new Error("Play recovery program and ProgramData do not match the upgradeable deployment.");
  }
  const digest = await crypto.subtle.digest("SHA-256", Uint8Array.from(programData.data));
  const actual = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  if (actual !== expected) throw new Error("Play recovery is paused: deployed ProgramData differs from the reviewed pin.");
  return { genesisHash, programDataSha256: actual };
}
