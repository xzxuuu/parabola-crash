import { createHash } from "node:crypto";
import { ComputeBudgetProgram, Connection, PublicKey, SystemProgram, Transaction,
  type AccountInfo, type RpcResponseAndContext, type VersionedTransactionResponse }
  from "@solana/web3.js";
import { DEVNET_GENESIS_HASH } from "./cluster.ts";
import { assertIndependentReferralRpc } from "./referral-campaign-chain.ts";
import { V4SponsorLedger, V4_UNBOUND_CAMPAIGN,
  type V4SponsorFinalizedPlacement }
  from "./referral-v4-sponsor-ledger.ts";

/** A source-only reconciliation gate. It has no private key, signer, send, or
 * live V2 relay import. Both RPCs must be independent canonical endpoints. */
export type V4SponsorReceiptRpc = Pick<Connection,
  "getGenesisHash" | "getTransaction" | "getSignatureStatuses" |
  "getAccountInfoAndContext" | "getBlockHeight"> & { readonly rpcEndpoint: string };

export type V4SponsorReceiptResult =
  | { kind: "pending"; signatureHex: string }
  | { kind: "finalized_success" | "finalized_failure";
      signatureHex: string; proof: V4SponsorFinalizedPlacement };

export class V4SponsorReceiptError extends Error {}

type PendingRow = {
  intent_key: string; route_kind: "referral" | "unbound";
  status: string; campaign: string; round: string;
  owner: string; referrer: string; epoch_index: string;
  play_bet_address: string; owner_volume_address: string;
  message_sha256: string; signature_hex: string | null;
  signed_transaction: Uint8Array | null; last_valid_block_height: string;
  observed_slot: string;
  first_owner: number; owner_rent: string; bet_rent: string; max_fee: string;
};

const UPGRADEABLE_LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const DISC = createHash("sha256").update("global:place_referral_play_bet_v4")
  .digest().subarray(0, 8);
const UNBOUND_DISC = createHash("sha256").update("global:place_play_bet")
  .digest().subarray(0, 8);
const PLAY_BET_DISC = createHash("sha256").update("account:PlayBetV4")
  .digest().subarray(0, 8);
const UNBOUND_PLAY_BET_DISC = createHash("sha256").update("account:PlayBet")
  .digest().subarray(0, 8);
const OWNER_VOLUME_DISC = createHash("sha256").update("account:OwnerEpochVolumeV4")
  .digest().subarray(0, 8);
const ACCOUNT_ABI = [
  [true, false], [true, false], [true, false], [true, false],
  [false, false], [true, false], [true, false], [false, false],
  [false, false], [true, false], [true, false], [false, true],
  [true, true], [false, false],
] as const;
const UNBOUND_ACCOUNT_ABI = [
  [true, false], [true, false], [true, false], [true, false],
  [true, false], [false, true], [true, true], [false, false],
] as const;
const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const U64_MAX = (1n << 64n) - 1n;

function fail(reason: string): never {
  throw new V4SponsorReceiptError(`V4 sponsor receipt: ${reason}`);
}
function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
function pubkey(value: string, name: string): PublicKey {
  try {
    const key = new PublicKey(value);
    if (key.toBase58() === value) return key;
  } catch { /* Fail below without echoing user/RPC input. */ }
  fail(`${name} is not a canonical public key`);
}
function u64(value: string, name: string): bigint {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) fail(`${name} is invalid`);
  const amount = BigInt(value);
  if (amount > U64_MAX) fail(`${name} exceeds u64`);
  return amount;
}
function numberLamports(value: number | undefined, name: string): bigint {
  if (!Number.isSafeInteger(value) || value === undefined || value < 0) {
    fail(`${name} is not an exact lamport integer`);
  }
  return BigInt(value);
}
function toU64Bytes(value: bigint): Buffer {
  const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(value); return bytes;
}
function pda(program: PublicKey, seed: string, ...parts: Uint8Array[]): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([Buffer.from(seed), ...parts], program);
}
function decodeBase58(value: string): Buffer {
  if (!value || value.length > 88) fail("RPC signature is not base58");
  let number = 0n;
  for (const character of value) {
    const digit = BASE58.indexOf(character);
    if (digit < 0) fail("RPC signature is not base58");
    number = number * 58n + BigInt(digit);
  }
  const hex = number.toString(16);
  const body = number === 0n ? Buffer.alloc(0) :
    Buffer.from(hex.length % 2 ? "0" + hex : hex, "hex");
  return Buffer.concat([Buffer.alloc(value.match(/^1*/)?.[0].length ?? 0), body]);
}

