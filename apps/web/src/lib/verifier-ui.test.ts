import assert from "node:assert/strict";
import test from "node:test";
import { copyVerificationText, LatestVerificationRequest,
  verificationModeFromSearch } from "./verifier-ui.ts";

test("bet deep links select bet verification while ordinary links select rounds", () => {
  assert.equal(verificationModeFromSearch("?round=24"), "round");
  assert.equal(verificationModeFromSearch("?round=24&bet=Account123"), "bet");
  assert.equal(verificationModeFromSearch("?bet=%20"), "round");
});

test("only the newest verification request can publish a result", () => {
  const gate = new LatestVerificationRequest();
  const first = gate.begin();
  const second = gate.begin();
  assert.equal(gate.isCurrent(first), false);
  assert.equal(gate.isCurrent(second), true);
  gate.invalidate();
  assert.equal(gate.isCurrent(second), false);
});

test("clipboard denial reports failure without an unhandled rejection", async () => {
  assert.equal(await copyVerificationText(undefined, "proof"), false);
  assert.equal(await copyVerificationText({ writeText: async () => {
    throw new Error("clipboard denied");
  } }, "proof"), false);
  assert.equal(await copyVerificationText({ writeText: async () => {} }, "proof"), true);
});
