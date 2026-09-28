import { PublicKey, type AccountInfo, type Connection }
  from "@solana/web3.js";
import { inspectV4PlayPositionSnapshot,
  type V4PlayPositionRead } from "./v4-play-position.ts";
import { inspectV4UnboundPositionSnapshot,
  type V4UnboundPositionRead } from "./v4-unbound-position.ts";

type ProofRpc = Pick<Connection, "getAccountInfoAndContext" |
  "getMultipleAccountsInfoAndContext" | "getGenesisHash">;
type PresentReferral = Extract<V4PlayPositionRead, { kind: "present" }>;
type PresentUnbound = Extract<V4UnboundPositionRead, { kind: "present" }>;
export type V4BetProofRead = Readonly<{
  route: "referral"; position: PresentReferral;
  bet: AccountInfo<Buffer>; round: AccountInfo<Buffer>;
  contextSlot: number; genesisHash: string;
}> | Readonly<{
  route: "unbound"; position: PresentUnbound;
  bet: AccountInfo<Buffer>; round: AccountInfo<Buffer>;
  contextSlot: number; genesisHash: string;
}>;

/** The first finalized bet read discovers its immutable Round PDA. Both
 * account bytes used for proof then come from one later finalized bank. */
export async function readV4BetProof(input: {
  connection: ProofRpc;
  programId: PublicKey;
  address: PublicKey;
}): Promise<V4BetProofRead> {
  const { connection, programId, address } = input;
  if (programId.equals(PublicKey.default) ||
      address.equals(PublicKey.default)) {
    throw new Error("V4 bet proof identity is invalid.");
  }
  const [first, genesisHash] = await Promise.all([
    connection.getAccountInfoAndContext(address, "finalized"),
    connection.getGenesisHash(),
  ]);
  const initial = first.value;
  if (!Number.isSafeInteger(first.context.slot) || first.context.slot < 0 ||
      !initial || initial.executable || !initial.owner.equals(programId) ||
      ![186, 298].includes(initial.data.length) ||
      !genesisHash) {
    throw new Error("V4 PlayBet account or finalized context is invalid.");
  }
  const route = initial.data.length === 298 ? "referral" : "unbound";
  const roundAddress = new PublicKey(initial.data.subarray(8, 40));
  const owner = new PublicKey(initial.data.subarray(40, 72));
  if (roundAddress.equals(PublicKey.default) ||
      owner.equals(PublicKey.default)) {
    throw new Error("V4 PlayBet round or owner is invalid.");
  }
  const snapshot = await connection.getMultipleAccountsInfoAndContext([
    roundAddress, address,
  ], { commitment: "finalized", minContextSlot: first.context.slot });
  const slot = snapshot.context.slot;
  const [round, bet] = snapshot.value;
  if (!Number.isSafeInteger(slot) || slot < first.context.slot ||
      snapshot.value.length !== 2 || !round || !bet ||
      round.data.length !== 191 || bet.data.length !== initial.data.length ||
      !round.owner.equals(programId) || !bet.owner.equals(programId) ||
      round.executable || bet.executable ||
      !new PublicKey(bet.data.subarray(8, 40)).equals(roundAddress) ||
      !new PublicKey(bet.data.subarray(40, 72)).equals(owner)) {
    throw new Error("V4 bet and Round did not resolve in one finalized bank.");
  }
  const roundId = round.data.readBigUInt64LE(40);
  const common = { programId, owner, roundId,
    roundAccount: round, playBetAccount: bet,
    observedSlot: slot, commitment: "finalized" as const };
  if (route === "referral") {
    const position = await inspectV4PlayPositionSnapshot(common);
    if (position.kind !== "present" ||
        !position.address.equals(address) ||
        !position.round.equals(roundAddress)) {
      throw new Error("V4 referral bet address differs from its canonical PDA.");
    }
    return Object.freeze({ route, position, bet, round,
      contextSlot: slot, genesisHash });
  }
  const position = await inspectV4UnboundPositionSnapshot(common);
  if (position.kind !== "present" ||
      !position.address.equals(address) ||
      !position.round.equals(roundAddress)) {
    throw new Error("V4 standard bet address differs from its canonical PDA.");
  }
  return Object.freeze({ route, position, bet, round,
    contextSlot: slot, genesisHash });
}