function checkedTransaction(row: PendingRow, ledger: V4SponsorLedger): Transaction {
  if (row.route_kind !== "referral" && row.route_kind !== "unbound") {
    fail("journal placement route is invalid");
  }
  if (row.status !== "signed" || !row.signed_transaction ||
      !row.signature_hex || !/^[0-9a-f]{128}$/.test(row.signature_hex)) {
    fail("journal has no persisted signed placement");
  }
  let tx: Transaction;
  try { tx = Transaction.from(Buffer.from(row.signed_transaction)); }
  catch { fail("persisted transaction is malformed"); }
  if (!tx.serialize({ requireAllSignatures: true }).equals(Buffer.from(row.signed_transaction)) ||
      !tx.verifySignatures() || sha256(tx.serializeMessage()) !== row.message_sha256 ||
      tx.signatures.length !== 2 ||
      tx.signatures[0]?.publicKey.toBase58() !== ledger.identity.sponsor ||
      tx.signatures[0]?.signature?.toString("hex") !== row.signature_hex ||
      !tx.signatures[1]?.signature ||
      !tx.feePayer?.equals(pubkey(ledger.identity.sponsor, "sponsor")) ||
      tx.instructions.length < 1 || tx.instructions.length > 3) {
    fail("persisted bytes, required signatures, or fee payer differ from journal");
  }
  const game = tx.instructions.at(-1)!;
  const program = pubkey(ledger.identity.programId, "program");
  const abi = row.route_kind === "unbound" ? UNBOUND_ACCOUNT_ABI : ACCOUNT_ABI;
  const disc = row.route_kind === "unbound" ? UNBOUND_DISC : DISC;
  if (!game.programId.equals(program) || game.data.length !== 20 ||
      !game.data.subarray(0, 8).equals(disc) ||
      game.keys.length !== abi.length ||
      game.keys.some((key, index) => key.isWritable !== abi[index]![0] ||
        key.isSigner !== abi[index]![1])) {
    fail("persisted transaction is not the reviewed V4 placement ABI");
  }
  let seenLimit = false, seenPrice = false;
  for (const instruction of tx.instructions.slice(0, -1)) {
    if (!instruction.programId.equals(ComputeBudgetProgram.programId) ||
        instruction.keys.length !== 0) fail("persisted transaction has another program");
    if (instruction.data.length === 5 && instruction.data[0] === 2 && !seenLimit) {
      seenLimit = true;
      if (instruction.data.readUInt32LE(1) < 1 ||
          instruction.data.readUInt32LE(1) > 400_000) fail("compute limit differs from policy");
    } else if (instruction.data.length === 9 && instruction.data[0] === 3 && !seenPrice) {
      seenPrice = true;
      if (instruction.data.readBigUInt64LE(1) > 10_000n) fail("priority fee differs from policy");
    } else fail("persisted transaction has an unsupported compute instruction");
  }
  const sponsor = pubkey(ledger.identity.sponsor, "sponsor");
  const owner = pubkey(row.owner, "owner");
  const round = pubkey(row.round, "round");
  const vault = pda(program, "vault")[0];
  if (row.route_kind === "unbound") {
    const stake = game.data.readBigUInt64LE(8);
    const target = game.data.readUInt32LE(16);
    const [playBet] = pda(program, "play_bet", round.toBuffer(), owner.toBuffer());
    const expectedKeys = [vault, round, pda(program, "play", owner.toBuffer())[0],
      pda(program, "play_session", owner.toBuffer())[0], playBet,
      tx.signatures[1]!.publicKey, sponsor, SystemProgram.programId];
    if (stake < 10_000_000n || stake > 10_000_000_000n ||
        target < 10_103 || target > 1_000_000 ||
        row.campaign !== V4_UNBOUND_CAMPAIGN || row.referrer !== row.owner ||
        row.epoch_index !== "0" || row.first_owner !== 0 || row.owner_rent !== "0" ||
        row.owner_volume_address !== row.play_bet_address ||
        playBet.toBase58() !== row.play_bet_address ||
        game.keys.some((key, index) => !key.pubkey.equals(expectedKeys[index]!))) {
      fail("unbound placement accounts or journal sentinel differ from ABI");
    }
    return tx;
  }
  const referrer = pubkey(row.referrer, "referrer");
  const escrow = pubkey(row.campaign, "campaign escrow");
  const epochIndex = toU64Bytes(u64(row.epoch_index, "epoch index"));
  const [ownerVolume] = pda(program, "referral_owner_epoch_v4",
    escrow.toBuffer(), epochIndex, owner.toBuffer());
  const [playBet] = pda(program, "play_bet_v4", round.toBuffer(), owner.toBuffer());
  const expectedKeys = [vault, round, pda(program, "play", owner.toBuffer())[0],
    pda(program, "play_session", owner.toBuffer())[0],
    pda(program, "referral_router_v4", vault.toBuffer())[0], escrow,
    pda(program, "referral_epoch_v4", escrow.toBuffer(), epochIndex)[0],
    pda(program, "referral_binding", owner.toBuffer())[0], referrer,
    ownerVolume, playBet, tx.signatures[1]!.publicKey, sponsor, SystemProgram.programId];
  if (game.keys.some((key, index) => !key.pubkey.equals(expectedKeys[index]!)) ||
      !ownerVolume.equals(pubkey(row.owner_volume_address, "owner volume")) ||
      !playBet.equals(pubkey(row.play_bet_address, "PlayBet"))) {
    fail("persisted placement accounts do not match journal and canonical PDAs");
  }
  return tx;
}

