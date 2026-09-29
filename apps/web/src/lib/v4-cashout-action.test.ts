import assert from "node:assert/strict";
import test from "node:test";
import { Keypair } from "@solana/web3.js";
import { InMemoryPlaySession } from "./play-session.ts";
import { chooseV4CashoutAction } from "./v4-cashout-action.ts";

test("prepared session ticket makes the popup-free request primary", () => {
  assert.equal(chooseV4CashoutAction({ flightOpen: true,
    currentFlow: true, ticketState: "ready", delegateReady: true }), "session");
});

test("an unready ticket uses the explicit owner-wallet route", () => {
  for (const state of ["idle", "expired", "closed"]) {
    assert.equal(chooseV4CashoutAction({ flightOpen: true,
      currentFlow: true, ticketState: state, delegateReady: true }), "wallet");
  }
  assert.equal(chooseV4CashoutAction({ flightOpen: true,
    currentFlow: false, ticketState: "ready", delegateReady: true }), "wallet");
});

test("closed windows and submitted clicks cannot request a second cashout", () => {
  assert.equal(chooseV4CashoutAction({ flightOpen: false,
    currentFlow: true, ticketState: "ready", delegateReady: true }), "closed");
  assert.equal(chooseV4CashoutAction({ flightOpen: true,
    currentFlow: true, ticketState: "clicked", delegateReady: true }), "pending");
});

test("a retained ready ticket uses wallet recovery until its delegate is freshly ready", () => {
  assert.equal(chooseV4CashoutAction({ flightOpen: true,
    currentFlow: true, ticketState: "ready", delegateReady: false }), "wallet");
  assert.equal(chooseV4CashoutAction({ flightOpen: true,
    currentFlow: true, ticketState: "clicked", delegateReady: false }), "pending");
  assert.equal(chooseV4CashoutAction({ flightOpen: false,
    currentFlow: true, ticketState: "clicked", delegateReady: false }), "pending");
});

test("exhausted wagering allowance still permits cashout, while local deactivation does not", () => {
  const owner = Keypair.generate().publicKey;
  const programId = Keypair.generate().publicKey;
  const session = new InMemoryPlaySession({ owner, programId,
    genesisHash: "cashout-action-devnet", expiresAtSlot: 1_000n,
    maxStake: 10_000_000n, maxCumulativeStake: 10_000_000n }, 100n);
  const grant = { owner, delegate: session.delegate, active: true,
    expiresAtSlot: 1_000n, maxStake: 10_000_000n,
    maxCumulativeStake: 10_000_000n, usedStake: 10_000_000n };
  try {
    assert.equal(session.canSign, false);
    session.activate(grant, 101n);
    assert.equal(grant.maxCumulativeStake - grant.usedStake, 0n);
    assert.equal(session.canSign, true);
    assert.equal(chooseV4CashoutAction({ flightOpen: true,
      currentFlow: true, ticketState: "ready", delegateReady: session.canSign }), "session");
    session.deactivate();
    assert.equal(chooseV4CashoutAction({ flightOpen: true,
      currentFlow: true, ticketState: "ready", delegateReady: session.canSign }), "wallet");
    session.activate(grant, 102n);
    assert.equal(session.canSign, true);
    session.dispose();
    assert.equal(session.canSign, false);
  } finally { session.dispose(); }
});
