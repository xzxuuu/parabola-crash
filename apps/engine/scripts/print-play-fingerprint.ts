import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Connection, PublicKey } from "@solana/web3.js";
import { verifiedEngineCluster } from "../src/cluster.ts";
import { boundedRpcFetchMiddleware } from "../src/solana.ts";

const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");

async function main() {
  const rpcUrl = process.env.ENGINE_RPC_URL;
  const programIdString = process.env.ENGINE_PROGRAM_ID;
  if (!rpcUrl || !programIdString) throw new Error("ENGINE_RPC_URL and ENGINE_PROGRAM_ID are required");
  const programId = new PublicKey(programIdString);
  const artifactPath = resolve(process.env.ENGINE_PLAY_ELF_PATH ?? "target/deploy/crash_bankroll.so");
  const artifact = readFileSync(artifactPath);
  if (artifact.length < 4 || !artifact.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) {
    throw new Error("local release artifact is not an ELF program");
  }
  const connection = new Connection(rpcUrl, {
    commitment: "confirmed", disableRetryOnRateLimit: true,
    fetchMiddleware: boundedRpcFetchMiddleware(),
  });
  const genesisHash = await connection.getGenesisHash();
  verifiedEngineCluster(rpcUrl, programId.toBase58(), genesisHash);
  const program = await connection.getAccountInfo(programId, "confirmed");
  if (!program?.executable || !program.owner.equals(LOADER) || program.data.length !== 36 ||
      program.data.readUInt32LE(0) !== 2) throw new Error("program is not an upgradeable deployment");
  const programDataAddress = new PublicKey(program.data.subarray(4, 36));
  const programData = await connection.getAccountInfo(programDataAddress, "confirmed");
  if (!programData || !programData.owner.equals(LOADER) || programData.data.length < 13 ||
      programData.data.readUInt32LE(0) !== 3) throw new Error("ProgramData account is invalid");
  const authorityTag = programData.data[12];
  if (authorityTag !== 0 && authorityTag !== 1) throw new Error("ProgramData authority option is invalid");
  const elfOffset = authorityTag === 1 ? 45 : 13;
  if (programData.data.length < elfOffset + artifact.length ||
      !programData.data.subarray(elfOffset, elfOffset + artifact.length).equals(artifact)) {
    throw new Error("deployed ELF differs from the local V2 release artifact");
  }
  if (programData.data.subarray(elfOffset + artifact.length).some((byte) => byte !== 0)) {
    throw new Error("deployed ProgramData has nonzero trailing bytes outside the local ELF");
  }
  process.stdout.write(JSON.stringify({
    programId: programId.toBase58(),
    genesisHash,
    programDataAddress: programDataAddress.toBase58(),
    artifactPath,
    elfSha256: createHash("sha256").update(artifact).digest("hex"),
    programDataSha256: createHash("sha256").update(programData.data).digest("hex"),
  }, null, 2) + "\n");
}

main().catch((error) => {
  process.stderr.write(`fingerprint verification failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
