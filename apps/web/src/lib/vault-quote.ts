const U64_MAX = (1n << 64n) - 1n;
const BPS = 10_000n;

export type VaultQuoteInputs = {
  lamports: bigint;
  rentReserve: bigint;
  unsettledStakes: bigint;
  accruedFees: bigint;
  operatorBond: bigint;
  totalShares: bigint;
};

function u64(value: bigint, name: string): bigint {
  if (value < 0n || value > U64_MAX) throw new Error(`${name} is outside u64.`);
  return value;
}

function subtract(value: bigint, amount: bigint): bigint {
  if (amount > value) throw new Error("Vault accounting is inconsistent; refresh before signing.");
  return value - amount;
}

export function vaultNav(input: VaultQuoteInputs): bigint {
  let nav = u64(input.lamports, "Vault balance");
  nav = subtract(nav, u64(input.rentReserve, "Vault rent"));
  nav = subtract(nav, u64(input.unsettledStakes, "Unsettled stakes"));
  nav = subtract(nav, u64(input.accruedFees, "Accrued fees"));
  return subtract(nav, u64(input.operatorBond, "Operator bond"));
}

function minimumOutput(quoted: bigint, slippageBps: bigint): bigint {
  if (slippageBps < 0n || slippageBps >= BPS) throw new Error("Invalid quote protection.");
  // Round the minimum up so a positive quote never authorizes zero output.
  return (quoted * (BPS - slippageBps) + BPS - 1n) / BPS;
}

export function quoteVaultDeposit(input: VaultQuoteInputs, amount: bigint, slippageBps = 50n) {
  const nav = vaultNav(input);
  const shares = u64(input.totalShares, "Share supply");
  u64(amount, "Deposit amount");
  if (amount === 0n) throw new Error("Deposit amount must be greater than zero.");
  if (shares > 0n && nav === 0n) throw new Error("Vault has no equity backing its shares.");
  if (nav === U64_MAX || shares === U64_MAX) throw new Error("Vault quote exceeds u64.");
  const quoted = amount * (shares + 1n) / (nav + 1n);
  if (quoted === 0n || quoted > U64_MAX) throw new Error("Deposit would mint no usable shares.");
  const postNav = nav + amount;
  const postShares = shares + quoted;
  if (postNav > U64_MAX || postShares > U64_MAX) throw new Error("Deposit exceeds vault accounting limits.");
  const immediateRedeemable = quoted * (postNav + 1n) / (postShares + 1n);
  return { nav, quoted, minimum: minimumOutput(quoted, slippageBps), immediateRedeemable };
}

export function quoteVaultWithdrawal(input: VaultQuoteInputs, sharesToBurn: bigint, slippageBps = 50n) {
  const nav = vaultNav(input);
  const shares = u64(input.totalShares, "Share supply");
  u64(sharesToBurn, "Shares to withdraw");
  if (sharesToBurn === 0n || sharesToBurn > shares) throw new Error("Enter shares held by the vault.");
  if (nav === U64_MAX || shares === U64_MAX) throw new Error("Vault quote exceeds u64.");
  const quoted = sharesToBurn * (nav + 1n) / (shares + 1n);
  if (quoted === 0n || quoted > U64_MAX) throw new Error("Withdrawal would return no SOL.");
  return { nav, quoted, minimum: minimumOutput(quoted, slippageBps) };
}
