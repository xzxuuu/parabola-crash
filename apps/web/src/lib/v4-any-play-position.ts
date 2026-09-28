import { PublicKey, type Connection } from "@solana/web3.js";
import { inspectV4PlayPositionSnapshot, v4PlayPositionAddresses,
  type V4PlayPositionRead } from "./v4-play-position.ts";
import { inspectV4UnboundPositionSnapshot,
  type V4UnboundPositionRead } from "./v4-unbound-position.ts";

export type V4AnyPlayPosition =
  | (V4PlayPositionRead & Readonly<{ route: "referral" }>)
  | (V4UnboundPositionRead & Readonly<{ route: "unbound" }>);

/** Query both canonical PlayBet variants in one account bank. A binding can
 * be added later, so historical legacy and referral bets must both recover. */
export async function readV4AnyPlayPositions(input: {
  connection: Pick<Connection, "getGenesisHash" |
    "getMultipleAccountsInfoAndContext">;
  programId: PublicKey;
  owner: PublicKey;
  roundId: bigint;
  expectedGenesisHash: string;
  commitment?: "processed" | "finalized";
}): Promise<readonly V4AnyPlayPosition[]> {
  const { connection, programId, owner, roundId } = input;
  const commitment = input.commitment ?? "finalized";
  if (!input.expectedGenesisHash ||
      (commitment !== "processed" && commitment !== "finalized")) {
    throw new Error("V4 Play position route identity is invalid.");
  }
  const { round, address: referral } = v4PlayPositionAddresses(
    programId, owner, roundId);
  const legacy = PublicKey.findProgramAddressSync([
    Buffer.from("play_bet"), round.toBytes(), owner.toBytes(),
  ], programId)[0];
  const [genesis, snapshot] = await Promise.all([
    connection.getGenesisHash(),
    connection.getMultipleAccountsInfoAndContext([round, referral, legacy],
      commitment),
  ]);
  if (genesis !== input.expectedGenesisHash ||
      !Number.isSafeInteger(snapshot.context.slot) ||
      snapshot.context.slot < 0 || snapshot.value.length !== 3) {
    throw new Error("V4 Play position account bank is invalid.");
  }
  const common = { programId, owner, roundId,
    roundAccount: snapshot.value[0], observedSlot: snapshot.context.slot,
    commitment };
  const [referralPosition, legacyPosition] = await Promise.all([
    inspectV4PlayPositionSnapshot({ ...common,
      playBetAccount: snapshot.value[1] }),
    inspectV4UnboundPositionSnapshot({ ...common,
      playBetAccount: snapshot.value[2] }),
  ]);
  return Object.freeze([
    Object.freeze({ ...referralPosition, route: "referral" as const }),
    Object.freeze({ ...legacyPosition, route: "unbound" as const }),
  ]);
}
