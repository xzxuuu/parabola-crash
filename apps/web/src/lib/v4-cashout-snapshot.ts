import type { Idl } from "@coral-xyz/anchor";
import { PublicKey, type Connection } from "@solana/web3.js";
import { decodePlaySessionGrant, playSessionPda,
  type V4SponsoredCashoutInput } from "./play-session.ts";
import { readFreshV4ProcessedSnapshot } from "./v4-processed-snapshot.ts";

type SnapshotRpc = Pick<Connection,
  "getGenesisHash" | "getMultipleAccountsInfoAndContext" |
  "getSlot" | "getBlockHeight" | "getLatestBlockhash">;

/** One processed-bank account batch supplies Round, PlayBetV4, and the
 * delegated session. Independent tip/blockhash reads are checked for obvious
 * regression; the engine still certifies two RPCs before it issues a ticket. */
export async function readV4CashoutSnapshot(input: {
  connection: SnapshotRpc;
  idl: Idl;
  programId: PublicKey;
  owner: PublicKey;
  sponsor: PublicKey;
  roundId: bigint;
  expectedGenesisHash: string;
  minRemainingSlots?: bigint;
}): Promise<V4SponsoredCashoutInput> {
  const { connection, idl, programId, owner, sponsor, roundId } = input;
  if (typeof roundId !== "bigint" || roundId < 0n ||
      roundId > 0xffff_ffff_ffff_ffffn ||
      idl.address !== programId.toBase58() ||
      typeof input.expectedGenesisHash !== "string" ||
      input.expectedGenesisHash.length === 0) {
    throw new Error("V4 cashout snapshot identity is invalid.");
  }
  const seed = new Uint8Array(8);
  new DataView(seed.buffer).setBigUint64(0, roundId, true);
  const round = PublicKey.findProgramAddressSync([
    new TextEncoder().encode("round"), seed,
  ], programId)[0];
  const playBet = PublicKey.findProgramAddressSync([
    new TextEncoder().encode("play_bet_v4"), round.toBytes(), owner.toBytes(),
  ], programId)[0];
  const session = playSessionPda(programId, owner);
  const [genesisHash, fresh, blockHeight, blockhash] = await Promise.all([
    connection.getGenesisHash(),
    // Sample the tip after the response, as on the unbound path. A parallel
    // tip can finish before a newer bank and reject a valid early ticket.
    readFreshV4ProcessedSnapshot(connection, [round, playBet, session], 3),
    connection.getBlockHeight("processed"),
    connection.getLatestBlockhash("processed"),
  ]);
  const { snapshot: accounts, tip: slot } = fresh;
  if (genesisHash !== input.expectedGenesisHash) {
    throw new Error("V4 cashout RPC network differs from the session.");
  }
  if (!Number.isSafeInteger(accounts.context.slot) ||
      !Number.isSafeInteger(slot) ||
      !Number.isSafeInteger(blockHeight) ||
      slot < accounts.context.slot ||
      slot - accounts.context.slot > 3 ||
      blockHeight < 0 ||
      !Array.isArray(accounts.value) || accounts.value.length !== 3) {
    throw new Error("V4 cashout RPC snapshot is incomplete or regressed.");
  }
  const grant = decodePlaySessionGrant(idl, programId, owner, session,
    accounts.value[2]);
  return {
    sponsor, roundId,
    roundAccount: accounts.value[0],
    playBetAccount: accounts.value[1],
    accountContextSlot: accounts.context.slot,
    grant, observedSlot: BigInt(slot), observedBlockHeight: blockHeight,
    observedGenesisHash: genesisHash,
    blockhash: blockhash.blockhash,
    lastValidBlockHeight: blockhash.lastValidBlockHeight,
    minRemainingSlots: input.minRemainingSlots,
  };
}
