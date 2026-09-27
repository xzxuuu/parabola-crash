import assert from "node:assert/strict";
import test from "node:test";
import { isBetAlreadySettledError } from "./claim-error.ts";

test("recognizes the program's already settled race without masking other errors", () => {
  assert.equal(isBetAlreadySettledError(new Error("Transaction simulation failed: custom program error: 0x1796")), true);
  assert.equal(isBetAlreadySettledError({ error: { errorCode: { code: "BetAlreadySettled", number: 6038 } } }), true);
  assert.equal(isBetAlreadySettledError(new Error("Transaction simulation failed: insufficient funds")), false);
  assert.equal(isBetAlreadySettledError(new Error("User rejected the request")), false);
});