function checkedReceipt(value: VersionedTransactionResponse | null, tx: Transaction,
  row: PendingRow, signature: string): V4SponsorFinalizedPlacement & {
  succeeded: boolean; ownerPre: bigint; ownerPost: bigint; betPre: bigint; betPost: bigint;
} {
  if (!value || !Number.isSafeInteger(value.slot) || value.slot < 1 ||
      BigInt(value.slot) < u64(row.observed_slot, "admission slot") ||
      value.version !== undefined && value.version !== "legacy" ||
      !value.meta || value.meta.err === undefined ||
      value.transaction.signatures.length !== tx.signatures.length ||
      value.transaction.signatures[0] !== signature ||
      !Buffer.from(value.transaction.message.serialize()).equals(tx.serializeMessage())) {
    fail("finalized transaction is absent or differs from saved message");
  }
  for (const [index, signed] of tx.signatures.entries()) {
    if (!signed.signature ||
        !decodeBase58(value.transaction.signatures[index]!).equals(signed.signature)) {
      fail("finalized transaction signature differs from saved bytes");
    }
  }
  const keys = tx.compileMessage().accountKeys;
  const meta = value.meta;
  if (meta.preBalances.length !== keys.length || meta.postBalances.length !== keys.length ||
      (meta.loadedAddresses?.readonly.length ?? 0) !== 0 ||
      (meta.loadedAddresses?.writable.length ?? 0) !== 0) {
    fail("finalized transaction balance vector or lookup addresses differ");
  }
  const indexOf = (address: string): number => {
    const index = keys.findIndex((key) => key.toBase58() === address);
    if (index < 0) fail("journal account is absent from finalized message");
    return index;
  };
  if (keys[0]?.toBase58() !== tx.feePayer?.toBase58()) fail("finalized fee payer differs");
  const sponsorIndex = 0;
  const betIndex = indexOf(row.play_bet_address);
  const sponsorPreLamports = numberLamports(meta.preBalances[sponsorIndex], "sponsor pre balance");
  const sponsorPostLamports = numberLamports(meta.postBalances[sponsorIndex], "sponsor post balance");
  const unbound = row.route_kind === "unbound";
  const ownerIndex = unbound ? -1 : indexOf(row.owner_volume_address);
  const ownerPre = unbound ? 0n :
    numberLamports(meta.preBalances[ownerIndex], "owner pre balance");
  const ownerPost = unbound ? 0n :
    numberLamports(meta.postBalances[ownerIndex], "owner post balance");
  const betPre = numberLamports(meta.preBalances[betIndex], "PlayBet pre balance");
  const betPost = numberLamports(meta.postBalances[betIndex], "PlayBet post balance");
  const feeLamports = numberLamports(meta.fee, "network fee");
  const succeeded = meta.err === null;
  const ownerRentLamports = succeeded ? ownerPost - ownerPre : 0n;
  const playBetRentLamports = succeeded ? betPost - betPre : 0n;
  if (feeLamports === 0n || feeLamports > u64(row.max_fee, "reserved maximum fee") ||
      sponsorPreLamports < sponsorPostLamports ||
      sponsorPreLamports - sponsorPostLamports !==
        feeLamports + ownerRentLamports + playBetRentLamports ||
      betPre !== 0n ||
      (succeeded && (betPost !== u64(row.bet_rent, "reserved PlayBet rent") ||
        (unbound
          ? row.first_owner !== 0 || u64(row.owner_rent, "owner rent") !== 0n
          : row.first_owner === 1
            ? ownerPre !== 0n || ownerPost !== u64(row.owner_rent, "reserved owner rent")
            : row.first_owner !== 0 || ownerPre !== ownerPost ||
              u64(row.owner_rent, "reserved owner rent") !== 0n))) ||
      (!succeeded && (ownerPre !== ownerPost || betPre !== betPost))) {
    fail("finalized fee, rent, or sponsor balance delta differs from reservation");
  }
  return { signatureHex: row.signature_hex!, finalizedSlot: BigInt(value.slot),
    sponsorPreLamports, sponsorPostLamports, feeLamports,
    ownerRentLamports, playBetRentLamports, succeeded,
    ownerPre, ownerPost, betPre, betPost };
}

