import assert from "node:assert/strict";
import test from "node:test";
import { assertV3CampaignCommandAllowed, assertV3PublicReferralAllowed,
} from "../src/referral-pilot-guard.ts";

test("Devnet cannot advertise or mutate a payable V3 campaign", () => {
  assert.throws(() => assertV3PublicReferralAllowed("devnet"), /disabled until V4/);
  for (const action of ["create", "enable", "record-funding", "record-fee-collection",
    "record-settlement", "close-epoch", "review", "approve", "reject", "record-payout"]) {
    assert.throws(() => assertV3CampaignCommandAllowed("devnet", action), /disabled pending V4/);
  }
  for (const action of ["status", "disable", "award", "index-catchup"]) {
    assert.doesNotThrow(() => assertV3CampaignCommandAllowed("devnet", action));
  }
});

test("localnet V3 pilot remains available for verifier and operator tests", () => {
  assert.doesNotThrow(() => assertV3PublicReferralAllowed("localnet"));
  assert.doesNotThrow(() => assertV3CampaignCommandAllowed("localnet", "close-epoch"));
});
