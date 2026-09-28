import assert from "node:assert/strict";
import test from "node:test";
import { shouldReleaseV4PlayFlow } from "./v4-play-flow-release.ts";

test("a missing journal entry cannot discard an in-flight placement", () => {
  assert.equal(shouldReleaseV4PlayFlow({ journalKind: "none",
    positionKind: "missing" }), false);
  assert.equal(shouldReleaseV4PlayFlow({ journalKind: "processing",
    positionKind: "missing" }), false);
  assert.equal(shouldReleaseV4PlayFlow({ journalKind: "signed",
    positionKind: "missing" }), false);
});

test("only a terminal sponsor result or settled on-chain bet releases a flow", () => {
  for (const journalKind of ["finalized_failure", "proven_absent",
    "rent_recovered"]) {
    assert.equal(shouldReleaseV4PlayFlow({ journalKind,
      positionKind: "missing" }), true);
  }
  assert.equal(shouldReleaseV4PlayFlow({ journalKind: "finalized_success",
    positionKind: "present", outcome: "open" }), false);
  assert.equal(shouldReleaseV4PlayFlow({ journalKind: "none",
    positionKind: "present", outcome: "won" }), true);
});