function checkedUnboundBet(response: RpcResponseAndContext<AccountInfo<Buffer> | null>,
  receiptSlot: number, program: PublicKey, tx: Transaction,
  row: PendingRow): void {
  const info = response.value;
  if (!Number.isSafeInteger(response.context.slot) ||
      response.context.slot < receiptSlot || !info || info.executable ||
      !info.owner.equals(program) || !Number.isSafeInteger(info.lamports) ||
      BigInt(info.lamports) < u64(row.bet_rent, "reserved PlayBet rent")) {
    fail("unbound PlayBet is absent, stale, or underfunded");
  }
  const data = Buffer.from(info!.data);
  const game = tx.instructions.at(-1)!;
  const [address, bump] = pda(program, "play_bet",
    pubkey(row.round, "round").toBuffer(), pubkey(row.owner, "owner").toBuffer());
  if (address.toBase58() !== row.play_bet_address ||
      data.length !== 186 ||
      !data.subarray(0, 8).equals(UNBOUND_PLAY_BET_DISC) ||
      data.at(-1) !== bump ||
      !data.subarray(8, 40).equals(pubkey(row.round, "round").toBuffer()) ||
      !data.subarray(40, 72).equals(pubkey(row.owner, "owner").toBuffer()) ||
      !data.subarray(72, 104).equals(game.keys[5]!.pubkey.toBuffer()) ||
      !data.subarray(104, 136).equals(tx.feePayer!.toBuffer())) {
    fail("unbound PlayBet immutable identity differs from journal");
  }
  if (data.readBigUInt64LE(136) !== game.data.readBigUInt64LE(8) ||
      data.readUInt32LE(144) !== game.data.readUInt32LE(16) ||
      data.readBigUInt64LE(148) !==
        game.data.readBigUInt64LE(8) * BigInt(game.data.readUInt32LE(16)) / 10_000n) {
    fail("unbound PlayBet sponsor, stake, or target differs from saved wager");
  }
}

