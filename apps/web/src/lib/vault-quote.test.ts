import assert from "node:assert/strict";
import test from "node:test";
import { quoteVaultDeposit, quoteVaultWithdrawal, vaultNav } from "./vault-quote.ts";

const empty = {
  lamports: 1_000_000n,
  rentReserve: 1_000_000n,
  unsettledStakes: 0n,
  accruedFees: 0n,
  operatorBond: 0n,
  totalShares: 0n,
};

test("empty vault mints one share per lamport with a signed minimum", () => {
  assert.deepEqual(quoteVaultDeposit(empty, 1_000_000_000n), {
    nav: 0n, quoted: 1_000_000_000n, minimum: 995_000_000n, immediateRedeemable: 1_000_000_000n,
  });
});

test("deposit and withdrawal mirror the on-chain virtual-unit floor formula", () => {
  const input = { ...empty, lamports: 2_400_000_000n + empty.rentReserve, totalShares: 2_000_000_000n };
  const deposit = quoteVaultDeposit(input, 100_000_000n);
  assert.equal(deposit.quoted, 100_000_000n * 2_000_000_001n / 2_400_000_001n);
  const withdrawal = quoteVaultWithdrawal(input, 100_000_000n);
  assert.equal(withdrawal.quoted, 100_000_000n * 2_400_000_001n / 2_000_000_001n);
  assert.ok(deposit.minimum <= deposit.quoted && withdrawal.minimum <= withdrawal.quoted);
});

test("direct donation changes the quote and never authorizes zero output", () => {
  const donated = { ...empty, lamports: empty.rentReserve + 500_000_001n, totalShares: 1n };
  const quote = quoteVaultDeposit(donated, 1_000_000_000n);
  assert.equal(quote.quoted, 3n);
  assert.equal(quote.minimum, 3n);
  assert.equal(quote.immediateRedeemable, 900_000_001n);
  assert.equal(vaultNav(donated), 500_000_001n);
});

test("donated empty vault refuses deposits that would mint zero shares", () => {
  assert.throws(() => quoteVaultDeposit({ ...empty, lamports: empty.rentReserve + 1_000_000_000n }, 10_000_000n), /no usable shares/);
});

test("inconsistent vault accounting fails closed", () => {
  assert.throws(() => vaultNav({ ...empty, operatorBond: 1n }), /inconsistent/);
  assert.throws(() => quoteVaultWithdrawal(empty, 1n), /shares held/);
});
