import assert from "node:assert/strict";
import test from "node:test";
import { chooseV4CashoutAction } from "./v4-cashout-action.ts";

test("prepared session ticket makes the popup-free request primary", () => {
  assert.equal(chooseV4CashoutAction({ flightOpen: true,
    currentFlow: true, ticketState: "ready" }), "session");
});

test("an unready ticket uses the explicit owner-wallet route", () => {
  for (const state of ["idle", "expired", "closed"]) {
    assert.equal(chooseV4CashoutAction({ flightOpen: true,
      currentFlow: true, ticketState: state }), "wallet");
  }
  assert.equal(chooseV4CashoutAction({ flightOpen: true,
    currentFlow: false, ticketState: "ready" }), "wallet");
});

test("closed windows and submitted clicks cannot request a second cashout", () => {
  assert.equal(chooseV4CashoutAction({ flightOpen: false,
    currentFlow: true, ticketState: "ready" }), "closed");
  assert.equal(chooseV4CashoutAction({ flightOpen: true,
    currentFlow: true, ticketState: "clicked" }), "pending");
});
