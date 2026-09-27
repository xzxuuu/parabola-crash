import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertReferralV3ProofReady, referralProofIdlBytes } from "../src/referral-proof-guard.ts";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
function idl(checkedPayout: boolean): Buffer {
  const instruction = (name: string, args: Array<[string, string]>, accounts: string[]) => ({
    name, discriminator: [...createHash("sha256").update(`global:${name}`).digest().subarray(0, 8)],
    args: args.map(([arg, type]) => ({ name: arg, type })),
    accounts: accounts.map((account) => ({ name: account })),
  });
  return Buffer.from(JSON.stringify({ instructions: [
    instruction("place_bet", [["nonce", "u64"], ["stake", "u64"], ["max_cashout_bps", "u32"]],
      ["vault", "round", "bet", "player", "system_program"]),
    instruction("place_play_bet", [["stake", "u64"], ["max_cashout_bps", "u32"]],
      ["vault", "round", "play", "session", "play_bet", "delegate", "sponsor", "system_program"]),
    instruction("settle_bet", checkedPayout ? [["expected_payout", "u64"]] : [],
      ["vault", "exit_guard", "round", "bet", "player"]),
    instruction("settle_play_bet", checkedPayout ? [["expected_payout", "u64"]] : [],
      ["vault", "exit_guard", "round", "play_bet", "play"]),
    instruction("collect_fees", [["amount", "u64"]], ["vault", "fee_recipient"]),
  ] }));
}
const currentIdl = idl(false);
const candidateIdl = idl(true);

test("V3 direct proof cannot be selected with the live V2 IDL or an unreviewed deployment", () => {
  assert.throws(() => assertReferralV3ProofReady("devnet", {
    programDataSha256: "a".repeat(64), reviewedReferralV3Elf: false,
    stagedReferralV4Elf: false, deploymentSlot: 123,
  }, candidateIdl, sha256(candidateIdl), false), /reviewed V3 ProgramData/);
  assert.throws(() => assertReferralV3ProofReady("devnet", {
    programDataSha256: "a".repeat(64), reviewedReferralV3Elf: true,
    stagedReferralV4Elf: false, deploymentSlot: 123,
  }, currentIdl, sha256(currentIdl), false), /ABI mismatch: settle_bet/);
});

test("V3 direct proof requires the exact checked-payout IDL fingerprint", () => {
  assert.throws(() => assertReferralV3ProofReady("localnet", null, candidateIdl,
    sha256(candidateIdl), false), /explicit localnet enablement/);
  assert.throws(() => assertReferralV3ProofReady("localnet", null, candidateIdl,
    "0".repeat(64), true), /does not match/);
  assert.equal(assertReferralV3ProofReady("localnet", null, candidateIdl,
    sha256(candidateIdl), true), "v3-direct");
});

test("V3 direct proof rejects an IDL with a forged instruction discriminator", () => {
  const malformed = JSON.parse(candidateIdl.toString("utf8"));
  malformed.instructions.find((ix: { name: string }) => ix.name === "settle_bet").discriminator[0] ^= 1;
  const bytes = Buffer.from(JSON.stringify(malformed));
  assert.throws(() => assertReferralV3ProofReady("localnet", null, bytes,
    sha256(bytes), true), /ABI mismatch: settle_bet/);
});

test("a staged proof IDL override is restricted to an absolute localnet path", () => {
  const directory = mkdtempSync(join(tmpdir(), "referral-proof-idl-"));
  const path = join(directory, "v3.json");
  try {
    writeFileSync(path, candidateIdl);
    assert.throws(() => referralProofIdlBytes("devnet", path), /only as an absolute localnet path/);
    assert.throws(() => referralProofIdlBytes("localnet", "v3.json"), /only as an absolute localnet path/);
    assert.deepEqual(referralProofIdlBytes("localnet", path), candidateIdl);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
