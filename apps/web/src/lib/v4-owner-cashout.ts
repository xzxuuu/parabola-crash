import type { Idl } from "@coral-xyz/anchor";
import { multiplierAtSlot } from "@crash/fairness";
import { PublicKey, Transaction, TransactionInstruction,
  type Connection } from "@solana/web3.js";
import { decodePlaySessionGrant, playSessionPda } from "./play-session.ts";
import { inspectV4PlayPositionSnapshot, v4PlayPositionAddresses }
  from "./v4-play-position.ts";
import { readFreshV4ProcessedSnapshot } from "./v4-processed-snapshot.ts";

type OwnerCashoutRpc = Pick<Connection, "getGenesisHash" |
  "getMultipleAccountsInfoAndContext" | "getSlot" |
  "getBlockHeight" | "getLatestBlockhash">;
const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const encoder = new TextEncoder();
const SHA256 = /^[0-9a-f]{64}$/;
const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((byte, index) => byte === b[index]);
const u32 = (data: Uint8Array, offset: number): number =>
  new DataView(data.buffer, data.byteOffset + offset, 4).getUint32(0, true);
const u64 = (data: Uint8Array, offset: number): bigint =>
  new DataView(data.buffer, data.byteOffset + offset, 8).getBigUint64(0, true);
async function sha256(bytes: Uint8Array): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",
    Uint8Array.from(bytes))),
  (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function reviewedIdl(bytes: Uint8Array, expectedSha256: string,
  programId: PublicKey): Promise<Idl> {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0 ||
      !SHA256.test(expectedSha256) || await sha256(bytes) !== expectedSha256) {
    throw new Error("V4 owner cashout IDL differs from the reviewed bytes.");
  }
  let idl: Idl;
  try { idl = JSON.parse(new TextDecoder().decode(bytes)) as Idl; }
  catch { throw new Error("V4 owner cashout IDL is invalid."); }
  const instruction = idl.instructions?.find((item) =>
    item.name === "request_referral_play_cashout_v4");
  const disc = new Uint8Array(await crypto.subtle.digest("SHA-256",
    encoder.encode("global:request_referral_play_cashout_v4"))).slice(0, 8);
  const expectedAccounts = [
    ["round", false, false], ["play_bet_v4", true, false],
    ["session", false, false], ["authority", false, true],
    ["sponsor", true, true],
  ];
  if (idl.address !== programId.toBase58() ||
      idl.metadata?.name !== "crash_bankroll" ||
      !idl.accounts?.some((account) => account.name === "PlaySession") ||
      !instruction || !bytesEqual(Uint8Array.from(instruction.discriminator), disc) ||
      instruction.args.length !== 0 ||
      JSON.stringify(instruction.accounts.map((account) =>
        "accounts" in account ? null : [
          account.name, Boolean(account.writable), Boolean(account.signer),
        ])) !== JSON.stringify(expectedAccounts)) {
    throw new Error("V4 owner cashout IDL identity or instruction ABI differs.");
  }
  return idl;
}

/** Wallet-approved recovery if the ephemeral delegate was lost or revoked.
 * All five accounts, including the exact upgraded ProgramData, come from one
 * processed bank. The wallet transaction can still land too late: the chain
 * inclusion slot, not this quote, decides eligibility and multiplier. */
