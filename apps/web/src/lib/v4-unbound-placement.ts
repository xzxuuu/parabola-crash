import { ComputeBudgetProgram, PublicKey, SystemProgram,
  Transaction, TransactionInstruction, type Connection }
  from "@solana/web3.js";
import { multiplierAtSlot } from "@crash/fairness";
import { decodePlaySessionGrant, playAccountPda, playBetPda,
  playSessionPda, type InMemoryPlaySession }
  from "./play-session.ts";
import type { V4RouteReview } from "./referral-v4-route-preflight.ts";
import { readFreshV4ProcessedSnapshot } from "./v4-processed-snapshot.ts";

type Rpc = Pick<Connection, "getGenesisHash" |
  "getMultipleAccountsInfoAndContext" | "getSlot" | "getLatestBlockhash">;
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const U64_MAX = 0xffff_ffff_ffff_ffffn;
// The browser's same-origin RPC proxy can add several slots between the
// processed account bank and the follow-up tip read. The sponsor independently
// rechecks both RPCs and the program enforces the start-slot cutoff.
const MAX_PLACEMENT_RPC_LAG_SLOTS = 8;
const pda = (program: PublicKey, seed: string, ...parts: Uint8Array[]) =>
  PublicKey.findProgramAddressSync([Buffer.from(seed), ...parts], program);
const u64 = (data: Uint8Array, offset: number) =>
  Buffer.from(data).readBigUInt64LE(offset);
const key = (data: Uint8Array, offset: number) =>
  new PublicKey(data.slice(offset, offset + 32));
async function digest(bytes: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes));
  return Buffer.from(hash).toString("hex");
}
async function checked(info: { owner: PublicKey; executable: boolean;
  data: Uint8Array } | null, program: PublicKey, name: string,
  size: number, bump: number): Promise<Uint8Array> {
  const disc = Buffer.from(await crypto.subtle.digest("SHA-256",
    new TextEncoder().encode(`account:${name}`))).subarray(0, 8);
  if (!info || info.executable || !info.owner.equals(program) ||
      info.data.length !== size || info.data[size - 1] !== bump ||
      !Buffer.from(info.data).subarray(0, 8).equals(disc)) {
    throw new Error(`V4 unbound ${name} differs from the reviewed account ABI.`);
  }
  return info.data;
}

export type V4PreparedUnboundPlacement = Readonly<{
  kind: "source-only-v4-unbound-placement-candidate";
  serializedTransaction: Uint8Array;
  transactionBase64: string;
  owner: PublicKey; delegate: PublicKey; sponsor: PublicKey;
  round: PublicKey; roundId: bigint; playBet: PublicKey;
  stake: bigint; maxCashoutBps: number;
  programDataSha256: string; idlSha256: string;
  lastValidBlockHeight: number;
}>;

/** Browser-side preflight and delegate signing for the legacy PlayBet route.
 * The engine still re-quotes this exact message against two independent RPCs. */
