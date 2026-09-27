import { PublicKey, type Connection } from "@solana/web3.js";
import { decodePlayBetAccount } from "./play-bet-account.ts";

export type FinalizedPlayCashout =
  | { kind: "recorded"; requestedBps: number }
  | { kind: "unrecorded" | "unknown" };

/** A failed wallet transaction is not proof that another cashout missed.
 * Only an exact, finalized PlayBet owned by the reviewed program can confirm
 * that a relay or wallet request was recorded. A missing or bad read is unknown. */
export async function readFinalizedPlayCashout(
  connection: Pick<Connection, "getAccountInfoAndContext">,
  programId: PublicKey,
  betAddress: PublicKey,
  roundAddress: PublicKey,
  player: PublicKey,
): Promise<FinalizedPlayCashout> {
  try {
    const [expected, bump] = PublicKey.findProgramAddressSync(
      [new TextEncoder().encode("play_bet"), roundAddress.toBytes(), player.toBytes()], programId,
    );
    if (!expected.equals(betAddress)) return { kind: "unknown" };
    const response = await connection.getAccountInfoAndContext(betAddress, "finalized");
    const account = response.value;
    if (!account || !account.owner.equals(programId) || account.executable) return { kind: "unknown" };
    const bet = decodePlayBetAccount(account.data);
    if (!bet.round.equals(roundAddress) || !bet.player.equals(player) || bet.bump !== bump ||
        bet.maxCashoutBps < 10_000 || bet.maxCashoutBps > 1_000_000 ||
        bet.requestedBps > bet.maxCashoutBps) return { kind: "unknown" };
    if (bet.requestedBps === 0) return { kind: "unrecorded" };
    if (bet.requestedBps < 10_000 || BigInt(bet.cashoutSlot) === 0n) return { kind: "unknown" };
    return { kind: "recorded", requestedBps: bet.requestedBps };
  } catch {
    return { kind: "unknown" };
  }
}
