import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import type { Idl } from "@coral-xyz/anchor";
import { Keypair, PublicKey, SystemProgram, type Connection } from "@solana/web3.js";
import {
  assertBindingCapability, assertReferralBindingIdl, bindReferrerInstruction,
  parseBindingCapability, readFinalizedReferralBinding, referralBindingPda,
} from "./referral-onchain.ts";

const idl = JSON.parse(readFileSync(new URL("../../public/idl/crash_bankroll.referral.preview.json", import.meta.url), "utf8")) as Idl;
const generatedIdlPath = new URL("../../../../target/idl/crash_bankroll.json", import.meta.url);
const programId = Keypair.generate().publicKey;
const owner = Keypair.generate().publicKey;
const referrer = Keypair.generate().publicKey;
const genesisHash = "test-cluster-genesis";

function accountData(savedOwner = owner, savedReferrer = referrer, slot = 400n): Uint8Array {
  const data = new Uint8Array(81);
  data.set([22, 207, 5, 244, 67, 215, 130, 156], 0);
  data.set(savedOwner.toBytes(), 8);
  data.set(savedReferrer.toBytes(), 40);
  for (let i = 0; i < 8; i += 1) data[72 + i] = Number(slot >> BigInt(i * 8) & 0xffn);
  data[80] = referralBindingPda(programId, owner)[1];
  return data;
}

function rpc(data: Uint8Array | null, network = genesisHash, accountOwner = programId) {
  return {
    getGenesisHash: async () => network,
    getAccountInfoAndContext: async (address: PublicKey, commitment: string) => {
      assert.equal(address.toBase58(), referralBindingPda(programId, owner)[0].toBase58());
      assert.equal(commitment, "finalized");
      return { context: { slot: 500 }, value: data ? { data, owner: accountOwner } : null };
    },
  } as unknown as Pick<Connection, "getGenesisHash" | "getAccountInfoAndContext">;
}

test("binding capability and generated ABI gate the wallet instruction", () => {
  const enabled = parseBindingCapability({ version: 1, enabled: true, reason: "", programId: programId.toBase58(), genesisHash });
  assert.doesNotThrow(() => assertBindingCapability(enabled, programId, genesisHash));
  assert.throws(() => assertBindingCapability(enabled, programId, "other-network"), /do not match/);
  assert.throws(() => assertBindingCapability({ ...enabled, enabled: false, reason: "Not deployed" }, programId, genesisHash), /Not deployed/);
  assertReferralBindingIdl(idl);
  assert.throws(() => assertReferralBindingIdl({ ...idl, instructions: idl.instructions.filter((item) => item.name !== "bind_referrer") }), /does not match/);
  const wrongSeeds = structuredClone(idl);
  const bind = wrongSeeds.instructions.find((item) => item.name === "bind_referrer");
  if (!bind) throw new Error("binding instruction missing");
  (bind.accounts[0] as { pda?: { seeds: unknown[] } }).pda = { seeds: [] };
  assert.throws(() => assertReferralBindingIdl(wrongSeeds), /does not match/);
  const instruction = bindReferrerInstruction(idl, programId, owner, referrer);
  assert.equal(instruction.programId.toBase58(), programId.toBase58());
  assert.deepEqual(instruction.keys.map((item) => [item.pubkey.toBase58(), item.isSigner, item.isWritable]), [
    [referralBindingPda(programId, owner)[0].toBase58(), false, true],
    [owner.toBase58(), true, true],
    [SystemProgram.programId.toBase58(), false, false],
  ]);
  assert.deepEqual([...instruction.data], [45, 172, 18, 187, 3, 160, 196, 176, ...referrer.toBytes()]);
  assert.throws(() => bindReferrerInstruction(idl, programId, owner, owner), /cannot refer itself/);
});

test("tracked referral preview matches the generated contract binding ABI", { skip: !existsSync(generatedIdlPath) }, () => {
  const generated = JSON.parse(readFileSync(generatedIdlPath, "utf8")) as Idl;
  for (const [key, name] of [["instructions", "bind_referrer"], ["accounts", "ReferralBinding"], ["types", "ReferralBinding"]] as const) {
    const current = idl[key]?.find((item) => item.name === name);
    const fromContract = generated[key]?.find((item) => item.name === name);
    assert.deepEqual(current, fromContract);
  }
});

test("only a finalized program-owned PDA with matching owner and layout establishes referral eligibility", async () => {
  const proof = await readFinalizedReferralBinding(rpc(accountData()), programId, owner, genesisHash);
  assert.equal(proof?.referrer, referrer.toBase58());
  assert.equal(proof?.boundAtSlot, "400");
  assert.equal(proof?.finalizedThroughSlot, "500");
  assert.equal(await readFinalizedReferralBinding(rpc(null), programId, owner, genesisHash), null);
  await assert.rejects(readFinalizedReferralBinding(rpc(accountData(), "wrong-network"), programId, owner, genesisHash), /network changed/);
  await assert.rejects(readFinalizedReferralBinding(rpc(accountData(), genesisHash, Keypair.generate().publicKey), programId, owner, genesisHash), /unexpected owner or layout/);
  await assert.rejects(readFinalizedReferralBinding(rpc(accountData(Keypair.generate().publicKey)), programId, owner, genesisHash), /does not match/);
  await assert.rejects(readFinalizedReferralBinding(rpc(accountData(owner, owner)), programId, owner, genesisHash), /does not match/);
  await assert.rejects(readFinalizedReferralBinding(rpc(accountData(owner, referrer, 501n)), programId, owner, genesisHash), /does not match/);
});
