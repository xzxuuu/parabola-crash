import assert from "node:assert/strict";
import test from "node:test";
import {
  assertWagerModeAvailable, availableWagerModes, canAdvertiseReferralWagers,
  type VerifiedWagerRoutes,
} from "./referral-wager-mode.ts";

test("V2 exposes only standard wagers even if the engine advertises a campaign", () => {
  const advertised = { enabled: true, rewardsEnabled: true, campaign: { acceptingWagers: true } };
  assert.deepEqual(availableWagerModes("wallet", null), ["standard"]);
  assert.deepEqual(availableWagerModes("play-balance", null), ["standard"]);
  assert.equal(canAdvertiseReferralWagers(advertised, null), false);
  assert.doesNotThrow(() => assertWagerModeAvailable("standard", "wallet", null));
  assert.throws(() => assertWagerModeAvailable("referral-v4", "wallet", null), /unavailable/);
  assert.throws(() => assertWagerModeAvailable("referral-v4", "play-balance", null), /unavailable/);
});

test("an unbranded server route claim cannot enable a V4 wager", () => {
  const routes = { wallet: true, playBalance: true } as VerifiedWagerRoutes;
  assert.deepEqual(availableWagerModes("wallet", routes), ["standard"]);
  assert.deepEqual(availableWagerModes("play-balance", routes), ["standard"]);
  assert.throws(() => assertWagerModeAvailable("referral-v4", "wallet", routes), /unavailable/);
  assert.throws(() => assertWagerModeAvailable("referral-v4", "play-balance", routes), /unavailable/);
  assert.equal(canAdvertiseReferralWagers({ enabled: true, rewardsEnabled: true, campaign: { acceptingWagers: true } }, routes), false);
  assert.equal(canAdvertiseReferralWagers({ enabled: false, rewardsEnabled: true, campaign: { acceptingWagers: true } }, routes), false);
  assert.equal(canAdvertiseReferralWagers({ enabled: true, rewardsEnabled: false, campaign: { acceptingWagers: true } }, routes), false);
  assert.equal(canAdvertiseReferralWagers({ enabled: true, rewardsEnabled: true, campaign: { acceptingWagers: false } }, routes), false);
});
