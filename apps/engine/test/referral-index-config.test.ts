import assert from "node:assert/strict";
import test from "node:test";
import { referralIndexConfig } from "../src/referral-index-config.ts";
import type { CampaignPolicy } from "../src/referral-campaign.ts";

const policy = { network: "devnet", startsAtSlot: 1200n } as CampaignPolicy;
const programData = {
  programDataSha256: "a".repeat(64), reviewedReferralV3Elf: true,
  stagedReferralV4Elf: false, deploymentSlot: 1000,
};

test("Devnet index begins after the reviewed ProgramData upgrade block", () => {
  assert.deepEqual(referralIndexConfig(policy, programData, "1001", undefined), {
    activationSlot: 1001, reviewedProgramDataSha256: "a".repeat(64),
  });
  assert.throws(() => referralIndexConfig(policy, programData, "1000", undefined),
    /slot after the reviewed V3 upgrade/);
  assert.throws(() => referralIndexConfig(policy, programData, "1002", undefined),
    /slot after the reviewed V3 upgrade/);
  assert.throws(() => referralIndexConfig(policy, { ...programData, reviewedReferralV3Elf: false },
    "1001", undefined), /reviewed V3 upgrade/);
});

test("index configuration rejects inferred, malformed, and post-campaign starts", () => {
  for (const value of [undefined, "", "001000", "1e3", "-1", "9007199254740992"]) {
    assert.throws(() => referralIndexConfig(policy, programData, value, undefined));
  }
  assert.throws(() => referralIndexConfig({ ...policy, startsAtSlot: 999n },
    programData, "1001", undefined), /no later than campaign start/);
});

test("localnet fixture requires an explicit build pin", () => {
  const localPolicy = { ...policy, network: "localnet" } as CampaignPolicy;
  assert.throws(() => referralIndexConfig(localPolicy, null, "0", undefined), /localnet build/);
  assert.deepEqual(referralIndexConfig(localPolicy, null, "0", "B".repeat(64)), {
    activationSlot: 0, reviewedProgramDataSha256: "b".repeat(64),
  });
});
