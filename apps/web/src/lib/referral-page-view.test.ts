import assert from "node:assert/strict";
import test from "node:test";
import { referralPageSections } from "./referral-page-view.ts";

test("the Invite route does not mix legacy activity into on-chain awards", () => {
  assert.deepEqual(referralPageSections("current"), {
    share: true, onchainBinding: true, awards: true, legacyActivity: false,
  });
  assert.deepEqual(referralPageSections("legacy"), {
    share: false, onchainBinding: false, awards: false, legacyActivity: true,
  });
});
