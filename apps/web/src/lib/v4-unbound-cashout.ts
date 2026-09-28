import { multiplierAtSlot } from "@crash/fairness";
import { PublicKey, Transaction, TransactionInstruction,
  type Connection } from "@solana/web3.js";
import { decodePlaySessionGrant, playSessionPda,
  type InMemoryPlaySession, type V4PreparedSponsoredCashout }
  from "./play-session.ts";
import type { V4RouteReview } from "./referral-v4-route-preflight.ts";
import { inspectV4UnboundPositionSnapshot }
  from "./v4-unbound-position.ts";

type CashoutRpc = Pick<Connection, "getGenesisHash" |
  "getMultipleAccountsInfoAndContext" | "getSlot" |
  "getBlockHeight" | "getLatestBlockhash">;
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const U64_MAX = 0xffff_ffff_ffff_ffffn;
const u64 = (data: Uint8Array, offset: number) =>
  Buffer.from(data).readBigUInt64LE(offset);
async function sha256(bytes: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes));
  return Buffer.from(hash).toString("hex");
}

/** Prepare one delegate-signed legacy cashout from a single processed-bank
 * account batch. The ticket service independently certifies two RPCs before
 * it may sponsor the exact bytes; inclusion slot still sets the multiplier. */
export async function prepareV4UnboundSponsoredCashout(input: {
  connection: CashoutRpc;
  review: V4RouteReview;
  session: InMemoryPlaySession;
  sponsor: PublicKey;
  roundId: bigint;
  minimumRemainingSlots?: bigint;
}): Promise<V4PreparedSponsoredCashout> {
  const { connection, review, session, sponsor, roundId } = input;
  const lead = input.minimumRemainingSlots ?? 3n;
  const program = review.programId;
  if (!session.programId.equals(program) ||
      session.genesisHash !== review.genesisHash ||
      sponsor.equals(PublicKey.default) || sponsor.equals(session.owner) ||
      sponsor.equals(session.delegate) ||
      typeof roundId !== "bigint" || roundId < 0n || roundId > U64_MAX ||
      typeof lead !== "bigint" || lead < 2n || lead > 100n ||
      !/^[a-f0-9]{64}$/.test(review.reviewedProgramDataSha256) ||
      !/^[a-f0-9]{64}$/.test(review.reviewedIdlSha256) ||
      await sha256(review.idlBytes) !== review.reviewedIdlSha256) {
    throw new Error("V4 unbound cashout release identity is invalid.");
  }
  let idl: Parameters<typeof decodePlaySessionGrant>[0];
  try { idl = JSON.parse(new TextDecoder().decode(review.idlBytes)); }
  catch { throw new Error("V4 unbound cashout IDL is invalid."); }
  const instructions = idl.instructions?.filter((item) =>
    item.name === "request_play_cashout") ?? [];
  const disc = Buffer.from(await crypto.subtle.digest("SHA-256",
    new TextEncoder().encode("global:request_play_cashout"))).subarray(0, 8);
  if (idl.address !== program.toBase58() ||
      idl.metadata?.name !== "crash_bankroll" ||
      instructions.length !== 1 ||
      JSON.stringify(instructions[0]?.discriminator) !==
        JSON.stringify([...disc]) ||
      JSON.stringify(instructions[0]?.accounts?.map((item) =>
        "accounts" in item ? null : [item.name,
          !!item.writable, !!item.signer])) !== JSON.stringify([
            ["round", false, false], ["play_bet", true, false],
            ["session", false, false], ["authority", false, true],
            ["sponsor", true, true],
          ]) || instructions[0]?.args?.length !== 0) {
    throw new Error("V4 unbound cashout ABI differs from the reviewed IDL.");
  }
  const seed = Buffer.alloc(8);
  seed.writeBigUInt64LE(roundId);
  const round = PublicKey.findProgramAddressSync([
    Buffer.from("round"), seed], program)[0];
  const playBet = PublicKey.findProgramAddressSync([
    Buffer.from("play_bet"), round.toBytes(), session.owner.toBytes()],
    program)[0];
  const sessionAddress = playSessionPda(program, session.owner);
  const programDataAddress = PublicKey.findProgramAddressSync([
    program.toBytes()], LOADER)[0];
  const [genesis, snapshot, tip, blockHeight, latest] = await Promise.all([
    connection.getGenesisHash(),
    connection.getMultipleAccountsInfoAndContext([
      program, programDataAddress, round, playBet, sessionAddress,
    ], { commitment: "processed" }),
    connection.getSlot("processed"),
    connection.getBlockHeight("processed"),
    connection.getLatestBlockhash("processed"),
  ]);
  const bank = snapshot.context.slot;
  if (genesis !== review.genesisHash ||
      !Number.isSafeInteger(bank) || bank < 0 ||
      !Number.isSafeInteger(tip) || tip < bank || tip - bank > 3 ||
      !Number.isSafeInteger(blockHeight) || blockHeight < 0 ||
      !Number.isSafeInteger(latest.lastValidBlockHeight) ||
      latest.lastValidBlockHeight <= blockHeight + 20 ||
      snapshot.value.length !== 5) {
    throw new Error("V4 unbound cashout account bank or blockhash is stale.");
  }
  const [programInfo, dataInfo, roundInfo, betInfo, sessionInfo] = snapshot.value;
  if (!programInfo || !programInfo.executable ||
      !programInfo.owner.equals(LOADER) ||
      programInfo.data.length !== 36 ||
      programInfo.data.readUInt32LE(0) !== 2 ||
      !programInfo.data.subarray(4, 36).equals(
        programDataAddress.toBuffer()) ||
      !dataInfo || dataInfo.executable ||
      !dataInfo.owner.equals(LOADER) ||
      dataInfo.data.length <= 45 ||
      dataInfo.data.readUInt32LE(0) !== 3 ||
      u64(dataInfo.data, 4) > BigInt(bank) ||
      await sha256(dataInfo.data) !== review.reviewedProgramDataSha256) {
    throw new Error("V4 unbound cashout ProgramData changed.");
  }
  const position = await inspectV4UnboundPositionSnapshot({
    programId: program, owner: session.owner, roundId,
    roundAccount: roundInfo, playBetAccount: betInfo,
    observedSlot: bank, commitment: "processed",
  });
  if (position.kind !== "present" ||
      position.roundState !== "open" || position.outcome !== "open" ||
      !position.delegate.equals(session.delegate) ||
      !position.sponsor.equals(sponsor)) {
    throw new Error("V4 unbound cashout needs an open delegated PlayBet.");
  }
  const grant = decodePlaySessionGrant(idl, program, session.owner,
    sessionAddress, sessionInfo);
  const projected = BigInt(tip) + lead;
  if (!grant.active || !grant.delegate.equals(session.delegate) ||
      grant.expiresAtSlot < projected ||
      BigInt(tip) <= position.startSlot ||
      projected > position.endSlot ||
      multiplierAtSlot(String(position.startSlot), String(projected),
        String(position.endSlot)) > position.maxCashoutBps) {
    throw new Error("V4 unbound cashout session or cap window closed.");
  }
  try {
    if (new PublicKey(latest.blockhash).toBase58() !== latest.blockhash) {
      throw new Error("noncanonical");
    }
  } catch { throw new Error("V4 unbound cashout blockhash is invalid."); }
  session.activate(grant, BigInt(tip));
  const transaction = new Transaction().add(new TransactionInstruction({
    programId: program, data: disc,
    keys: [
      { pubkey: round, isWritable: false, isSigner: false },
      { pubkey: playBet, isWritable: true, isSigner: false },
      { pubkey: sessionAddress, isWritable: false, isSigner: false },
      { pubkey: session.delegate, isWritable: false, isSigner: true },
      { pubkey: sponsor, isWritable: true, isSigner: true },
    ],
  }));
  const signed = await session.prepareSponsoredTransaction({
    transaction, sponsor, blockhash: latest.blockhash,
    lastValidBlockHeight: latest.lastValidBlockHeight,
    observedSlot: BigInt(tip), observedGenesisHash: genesis,
    grant, minRemainingSlots: lead,
    action: { kind: "cashout", round,
      roundStartSlot: position.startSlot,
      roundEndSlot: position.endSlot,
      betMaxCashoutBps: position.maxCashoutBps,
      betRequestedBps: position.requestedBps },
  });
  const bytes = Uint8Array.from(signed.serializedTransaction);
  if (bytes.length === 0 || bytes.length > 1_232) {
    throw new Error("V4 unbound cashout transaction is oversized.");
  }
  return Object.freeze({ kind: "source-only-v4-cashout-candidate",
    serializedTransaction: bytes,
    transactionBase64: Buffer.from(bytes).toString("base64"),
    signedTransactionSha256: await sha256(bytes),
    round, playBet, sponsor, owner: session.owner,
    delegate: session.delegate,
    lastValidBlockHeight: latest.lastValidBlockHeight });
}