export async function prepareV4OwnerCashout(input: {
  connection: OwnerCashoutRpc;
  programId: PublicKey;
  owner: PublicKey;
  roundId: bigint;
  expectedGenesisHash: string;
  programDataSha256: string;
  idlSha256: string;
  idlBytes: Uint8Array;
  minRemainingSlots?: bigint;
}) {
  const { connection, programId, owner, roundId } = input;
  const lead = input.minRemainingSlots ?? 3n;
  if (!input.expectedGenesisHash || !SHA256.test(input.programDataSha256) ||
      typeof lead !== "bigint" || lead < 2n || lead > 100n) {
    throw new Error("V4 owner cashout review identity or slot lead is invalid.");
  }
  const idl = await reviewedIdl(Uint8Array.from(input.idlBytes),
    input.idlSha256, programId);
  const { round, address } = v4PlayPositionAddresses(programId, owner, roundId);
  const programData = PublicKey.findProgramAddressSync([
    programId.toBytes(),
  ], loader)[0];
  const session = playSessionPda(programId, owner);
  const [genesisHash, deployment] = await Promise.all([
    connection.getGenesisHash(),
    connection.getMultipleAccountsInfoAndContext([programId, programData],
      "finalized"),
  ]);
  const [finalProgram, dataInfo] = deployment.value;
  if (genesisHash !== input.expectedGenesisHash ||
      !Number.isSafeInteger(deployment.context.slot) ||
      deployment.context.slot < 0 || deployment.value.length !== 2 ||
      !finalProgram || !finalProgram.executable ||
      !finalProgram.owner.equals(loader) || finalProgram.data.length !== 36 ||
      u32(finalProgram.data, 0) !== 2 ||
      !bytesEqual(finalProgram.data.subarray(4, 36), programData.toBytes()) ||
      !dataInfo || dataInfo.executable || !dataInfo.owner.equals(loader) ||
      dataInfo.data.length <= 45 || u32(dataInfo.data, 0) !== 3 ||
      u64(dataInfo.data, 4) > BigInt(deployment.context.slot) ||
      await sha256(dataInfo.data) !== input.programDataSha256) {
    throw new Error("V4 owner cashout ProgramData differs from the reviewed deployment.");
  }
  const { snapshot, tip } = await readFreshV4ProcessedSnapshot(connection,
    [programId, round, address, session], 3);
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
    throw new Error("V4 owner cashout RPC network or account bank is stale.");
  }
  const [programInfo, roundInfo, betInfo, sessionInfo] = snapshot.value;
  if (!programInfo || !programInfo.executable ||
      !programInfo.owner.equals(loader) || programInfo.data.length !== 36 ||
      u32(programInfo.data, 0) !== 2 ||
      !bytesEqual(programInfo.data.subarray(4, 36), programData.toBytes()) ||
      !bytesEqual(programInfo.data, finalProgram.data)) {
    throw new Error("V4 owner cashout ProgramData differs from the reviewed deployment.");
  }
  const position = await inspectV4PlayPositionSnapshot({ programId, owner,
    roundId, roundAccount: roundInfo, playBetAccount: betInfo,
    observedSlot: bank, commitment: "processed" });
  if (position.kind !== "present" || position.roundState !== "open" ||
      position.outcome !== "open") {
    throw new Error("V4 owner cashout requires an open, unrequested Play Bet.");
  }
  if (!sessionInfo || sessionInfo.data.length !== 106) {
    throw new Error("V4 owner cashout Play Session account is missing.");
  }
  // The owner remains authorized even if this session is inactive or its
  // delegate differs from the saved bet; Anchor still requires the PDA.
  decodePlaySessionGrant(idl, programId, owner, session, sessionInfo);
  const projected = BigInt(tip) + lead;
  if (BigInt(tip) <= position.startSlot ||
      projected > position.endSlot ||
      multiplierAtSlot(position.startSlot, projected,
        position.endSlot) > position.maxCashoutBps) {
    throw new Error("V4 owner cashout is too close to its cap or round end.");
  }
  try {
    if (new PublicKey(latest.blockhash).toBase58() !== latest.blockhash) {
      throw new Error("noncanonical");
    }
  } catch { throw new Error("V4 owner cashout blockhash is invalid."); }
  const disc = new Uint8Array(await crypto.subtle.digest("SHA-256",
    encoder.encode("global:request_referral_play_cashout_v4"))).slice(0, 8);
  const transaction = new Transaction({ feePayer: owner,
    recentBlockhash: latest.blockhash }).add(new TransactionInstruction({
    programId, data: Buffer.from(disc), keys: [
      { pubkey: round, isWritable: false, isSigner: false },
      { pubkey: address, isWritable: true, isSigner: false },
      { pubkey: session, isWritable: false, isSigner: false },
      { pubkey: owner, isWritable: false, isSigner: true },
      { pubkey: owner, isWritable: true, isSigner: true },
    ],
  }));
  // This is a conservative cap check through tip + lead, not an inclusion
  // promise. The wallet approval and network can outlast that horizon.
  return Object.freeze({ kind: "source-only-v4-owner-cashout-candidate" as const,
    transaction, position, programDataSha256: input.programDataSha256,
    observedSlot: tip, eligibilityCheckedThroughSlot: projected,
    lastValidBlockHeight: latest.lastValidBlockHeight });
}
