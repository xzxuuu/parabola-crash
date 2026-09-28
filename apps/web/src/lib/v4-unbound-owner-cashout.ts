import { multiplierAtSlot } from "@crash/fairness";
import { PublicKey, Transaction, TransactionInstruction,
  type Connection } from "@solana/web3.js";
import { decodePlaySessionGrant, playSessionPda }
  from "./play-session.ts";
import type { V4RouteReview } from "./referral-v4-route-preflight.ts";
import { inspectV4UnboundPositionSnapshot }
  from "./v4-unbound-position.ts";
import { readFreshV4ProcessedSnapshot } from "./v4-processed-snapshot.ts";

type OwnerRpc = Pick<Connection, "getGenesisHash" |
  "getMultipleAccountsInfoAndContext" | "getSlot" |
  "getBlockHeight" | "getLatestBlockhash">;
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const U64_MAX = 0xffff_ffff_ffff_ffffn;
const u64 = (data: Uint8Array, at: number) =>
  Buffer.from(data).readBigUInt64LE(at);
async function digest(bytes: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes));
  return Buffer.from(hash).toString("hex");
}

/** Wallet-approved recovery for a legacy V4 PlayBet. It remains usable when
 * the ephemeral delegate is lost or revoked. The owner pays this transaction
 * fee, and only the eventual inclusion slot determines its quote. */
export async function prepareV4UnboundOwnerCashout(input: {
  connection: OwnerRpc;
  review: V4RouteReview;
  owner: PublicKey;
  roundId: bigint;
  minimumRemainingSlots?: bigint;
}) {
  const { connection, review, owner, roundId } = input;
  const program = review.programId;
  const lead = input.minimumRemainingSlots ?? 3n;
  if (owner.equals(PublicKey.default) ||
      typeof roundId !== "bigint" || roundId < 0n || roundId > U64_MAX ||
      typeof lead !== "bigint" || lead < 2n || lead > 100n ||
      !review.genesisHash ||
      !/^[a-f0-9]{64}$/.test(review.reviewedProgramDataSha256) ||
      !/^[a-f0-9]{64}$/.test(review.reviewedIdlSha256) ||
      await digest(review.idlBytes) !== review.reviewedIdlSha256) {
    throw new Error("V4 unbound owner cashout release identity is invalid.");
  }
  let idl: Parameters<typeof decodePlaySessionGrant>[0];
  try { idl = JSON.parse(new TextDecoder().decode(review.idlBytes)); }
  catch { throw new Error("V4 unbound owner cashout IDL is invalid."); }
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
    throw new Error("V4 unbound owner cashout ABI differs from the reviewed IDL.");
  }
  const seed = Buffer.alloc(8);
  seed.writeBigUInt64LE(roundId);
  const round = PublicKey.findProgramAddressSync([
    Buffer.from("round"), seed], program)[0];
  const playBet = PublicKey.findProgramAddressSync([
    Buffer.from("play_bet"), round.toBytes(), owner.toBytes()],
    program)[0];
  const session = playSessionPda(program, owner);
  const programData = PublicKey.findProgramAddressSync([
    program.toBytes()], LOADER)[0];
  const [genesis, deployment] = await Promise.all([
    connection.getGenesisHash(),
    connection.getMultipleAccountsInfoAndContext([program, programData],
      "finalized"),
  ]);
  const [finalProgram, dataInfo] = deployment.value;
  if (genesis !== review.genesisHash ||
      !Number.isSafeInteger(deployment.context.slot) ||
      deployment.context.slot < 0 || deployment.value.length !== 2 ||
      !finalProgram || !finalProgram.executable ||
      !finalProgram.owner.equals(LOADER) || finalProgram.data.length !== 36 ||
      finalProgram.data.readUInt32LE(0) !== 2 ||
      !finalProgram.data.subarray(4, 36).equals(programData.toBuffer()) ||
      !dataInfo || dataInfo.executable || !dataInfo.owner.equals(LOADER) ||
      dataInfo.data.length <= 45 ||
      dataInfo.data.readUInt32LE(0) !== 3 ||
      u64(dataInfo.data, 4) > BigInt(deployment.context.slot) ||
      await digest(dataInfo.data) !== review.reviewedProgramDataSha256) {
    throw new Error("V4 unbound owner cashout ProgramData changed.");
  }
  const { snapshot, tip } = await readFreshV4ProcessedSnapshot(connection,
    [program, round, playBet, session], 3);
  const [blockHeight, latest] = await Promise.all([
    connection.getBlockHeight("processed"),
    connection.getLatestBlockhash("processed"),
  ]);
  const bank = snapshot.context.slot;
  if (!Number.isSafeInteger(bank) || bank < deployment.context.slot ||
      !Number.isSafeInteger(blockHeight) || blockHeight < 0 ||
      !Number.isSafeInteger(latest.lastValidBlockHeight) ||
      latest.lastValidBlockHeight <= blockHeight + 20 ||
      snapshot.value.length !== 4) {
    throw new Error("V4 unbound owner cashout RPC account bank is stale.");
  }
  const [programInfo, roundInfo, betInfo, sessionInfo] = snapshot.value;
  if (!programInfo || !programInfo.executable ||
      !programInfo.owner.equals(LOADER) ||
      programInfo.data.length !== 36 ||
      programInfo.data.readUInt32LE(0) !== 2 ||
      !programInfo.data.subarray(4, 36).equals(programData.toBuffer()) ||
      !programInfo.data.equals(finalProgram.data)) {
    throw new Error("V4 unbound owner cashout ProgramData changed.");
  }
  const position = await inspectV4UnboundPositionSnapshot({
    programId: program, owner, roundId,
    roundAccount: roundInfo, playBetAccount: betInfo,
    observedSlot: bank, commitment: "processed",
  });
  if (position.kind !== "present" ||
      position.roundState !== "open" || position.outcome !== "open") {
    throw new Error("V4 unbound owner cashout needs an open PlayBet.");
  }
  // The owner remains authorized even if this session's delegate is gone.
  decodePlaySessionGrant(idl, program, owner, session, sessionInfo);
  const projected = BigInt(tip) + lead;
  if (BigInt(tip) <= position.startSlot ||
      projected > position.endSlot ||
      multiplierAtSlot(String(position.startSlot), String(projected),
        String(position.endSlot)) > position.maxCashoutBps) {
    throw new Error("V4 unbound owner cashout is past its cap window.");
  }
  try {
    if (new PublicKey(latest.blockhash).toBase58() !== latest.blockhash) {
      throw new Error("noncanonical");
    }
  } catch { throw new Error("V4 unbound owner cashout blockhash is invalid."); }
  const transaction = new Transaction({ feePayer: owner,
    recentBlockhash: latest.blockhash }).add(new TransactionInstruction({
      programId: program, data: disc,
      keys: [
        { pubkey: round, isWritable: false, isSigner: false },
        { pubkey: playBet, isWritable: true, isSigner: false },
        { pubkey: session, isWritable: false, isSigner: false },
        { pubkey: owner, isWritable: false, isSigner: true },
        { pubkey: owner, isWritable: true, isSigner: true },
      ],
    }));
  return Object.freeze({
    kind: "source-only-v4-unbound-owner-cashout-candidate" as const,
    transaction, position, programDataSha256: review.reviewedProgramDataSha256,
    observedSlot: tip, eligibilityCheckedThroughSlot: projected,
    lastValidBlockHeight: latest.lastValidBlockHeight,
  });
}
