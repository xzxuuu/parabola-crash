import { SystemProgram, type AccountInfo } from "@solana/web3.js";

/** V4 payable referrals use a funded System wallet as the immutable recipient.
 * This is a pre-signing UX check; the program rechecks at wager placement. */
export function assertPayableReferralAccount(
  account: AccountInfo<Buffer> | null,
  minimumBalanceLamports: number,
): void {
  if (!Number.isSafeInteger(minimumBalanceLamports) || minimumBalanceLamports < 1) {
    throw new Error("Could not verify the recipient's rent requirement. Try again.");
  }
  if (!account || !account.owner.equals(SystemProgram.programId) || account.executable ||
      account.data.length !== 0 ||
      !Number.isSafeInteger(account.lamports) || account.lamports < minimumBalanceLamports) {
    throw new Error("This invite cannot receive V4 referral awards. Ask the referrer to use a funded SOL wallet address before locking it.");
  }
}
