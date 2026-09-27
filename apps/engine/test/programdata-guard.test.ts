import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { type AccountInfo, type Connection, Keypair, PublicKey } from "@solana/web3.js";
import { DEVNET_PROGRAM_ID } from "../src/cluster.ts";
import { assertEngineDeploymentMatchesServedAbi,
  LIVE_V2_DEVNET_PROGRAMDATA_SHA256, STAGED_REFERRAL_V4_ELF_BYTES,
  STAGED_REFERRAL_V4_ELF_SHA256, verifyStartupProgramData }
  from "../src/programdata-guard.ts";

const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const programId = new PublicKey(DEVNET_PROGRAM_ID);
const programDataAddress = PublicKey.findProgramAddressSync([programId.toBuffer()], loader)[0];

function account(data: Buffer, owner = loader, executable = false): AccountInfo<Buffer> {
  return { data, owner, executable, lamports: 1, rentEpoch: 0 };
}

function fixture() {
  const programBytes = Buffer.alloc(36);
  programBytes.writeUInt32LE(2, 0);
  programDataAddress.toBuffer().copy(programBytes, 4);
  const programDataBytes = Buffer.alloc(50);
  programDataBytes.writeUInt32LE(3, 0);
  programDataBytes.writeBigUInt64LE(123n, 4);
  programDataBytes[12] = 1;
  programDataBytes.fill(7, 13, 45);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0]).copy(programDataBytes, 45);
  const program = account(programBytes, loader, true);
  const programData = account(programDataBytes);
  const calls: Array<{ address: string; commitment: string | undefined }> = [];
  const connection = {
    async getAccountInfo(address: PublicKey, commitment?: string) {
      calls.push({ address: address.toBase58(), commitment });
      if (address.equals(programId)) return program;
      if (address.equals(programDataAddress)) return programData;
      return null;
    },
  } as unknown as Pick<Connection, "getAccountInfo">;
  const sha256 = createHash("sha256").update(programDataBytes).digest("hex");
  return { connection, program, programData, programDataAddress, calls, sha256 };
}

test("Devnet startup requires a dedicated ProgramData pin before RPC reads", async () => {
  const f = fixture();
  await assert.rejects(verifyStartupProgramData(f.connection, programId, "devnet", undefined),
    /ENGINE_PROGRAMDATA_SHA256 is required on Devnet/);
  await assert.rejects(verifyStartupProgramData(f.connection, programId, "devnet", "bad"),
    /must be 64 hex characters/);
  assert.equal(f.calls.length, 0);
});

test("Devnet startup verifies the linked upgradeable ProgramData at finalized commitment", async () => {
  const f = fixture();
  const verified = await verifyStartupProgramData(f.connection, programId, "devnet", f.sha256.toUpperCase());
  assert.equal(verified?.deploymentSlot, 123,
    "the on-chain upgrade slot anchors referral index activation");
  assert.equal(verified?.reviewedReferralV3Elf, false,
    "a valid ProgramData pin alone does not advertise the V3 referral binding ABI");
  assert.equal(verified?.stagedReferralV4Elf, false);
  assert.deepEqual(f.calls, [
    { address: programId.toBase58(), commitment: "finalized" },
    { address: programDataAddress.toBase58(), commitment: "finalized" },
  ]);
});

test("served settlement ABI accepts only its exact reviewed Devnet generation", () => {
  const base = { programDataSha256: LIVE_V2_DEVNET_PROGRAMDATA_SHA256,
    reviewedReferralV3Elf: false, stagedReferralV4Elf: false, deploymentSlot: 123 };
  assert.doesNotThrow(() => assertEngineDeploymentMatchesServedAbi(base, false));
  assert.throws(() => assertEngineDeploymentMatchesServedAbi(
    { ...base, programDataSha256: "a".repeat(64) }, false), /exact live V2 ProgramData/);
  assert.throws(() => assertEngineDeploymentMatchesServedAbi(base, true),
    /reviewed V3 ELF/);
  assert.doesNotThrow(() => assertEngineDeploymentMatchesServedAbi(
    { ...base, reviewedReferralV3Elf: true }, true));
  assert.throws(() => assertEngineDeploymentMatchesServedAbi(
    { ...base, stagedReferralV4Elf: true }, false), /coordinated V4 engine and IDL rollout/);
});

const stagedV4Elf = new URL("../../../target/devnet/staging-v4-governance/crash_bankroll.so",
  import.meta.url);
test("staged V4 ELF is identified from exact executable bytes and remains startup-disabled", {
  skip: !existsSync(stagedV4Elf),
}, async () => {
  const elf = readFileSync(stagedV4Elf);
  assert.equal(elf.length, STAGED_REFERRAL_V4_ELF_BYTES);
  assert.equal(createHash("sha256").update(elf).digest("hex"), STAGED_REFERRAL_V4_ELF_SHA256);
  const f = fixture();
  f.programData.data = Buffer.concat([f.programData.data.subarray(0, 45),
    elf, Buffer.alloc(32)]);
  const fullHash = createHash("sha256").update(f.programData.data).digest("hex");
  const verified = await verifyStartupProgramData(f.connection, programId,
    "devnet", fullHash);
  assert.equal(verified?.stagedReferralV4Elf, true);
  assert.equal(verified?.reviewedReferralV3Elf, false);
  assert.throws(() => assertEngineDeploymentMatchesServedAbi(verified, false),
    /coordinated V4 engine and IDL rollout/);
  f.programData.data[f.programData.data.length - 1] = 1;
  const changedHash = createHash("sha256").update(f.programData.data).digest("hex");
  const changed = await verifyStartupProgramData(f.connection, programId,
    "devnet", changedHash);
  assert.equal(changed?.stagedReferralV4Elf, false,
    "nonzero post-ELF bytes are not the staged deployment");
});

test("Devnet startup rejects a changed byte anywhere in the full ProgramData account", async () => {
  const f = fixture();
  f.programData.data[49] = 1;
  await assert.rejects(verifyStartupProgramData(f.connection, programId, "devnet", f.sha256),
    /ProgramData SHA-256 does not match/);
});

test("Devnet startup rejects an invalid Program account or ProgramData link", async () => {
  const invalidProgram = fixture();
  invalidProgram.program.executable = false;
  await assert.rejects(verifyStartupProgramData(invalidProgram.connection, programId, "devnet", invalidProgram.sha256),
    /not a finalized upgradeable deployment/);

  const invalidLink = fixture();
  Keypair.generate().publicKey.toBuffer().copy(invalidLink.program.data, 4);
  await assert.rejects(verifyStartupProgramData(invalidLink.connection, programId, "devnet", invalidLink.sha256),
    /ProgramData address does not match/);
});

test("Devnet startup rejects invalid or unavailable ProgramData", async () => {
  const wrongOwner = fixture();
  wrongOwner.programData.owner = Keypair.generate().publicKey;
  await assert.rejects(verifyStartupProgramData(wrongOwner.connection, programId, "devnet", wrongOwner.sha256),
    /not a finalized upgradeable loader account/);

  const wrongType = fixture();
  wrongType.programData.data.writeUInt32LE(1, 0);
  await assert.rejects(verifyStartupProgramData(wrongType.connection, programId, "devnet", wrongType.sha256),
    /not a finalized upgradeable loader account/);
});

test("localnet fixture does not require a pin or ProgramData RPC reads", async () => {
  const f = fixture();
  await verifyStartupProgramData(f.connection, programId, "localnet", undefined);
  assert.equal(f.calls.length, 0);
});