export async function prepareV4UnboundPlacement(input: {
  connection: Rpc;
  review: V4RouteReview;
  session: InMemoryPlaySession;
  sponsor: PublicKey;
  round: { id: bigint; startSlot: bigint; endSlot: bigint;
    seedCommitmentHex: string };
  stake: bigint;
  maxCashoutBps: number;
}): Promise<V4PreparedUnboundPlacement> {
  const { connection, review, session, sponsor, round, stake,
    maxCashoutBps } = input;
  const program = review.programId;
  if (!session.programId.equals(program) ||
      session.genesisHash !== review.genesisHash ||
      sponsor.equals(PublicKey.default) || sponsor.equals(session.owner) ||
      sponsor.equals(session.delegate) ||
      typeof round.id !== "bigint" || round.id < 0n || round.id > U64_MAX ||
      round.startSlot <= 0n || round.endSlot <= round.startSlot ||
      round.endSlot > U64_MAX ||
      !/^[0-9a-f]{64}$/.test(round.seedCommitmentHex) ||
      /^0+$/.test(round.seedCommitmentHex) ||
      stake < 10_000_000n || stake > 10_000_000_000n ||
      !Number.isSafeInteger(maxCashoutBps) ||
      maxCashoutBps < 10_103 || maxCashoutBps > 1_000_000 ||
      maxCashoutBps > multiplierAtSlot(String(round.startSlot),
        String(round.endSlot), String(round.endSlot)) ||
      !/^[a-f0-9]{64}$/.test(review.reviewedProgramDataSha256) ||
      !/^[a-f0-9]{64}$/.test(review.reviewedIdlSha256) ||
      await digest(review.idlBytes) !== review.reviewedIdlSha256) {
    throw new Error("V4 unbound wager or release pins are invalid.");
  }
  let idl: { address?: string; instructions?: Array<{
    name: string; discriminator: number[]; args: Array<{ name: string;
      type: string }>; accounts: Array<{ name: string; writable?: boolean;
      signer?: boolean; address?: string }> }> };
  try { idl = JSON.parse(new TextDecoder().decode(review.idlBytes)); }
  catch { throw new Error("V4 unbound IDL is invalid."); }
  const instructionAbi = idl.instructions?.filter((item) =>
    item.name === "place_play_bet") ?? [];
  const discriminator = Buffer.from(await crypto.subtle.digest("SHA-256",
    new TextEncoder().encode("global:place_play_bet"))).subarray(0, 8);
  const abi = [
    ["vault", true, false, null], ["round", true, false, null],
    ["play", true, false, null], ["session", true, false, null],
    ["play_bet", true, false, null], ["delegate", false, true, null],
    ["sponsor", true, true, null],
    ["system_program", false, false, SystemProgram.programId.toBase58()],
  ];
  if (idl.address !== program.toBase58() || instructionAbi.length !== 1 ||
      JSON.stringify(instructionAbi[0]?.discriminator) !==
        JSON.stringify([...discriminator]) ||
      JSON.stringify(instructionAbi[0]?.accounts?.map((item) => [
        item.name, !!item.writable, !!item.signer, item.address ?? null,
      ])) !== JSON.stringify(abi) ||
      JSON.stringify(instructionAbi[0]?.args) !== JSON.stringify([
        { name: "stake", type: "u64" },
        { name: "max_cashout_bps", type: "u32" },
      ])) {
    throw new Error("V4 unbound PlayBet instruction differs from the reviewed IDL.");
  }
  const seed = Buffer.alloc(8);
  seed.writeBigUInt64LE(round.id);
  const [roundAddress, roundBump] = pda(program, "round", seed);
  const [vaultAddress, vaultBump] = pda(program, "vault");
  const [playAddress, playBump] = pda(program, "play",
    session.owner.toBytes());
  const [sessionAddress] = pda(program, "play_session",
    session.owner.toBytes());
  const playBet = playBetPda(program, roundAddress, session.owner);
  const binding = pda(program, "referral_binding",
    session.owner.toBytes())[0];
  const loaderData = PublicKey.findProgramAddressSync([program.toBytes()],
    LOADER)[0];
  const [genesis, fresh, blockhash] = await Promise.all([
    connection.getGenesisHash(),
    readFreshV4ProcessedSnapshot(connection, [
      program, vaultAddress, roundAddress, playAddress,
      sessionAddress, playBet, binding,
    ], MAX_PLACEMENT_RPC_LAG_SLOTS),
    connection.getLatestBlockhash("processed"),
  ]);
  const { snapshot, tip } = fresh;
  if (genesis !== review.genesisHash ||
      !Number.isSafeInteger(snapshot.context.slot) ||
      !Number.isSafeInteger(tip) || tip < snapshot.context.slot ||
      tip - snapshot.context.slot > MAX_PLACEMENT_RPC_LAG_SLOTS ||
      snapshot.value.length !== 7 || snapshot.value[5] !== null ||
      snapshot.value[6] !== null ||
      !Number.isSafeInteger(blockhash.lastValidBlockHeight) ||
      blockhash.lastValidBlockHeight <= 0) {
    throw new Error("V4 unbound account snapshot is stale or ineligible.");
  }
  const [programInfo, vaultInfo, roundInfo, playInfo,
    sessionInfo] = snapshot.value;
  // loadV4DeploymentReview already checked the full finalized ProgramData
  // hash. The sponsor repeats that pin against two RPCs before signing.
  // Keep this processed batch small enough to remain fresh during betting.
  if (!programInfo || !programInfo.executable ||
      !programInfo.owner.equals(LOADER) ||
      programInfo.data.length !== 36 ||
      programInfo.data.readUInt32LE(0) !== 2 ||
      !key(programInfo.data, 4).equals(loaderData)) {
    throw new Error("V4 unbound program link changed.");
  }
  const vault = await checked(vaultInfo, program, "Vault", 198, vaultBump);
  const roundData = await checked(roundInfo, program, "Round", 191,
    roundBump);
  const play = await checked(playInfo, program, "PlayAccount", 81,
    playBump);
  const grant = decodePlaySessionGrant(
    idl as Parameters<typeof decodePlaySessionGrant>[0],
    program, session.owner, sessionAddress, sessionInfo);
  if (BigInt(tip) + 3n >= round.startSlot) {
    throw new Error("Betting closed during verification. No bet was sent; try the next round.");
  }
  if (vault[194] !== 1 || vault[195] !== 0 ||
      u64(vault, 144) !== round.id ||
      !key(roundData, 8).equals(vaultAddress) ||
      u64(roundData, 40) !== round.id ||
      u64(roundData, 48) !== round.startSlot ||
      u64(roundData, 56) !== round.endSlot ||
      !Buffer.from(roundData.slice(64, 96)).equals(
        Buffer.from(round.seedCommitmentHex, "hex")) ||
      roundData[189] !== 0 ||
      u64(roundData, 180) >= 4_096n ||
      !key(play, 8).equals(session.owner) ||
      u64(play, 40) < stake ||
      !grant.active || !grant.delegate.equals(session.delegate) ||
      grant.expiresAtSlot < round.endSlot ||
      stake > grant.maxStake ||
      stake > grant.maxCumulativeStake - grant.usedStake) {
    throw new Error("V4 unbound round, balance, or session changed before signing.");
  }
  session.activate(grant, BigInt(tip));
  const data = Buffer.alloc(20);
  discriminator.copy(data, 0);
  data.writeBigUInt64LE(stake, 8);
  data.writeUInt32LE(maxCashoutBps, 16);
  const metas = [
    [vaultAddress, true, false], [roundAddress, true, false],
    [playAccountPda(program, session.owner), true, false],
    [playSessionPda(program, session.owner), true, false],
    [playBet, true, false], [session.delegate, false, true],
    [sponsor, true, true], [SystemProgram.programId, false, false],
  ] as const;
  const transaction = new Transaction();
  transaction.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }));
  transaction.add(new TransactionInstruction({ programId: program,
    data, keys: metas.map(([pubkey, isWritable, isSigner]) => ({
      pubkey, isWritable, isSigner,
    })) }));
  const signed = await session.prepareSponsoredTransaction({ transaction,
    sponsor, blockhash: blockhash.blockhash,
    lastValidBlockHeight: blockhash.lastValidBlockHeight,
    observedSlot: BigInt(tip), observedGenesisHash: genesis, grant,
    minRemainingSlots: 3n,
    action: { kind: "place", round: roundAddress,
      roundStartSlot: round.startSlot, roundEndSlot: round.endSlot,
      stake, maxCashoutBps },
  });
  const bytes = Uint8Array.from(signed.serializedTransaction);
  if (bytes.length > 1_232) throw new Error("V4 unbound transaction is oversized.");
  return Object.freeze({ kind: "source-only-v4-unbound-placement-candidate",
    serializedTransaction: bytes,
    transactionBase64: Buffer.from(bytes).toString("base64"),
    owner: session.owner, delegate: session.delegate, sponsor,
    round: roundAddress, roundId: round.id, playBet,
    stake, maxCashoutBps,
    programDataSha256: review.reviewedProgramDataSha256,
    idlSha256: review.reviewedIdlSha256,
    lastValidBlockHeight: blockhash.lastValidBlockHeight });
}
