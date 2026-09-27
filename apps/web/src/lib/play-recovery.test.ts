import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { PublicKey, SystemProgram, type Connection } from "@solana/web3.js";
import { LOCAL_FIXTURE_PROGRAM_ID, MAINNET_GENESIS_HASH } from "./cluster.ts";
import { verifyPlayRecoveryDeployment } from "./play-recovery.ts";

const programId = new PublicKey(LOCAL_FIXTURE_PROGRAM_ID);
const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const programDataAddress = PublicKey.findProgramAddressSync([programId.toBuffer()], loader)[0];

function fixture(options: { linked?: boolean; owner?: PublicKey; genesis?: string } = {}) {
  const programBytes = Buffer.alloc(36);
  programBytes.writeUInt32LE(2, 0);
  (options.linked === false ? SystemProgram.programId : programDataAddress).toBuffer().copy(programBytes, 4);
  const programDataBytes = Buffer.alloc(70, 7);
  programDataBytes.writeUInt32LE(3, 0);
  const pin = createHash("sha256").update(programDataBytes).digest("hex");
  const connection = {
    getGenesisHash: async () => options.genesis || "local-validator-genesis",
    getMultipleAccountsInfoAndContext: async () => ({ context: { slot: 123 }, value: [
      { owner: options.owner || loader, executable: true, data: programBytes },
      { owner: loader, executable: false, data: programDataBytes },
    ] }),
  } as unknown as Pick<Connection, "getGenesisHash" | "getMultipleAccountsInfoAndContext">;
  return { connection, pin };
}

test("owner recovery accepts only the reviewed upgradeable ProgramData", async () => {
  const { connection, pin } = fixture();
  const proof = await verifyPlayRecoveryDeployment(connection, programId, "localnet", pin);
  assert.equal(proof.programDataSha256, pin);
  assert.equal(proof.genesisHash, "local-validator-genesis");
  await assert.rejects(verifyPlayRecoveryDeployment(connection, programId, "localnet", "0".repeat(64)), /reviewed pin/);
  await assert.rejects(verifyPlayRecoveryDeployment(connection, programId, "localnet", undefined), /reviewed ProgramData pin/);
});

test("owner recovery rejects wrong loader linkage and cluster before actions", async () => {
  const unlinked = fixture({ linked: false });
  await assert.rejects(verifyPlayRecoveryDeployment(unlinked.connection, programId, "localnet", unlinked.pin), /do not match/);
  const wrongOwner = fixture({ owner: SystemProgram.programId });
  await assert.rejects(verifyPlayRecoveryDeployment(wrongOwner.connection, programId, "localnet", wrongOwner.pin), /do not match/);
  const mainnet = fixture({ genesis: MAINNET_GENESIS_HASH });
  await assert.rejects(verifyPlayRecoveryDeployment(mainnet.connection, programId, "localnet", mainnet.pin), /fixture program ID is unsafe/);
});