function checkedAccount(response: RpcResponseAndContext<AccountInfo<Buffer> | null>,
  minimumSlot: number, program: PublicKey, address: string, type: "bet" | "owner",
  tx: Transaction, row: PendingRow): void {
  if (!Number.isSafeInteger(response.context.slot) || response.context.slot < minimumSlot ||
      !response.value || !response.value.owner.equals(program) || response.value.executable) {
    fail(`${type} account is absent, stale, or not owned by reviewed program`);
  }
  if (!Number.isSafeInteger(response.value.lamports) || response.value.lamports < 1 ||
      (type === "bet" && BigInt(response.value.lamports) <
        u64(row.bet_rent, "reserved PlayBet rent")) ||
      (type === "owner" && row.first_owner === 1 &&
        BigInt(response.value.lamports) < u64(row.owner_rent, "reserved owner rent"))) {
    fail(`${type} current lamports cannot cover recorded account rent`);
  }
  const data = Buffer.from(response.value.data);
  const expectedLen = type === "bet" ? 298 : 202;
  const discriminator = type === "bet" ? PLAY_BET_DISC : OWNER_VOLUME_DISC;
  if (data.length !== expectedLen || !data.subarray(0, 8).equals(discriminator)) {
    fail(`${type} account layout differs from reviewed V4 ABI`);
  }
  const game = tx.instructions.at(-1)!;
  const expected = type === "bet"
    ? [row.round, row.owner, game.keys[11]!.pubkey.toBase58(),
      game.keys[12]!.pubkey.toBase58(), row.referrer,
      row.campaign, game.keys[6]!.pubkey.toBase58()]
    : [row.campaign, game.keys[6]!.pubkey.toBase58(), row.owner, row.referrer];
  for (const [index, key] of expected.entries()) {
    if (!data.subarray(8 + index * 32, 40 + index * 32).equals(pubkey(key, "stored account key").toBuffer())) {
      fail(`${type} immutable identity or rent payer differs`);
    }
  }
  const [canonical, bump] = type === "bet"
    ? pda(program, "play_bet_v4", pubkey(row.round, "round").toBuffer(),
      pubkey(row.owner, "owner").toBuffer())
    : pda(program, "referral_owner_epoch_v4", pubkey(row.campaign, "escrow").toBuffer(),
      toU64Bytes(u64(row.epoch_index, "epoch index")), pubkey(row.owner, "owner").toBuffer());
  if (canonical.toBase58() !== address || data.at(-1) !== bump) {
    fail(`${type} canonical address or bump differs`);
  }
  if (type === "bet" && (data.readBigUInt64LE(232) !==
      tx.instructions.at(-1)!.data.readBigUInt64LE(8) ||
      data.readUInt32LE(240) !== tx.instructions.at(-1)!.data.readUInt32LE(16) ||
      data.readBigUInt64LE(264) !== BigInt(minimumSlot))) {
    fail("PlayBet stake, target, or placement slot differs");
  }
  if (type === "owner" && data[200]! > 3) fail("owner volume status differs from reviewed V4 ABI");
}

async function verifyCurrentProgramAndAccounts(primary: V4SponsorReceiptRpc,
  audit: V4SponsorReceiptRpc, ledger: V4SponsorLedger,
  tx: Transaction, row: PendingRow, receiptSlot: number, succeeded: boolean): Promise<void> {
  const program = pubkey(ledger.identity.programId, "program");
  const [programDataAddress] = PublicKey.findProgramAddressSync([program.toBuffer()], UPGRADEABLE_LOADER);
  const rpcList = [primary, audit];
  const programResults = await Promise.all(rpcList.map((rpc) =>
    rpc.getAccountInfoAndContext(program, "finalized")));
  for (const result of programResults) {
    if (result.context.slot < receiptSlot || !result.value?.executable ||
        !result.value.owner.equals(UPGRADEABLE_LOADER) ||
        result.value.data.length !== 36 || result.value.data.readUInt32LE(0) !== 2 ||
        !result.value.data.subarray(4, 36).equals(programDataAddress.toBuffer())) {
      fail("finalized executable does not point to reviewed ProgramData");
    }
  }
  const dataResults = await Promise.all(rpcList.map((rpc) =>
    rpc.getAccountInfoAndContext(programDataAddress, "finalized")));
  for (const result of dataResults) {
    const info = result.value;
    if (result.context.slot < receiptSlot || !info || info.executable ||
        !info.owner.equals(UPGRADEABLE_LOADER) || info.data.length <= 45 ||
        info.data.readUInt32LE(0) !== 3 ||
        (info.data[12] !== 0 && info.data[12] !== 1) ||
        info.data.readBigUInt64LE(4) >= BigInt(receiptSlot) ||
        sha256(info.data) !== ledger.identity.programDataSha256) {
      fail("ProgramData pin or deployment slot cannot prove receipt-time code");
    }
  }
  if (!succeeded) return;
  for (const rpc of rpcList) {
    if (row.route_kind === "unbound") {
      const bet = await rpc.getAccountInfoAndContext(
        pubkey(row.play_bet_address, "PlayBet"), "finalized");
      checkedUnboundBet(bet, receiptSlot, program, tx, row);
      continue;
    }
    const [bet, owner] = await Promise.all([
      rpc.getAccountInfoAndContext(pubkey(row.play_bet_address, "PlayBet"), "finalized"),
      rpc.getAccountInfoAndContext(pubkey(row.owner_volume_address, "owner volume"), "finalized"),
    ]);
    checkedAccount(bet, receiptSlot, program, row.play_bet_address, "bet", tx, row);
    checkedAccount(owner, receiptSlot, program, row.owner_volume_address, "owner", tx, row);
  }
}

/** Reconcile exactly one journal intent. Missing or pruned receipts never free
 * a reservation. An unsigned reservation after restart has no saved signature
 * and remains halted until a separately reviewed exhaustive archival proof. */
export async function reconcileV4SponsorPlacement(ledger: V4SponsorLedger, key: string,
  primary: V4SponsorReceiptRpc, audit: V4SponsorReceiptRpc,
  network: "devnet" | "localnet"): Promise<V4SponsorReceiptResult> {
  const row = ledger.db.prepare("SELECT * FROM v4_sponsor_intents WHERE intent_key = ?")
    .get(key) as PendingRow | undefined;
  if (!row || row.intent_key !== key) fail("journal intent is missing");
  if (row.status === "reserved_unsigned") {
    ledger.halt("unsigned V4 sponsor intent after restart needs exhaustive archival reconciliation");
    fail("unsigned reservation has no persisted signature; absence cannot be proven by a status lookup");
  }
  if (row.status !== "signed") fail("journal intent is not pending signed placement");
  try {
    const journalNetwork = ledger.identity.genesisHash === DEVNET_GENESIS_HASH ? "devnet" : "localnet";
    if (network !== journalNetwork) fail("selected network differs from journal genesis");
    assertIndependentReferralRpc(primary.rpcEndpoint, audit.rpcEndpoint, network);
    if (network === "devnet" && new URL(primary.rpcEndpoint).protocol !== "https:") {
      fail("both Devnet RPC providers must use HTTPS");
    }
    const tx = checkedTransaction(row, ledger);
    const signature = row.signature_hex!;
    const signatureBase58 = tx.signatures[0]!.signature!.toString("hex");
    if (signatureBase58 !== signature) fail("journal signature differs from persisted transaction");
    // The RPC signature is derived from saved bytes; no network response can
    // choose an alternate transaction or a fresh blockhash for this intent.
    const encode = (bytes: Uint8Array): string => {
      let number = BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
      let result = "";
      while (number > 0n) { result = BASE58[Number(number % 58n)] + result; number /= 58n; }
      let zeroes = 0;
      while (zeroes < bytes.length && bytes[zeroes] === 0) zeroes++;
      return "1".repeat(zeroes) + result;
    };
    const sig = encode(tx.signatures[0]!.signature!);
    const rpcs = [primary, audit];
    const genesis = await Promise.all(rpcs.map((rpc) => rpc.getGenesisHash()));
    if (genesis.some((value) => value !== ledger.identity.genesisHash)) {
      fail("RPC genesis hash differs from journal identity");
    }
    const [receipts, statuses] = await Promise.all([
      Promise.all(rpcs.map((rpc) => rpc.getTransaction(sig,
        { commitment: "finalized", maxSupportedTransactionVersion: 0 }))),
      Promise.all(rpcs.map((rpc) => rpc.getSignatureStatuses([sig],
        { searchTransactionHistory: true }))),
    ]);
    // Browser ticket preparation begins from a processed PlayBet. A matching
    // processed/confirmed status with no finalized receipt is expected during
    // that interval; it must keep waiting rather than halt the whole sponsor.
    // This is not a success or absence certificate: exact bytes and every fee
    // reservation remain held until the existing dual finalized proof passes.
    const nonfinal = statuses.map((result) => result.value[0]);
    const matchingNonfinal = statuses.every((result, index) => {
      const status = nonfinal[index];
      return result.value.length === 1 && status != null &&
        Number.isSafeInteger(result.context.slot) &&
        Number.isSafeInteger(status.slot) &&
        BigInt(status.slot) >= u64(row.observed_slot, "observed slot") &&
        result.context.slot >= status.slot && status.err === null &&
        (status.confirmationStatus === "processed" ||
          status.confirmationStatus === "confirmed");
    }) && nonfinal[0]!.slot === nonfinal[1]!.slot &&
      nonfinal[0]!.confirmationStatus === nonfinal[1]!.confirmationStatus;
    if (receipts[0] === null && receipts[1] === null &&
        (statuses.every((result) => result.value.length === 1 && result.value[0] === null) ||
          matchingNonfinal)) {
      const heights = await Promise.all(rpcs.map((rpc) => rpc.getBlockHeight("finalized")));
      if (heights.every((height) => Number.isSafeInteger(height) && height >= 0 &&
          BigInt(height) <= u64(row.last_valid_block_height, "last valid height"))) {
        return { kind: "pending", signatureHex: signature };
      }
      fail("receipt is absent after possible expiry or archival pruning; reservation stays held");
    }
    const [first, second] = receipts;
    if (!first || !second) fail("canonical RPCs disagree about finalized receipt availability");
    const proofs = [first, second].map((receipt, index) => {
      const status = statuses[index]!;
      if (!Number.isSafeInteger(status.context.slot) || status.context.slot < receipt.slot ||
          status.value.length !== 1 || status.value[0]?.confirmationStatus !== "finalized" ||
          status.value[0]?.slot !== receipt.slot ||
          JSON.stringify(status.value[0]?.err) !== JSON.stringify(receipt.meta?.err)) {
        fail("finalized status and receipt disagree");
      }
      return checkedReceipt(receipt, tx, row, sig);
    });
    if (JSON.stringify(first.meta?.err) !== JSON.stringify(second.meta?.err) ||
        Object.keys(proofs[0]!).some((field) =>
          proofs[0]![field as keyof typeof proofs[0]] !==
          proofs[1]![field as keyof typeof proofs[1]])) {
      fail("canonical finalized receipts disagree on result, slot, fee, or balance deltas");
    }
    const proof = proofs[0]!;
    await verifyCurrentProgramAndAccounts(primary, audit, ledger, tx, row,
      Number(proof.finalizedSlot), proof.succeeded);
    const finalGenesis = await Promise.all(rpcs.map((rpc) => rpc.getGenesisHash()));
    if (finalGenesis.some((value) => value !== ledger.identity.genesisHash)) {
      fail("RPC cluster changed during finalized reconciliation");
    }
    const compact: V4SponsorFinalizedPlacement = {
      signatureHex: proof.signatureHex, finalizedSlot: proof.finalizedSlot,
      sponsorPreLamports: proof.sponsorPreLamports,
      sponsorPostLamports: proof.sponsorPostLamports,
      feeLamports: proof.feeLamports,
      ownerRentLamports: proof.ownerRentLamports,
      playBetRentLamports: proof.playBetRentLamports,
    };
    if (proof.succeeded) ledger.recordFinalizedSuccess(key, compact);
    else ledger.recordFinalizedFailure(key, compact);
    return { kind: proof.succeeded ? "finalized_success" : "finalized_failure",
      signatureHex: signature, proof: compact };
  } catch (error) {
    ledger.halt("V4 sponsor finalized placement receipt is ambiguous; manual reconciliation required");
    if (error instanceof V4SponsorReceiptError) throw error;
    // RPC and deserialization errors can include credential-bearing URLs.
    throw new V4SponsorReceiptError("V4 sponsor receipt: RPC or journal proof unavailable");
  }
}
