import { createHash } from "node:crypto";
import {
  Connection, Keypair, PublicKey, SystemProgram, Transaction,
  type AccountInfo, type TransactionInstruction,
} from "@solana/web3.js";
import type { EngineStore } from "./store.ts";
import { decodePlayBet, decodeRound, decodeVault, PLAY_BET_ACCOUNT_BYTES } from "./solana.ts";
import { inspectSponsoredPlayTransaction, PlayRelayPolicyError } from "./play-relay-policy.ts";

const UPGRADEABLE_LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const U64_MAX = 0xffff_ffff_ffff_ffffn;
const MIN_STAKE = 10_000_000n;
const MAX_STAKE = 10_000_000_000n;
const MIN_TARGET_BPS = 10_103;
const MAX_TARGET_BPS = 1_000_000;
const SLOT_MARGIN = 2n;
const ISSUED_BLOCKHASH_TTL_MS = 90_000;
const MAX_ISSUED_BLOCKHASHES = 4_096;
const MAX_ACTIONS_PER_MINUTE = 8;
const DEFAULT_PLAYER_DAILY_LAMPORTS = 100_000_000;
const DEFAULT_GLOBAL_DAILY_LAMPORTS = 1_000_000_000;
const DEFAULT_SPONSOR_RESERVE_LAMPORTS = 100_000_000;
const MIN_SPONSOR_ACTION_LAMPORTS = 20_000;
const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export class PlayRelayError extends Error {
  readonly status: number;
  readonly signature?: string;
  constructor(status: number, message: string, signature?: string) {
    super(message);
    this.status = status;
    this.signature = signature;
  }
}

export interface PlayRelayCapabilities {
  version: 2;
  enabled: boolean;
  reason?: string;
  programId: string;
  genesisHash: string;
  sponsor: string;
}

export interface PlayRelaySubmitBody {
  action: "place" | "cashout";
  owner: string;
  transactionBase64: string;
  lastValidBlockHeight: number;
}

export interface PlayRelayOptions {
  connection: Connection;
  store: EngineStore;
  programId: PublicKey;
  vaultAddress: PublicKey;
  genesisHash: string;
  sponsor: Keypair;
  expectedProgramDataSha256: string;
  playerDailyLamports?: number;
  globalDailyLamports?: number;
  sponsorReserveLamports?: number;
}

type StoredSubmission = {
  owner: string; action: string; status: string; signature: string | null;
  last_valid_block_height: number | null;
  request_sha256: string | null; signed_transaction: Buffer | null;
  last_broadcast_at: number | null;
};
type PlayAccount = { owner: PublicKey; balance: bigint; bump: number };
type PlaySession = {
  owner: PublicKey; delegate: PublicKey; expiresAtSlot: bigint;
  maxStake: bigint; maxCumulativeStake: bigint; usedStake: bigint; active: boolean; bump: number;
};

function discriminator(namespace: "account" | "global", name: string): Buffer {
  return createHash("sha256").update(`${namespace}:${name}`).digest().subarray(0, 8);
}

function accountPayload(data: Buffer, name: string, length: number): Buffer {
  if (data.length !== length || !data.subarray(0, 8).equals(discriminator("account", name))) {
    throw new PlayRelayError(409, `${name} account is unavailable on this deployment`);
  }
  return data;
}

function decodePlayAccount(data: Buffer): PlayAccount {
  const bytes = accountPayload(data, "PlayAccount", 81);
  return {
    owner: new PublicKey(bytes.subarray(8, 40)),
    balance: bytes.readBigUInt64LE(40),
    bump: bytes[80],
  };
}

function decodePlaySession(data: Buffer): PlaySession {
  const bytes = accountPayload(data, "PlaySession", 106);
  const active = bytes[104];
  if (active > 1) throw new PlayRelayError(409, "play session account is malformed");
  return {
    owner: new PublicKey(bytes.subarray(8, 40)),
    delegate: new PublicKey(bytes.subarray(40, 72)),
    expiresAtSlot: bytes.readBigUInt64LE(72),
    maxStake: bytes.readBigUInt64LE(80),
    maxCumulativeStake: bytes.readBigUInt64LE(88),
    usedStake: bytes.readBigUInt64LE(96),
    active: active === 1,
    bump: bytes[105],
  };
}

function u64(value: bigint): Buffer {
  if (value < 0n || value > U64_MAX) throw new PlayRelayError(400, "invalid round id");
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(value);
  return bytes;
}

function pda(programId: PublicKey, ...seeds: Buffer[]): PublicKey {
  return PublicKey.findProgramAddressSync(seeds, programId)[0];
}

function multiplierAtSlot(elapsed: bigint): number {
  if (elapsed < 0n) throw new PlayRelayError(409, "flight has not begun");
  return Number((10_000n + 100n * elapsed + 3n * elapsed * elapsed) > BigInt(MAX_TARGET_BPS)
    ? BigInt(MAX_TARGET_BPS) : (10_000n + 100n * elapsed + 3n * elapsed * elapsed));
}

function requireKey(actual: PublicKey, expected: PublicKey, label: string) {
  if (!actual.equals(expected)) throw new PlayRelayError(400, `${label} does not match the authorized play account`);
}

function requireAccounts(
  instruction: TransactionInstruction,
  expected: ReadonlyArray<{ key: PublicKey; writable: boolean; signer: boolean }>,
) {
  if (instruction.keys.length !== expected.length) throw new PlayRelayError(400, "unexpected play account count");
  expected.forEach((entry, index) => {
    const actual = instruction.keys[index];
    if (!actual.pubkey.equals(entry.key) || actual.isWritable !== entry.writable || actual.isSigner !== entry.signer) {
      throw new PlayRelayError(400, `invalid play account ${index}`);
    }
  });
}

function requireProgramAccount(info: AccountInfo<Buffer> | null, programId: PublicKey, label: string): Buffer {
  if (!info || !info.owner.equals(programId)) throw new PlayRelayError(409, `${label} is not a verified program account`);
  return info.data;
}

function parseOwner(raw: unknown): PublicKey {
  if (typeof raw !== "string" || raw.length < 32 || raw.length > 44) throw new PlayRelayError(400, "invalid owner address");
  try {
    const owner = new PublicKey(raw);
    if (owner.toBase58() !== raw) throw new Error("noncanonical owner");
    return owner;
  } catch { throw new PlayRelayError(400, "invalid owner address"); }
}

function strictBase64(raw: unknown): Buffer {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 1_644 || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) {
    throw new PlayRelayError(400, "invalid transaction encoding");
  }
  const bytes = Buffer.from(raw, "base64");
  if (bytes.toString("base64") !== raw) throw new PlayRelayError(400, "invalid transaction encoding");
  return bytes;
}

function signatureBase58(bytes: Uint8Array): string {
  let number = BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
  let encoded = "";
  while (number > 0n) {
    encoded = BASE58_ALPHABET[Number(number % 58n)] + encoded;
    number /= 58n;
  }
  let zeroes = 0;
  while (zeroes < bytes.length && bytes[zeroes] === 0) zeroes += 1;
  return "1".repeat(zeroes) + encoded;
}

/**
 * Sponsors only transactions signed by an active, wallet-authorized PlaySession.
 * This service is intentionally limited to Devnet/localnet and needs an exact
 * ProgramData hash before it advertises the V2 capability.
 */
export class PlayRelay {
  readonly programId: PublicKey;
  readonly sponsorAddress: PublicKey;
  readonly genesisHash: string;
  private readonly connection: Connection;
  private readonly store: EngineStore;
  private readonly vaultAddress: PublicKey;
  private readonly sponsor: Keypair;
  private readonly expectedProgramDataSha256: string;
  private readonly playerDailyLamports: number;
  private readonly globalDailyLamports: number;
  private readonly sponsorReserveLamports: number;
  private readonly issuedBlockhashes = new Map<string, { lastValidBlockHeight: number; expiresAt: number }>();
  private deployed = false;
  private deploymentReason = "V2 program deployment has not been verified";
  private verifiedAt = 0;
  private verificationInFlight: Promise<void> | null = null;
  private ready = false;
  private readinessReason = "Play vault and sponsor have not been verified";
  private readinessAt = 0;
  private readinessInFlight: Promise<void> | null = null;
  private playBetRentLamports: number | null = null;

  constructor(options: PlayRelayOptions) {
    this.connection = options.connection;
    this.store = options.store;
    this.programId = options.programId;
    this.vaultAddress = options.vaultAddress;
    this.genesisHash = options.genesisHash;
    this.sponsor = options.sponsor;
    this.sponsorAddress = options.sponsor.publicKey;
    this.expectedProgramDataSha256 = options.expectedProgramDataSha256.toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(this.expectedProgramDataSha256)) {
      throw new Error("ENGINE_PLAY_PROGRAMDATA_SHA256 must be 64 hex characters");
    }
    this.playerDailyLamports = options.playerDailyLamports ?? DEFAULT_PLAYER_DAILY_LAMPORTS;
    this.globalDailyLamports = options.globalDailyLamports ?? DEFAULT_GLOBAL_DAILY_LAMPORTS;
    this.sponsorReserveLamports = options.sponsorReserveLamports ?? DEFAULT_SPONSOR_RESERVE_LAMPORTS;
    for (const value of [this.playerDailyLamports, this.globalDailyLamports, this.sponsorReserveLamports]) {
      if (!Number.isSafeInteger(value) || value < 10_000 || value > 10_000_000_000) {
        throw new Error("invalid play sponsor budget");
      }
    }
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS play_relay_submissions (
        digest TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        action TEXT NOT NULL,
        reserved_lamports INTEGER NOT NULL CHECK(reserved_lamports > 0),
        status TEXT NOT NULL CHECK(status IN ('pending','submitted','failed')),
        signature TEXT,
        last_valid_block_height INTEGER NOT NULL,
        request_sha256 TEXT,
        signed_transaction BLOB,
        last_broadcast_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS play_relay_owner_time ON play_relay_submissions(owner, created_at);
      CREATE INDEX IF NOT EXISTS play_relay_time ON play_relay_submissions(created_at);
    `);
    // A pre-release database may already contain the pilot table. Old rows
    // cannot supply a trustworthy expiry and therefore must not be replayed.
    const columns = this.store.db.prepare("PRAGMA table_info(play_relay_submissions)").all() as { name: string }[];
    if (!columns.some((column) => column.name === "last_valid_block_height")) {
      this.store.db.exec("ALTER TABLE play_relay_submissions ADD COLUMN last_valid_block_height INTEGER");
    }
    if (!columns.some((column) => column.name === "request_sha256")) {
      this.store.db.exec("ALTER TABLE play_relay_submissions ADD COLUMN request_sha256 TEXT");
    }
    if (!columns.some((column) => column.name === "signed_transaction")) {
      this.store.db.exec("ALTER TABLE play_relay_submissions ADD COLUMN signed_transaction BLOB");
    }
    if (!columns.some((column) => column.name === "last_broadcast_at")) {
      this.store.db.exec("ALTER TABLE play_relay_submissions ADD COLUMN last_broadcast_at INTEGER");
    }
  }

  private async verifyDeployment(force = false): Promise<void> {
    if (!force && Date.now() - this.verifiedAt < 30_000) return;
    if (this.verificationInFlight) return this.verificationInFlight;
    this.verificationInFlight = (async () => {
      this.deployed = false;
      this.deploymentReason = "V2 program deployment could not be verified";
      try {
        const program = await this.connection.getAccountInfo(this.programId, "confirmed");
        if (!program?.executable || !program.owner.equals(UPGRADEABLE_LOADER) ||
            program.data.length !== 36 || program.data.readUInt32LE(0) !== 2) {
          throw new Error("program is not an upgradeable deployment");
        }
        const programDataAddress = new PublicKey(program.data.subarray(4, 36));
        const data = await this.connection.getAccountInfo(programDataAddress, "confirmed");
        if (!data || !data.owner.equals(UPGRADEABLE_LOADER) || data.data.length < 45 || data.data.readUInt32LE(0) !== 3) {
          throw new Error("ProgramData account is unavailable");
        }
        const hash = createHash("sha256").update(data.data).digest("hex");
        if (hash !== this.expectedProgramDataSha256) throw new Error("ProgramData fingerprint does not match V2 release");
        this.deployed = true;
        this.deploymentReason = "";
      } catch {
        this.deploymentReason = "V2 program deployment is not verified";
      } finally {
        this.verifiedAt = Date.now();
      }
    })();
    try { await this.verificationInFlight; }
    finally { this.verificationInFlight = null; }
  }

  private async verifyReadiness(): Promise<void> {
    await this.verifyDeployment();
    if (!this.deployed || Date.now() - this.readinessAt < 3_000) return;
    if (this.readinessInFlight) return this.readinessInFlight;
    this.readinessInFlight = (async () => {
      this.ready = false;
      this.readinessReason = "Play vault or sponsor is unavailable";
      try {
        const [genesisHash, vaultInfo, sponsorBalance, betRent] = await Promise.all([
          this.connection.getGenesisHash(),
          this.connection.getAccountInfo(this.vaultAddress, "confirmed"),
          this.connection.getBalance(this.sponsorAddress, "confirmed"),
          this.playBetRentLamports === null
            ? this.connection.getMinimumBalanceForRentExemption(PLAY_BET_ACCOUNT_BYTES, "confirmed")
            : Promise.resolve(this.playBetRentLamports),
        ]);
        if (genesisHash !== this.genesisHash) throw new Error("RPC cluster changed");
        requireKey(this.vaultAddress, pda(this.programId, Buffer.from("vault")), "vault PDA");
        decodeVault(requireProgramAccount(vaultInfo, this.programId, "vault"));
        if (!Number.isSafeInteger(betRent) || betRent < 0) throw new Error("invalid play bet rent quote");
        this.playBetRentLamports = betRent;
        if (sponsorBalance < this.sponsorReserveLamports + betRent + MIN_SPONSOR_ACTION_LAMPORTS) {
          throw new Error("sponsor balance below reserve");
        }
        this.ready = true;
        this.readinessReason = "";
      } catch {
        this.readinessReason = "Play vault, RPC cluster, or sponsor balance is not ready";
      } finally {
        this.readinessAt = Date.now();
      }
    })();
    try { await this.readinessInFlight; }
    finally { this.readinessInFlight = null; }
  }

  async capabilities(): Promise<PlayRelayCapabilities> {
    await this.verifyReadiness();
    const enabled = this.deployed && this.ready;
    return {
      version: 2,
      enabled,
      ...(!enabled ? { reason: this.deployed ? this.readinessReason : this.deploymentReason } : {}),
      programId: this.programId.toBase58(),
      genesisHash: this.genesisHash,
      sponsor: this.sponsorAddress.toBase58(),
    };
  }

  private async requireDeployment(): Promise<void> {
    await this.verifyReadiness();
    if (!this.deployed || !this.ready) {
      throw new PlayRelayError(503, this.deployed ? this.readinessReason : this.deploymentReason);
    }
  }

  async blockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
    await this.requireDeployment();
    const quote = await this.connection.getLatestBlockhash("confirmed");
    const now = Date.now();
    for (const [hash, entry] of this.issuedBlockhashes) if (entry.expiresAt <= now) this.issuedBlockhashes.delete(hash);
    if (this.issuedBlockhashes.size >= MAX_ISSUED_BLOCKHASHES) {
      this.issuedBlockhashes.delete(this.issuedBlockhashes.keys().next().value!);
    }
    this.issuedBlockhashes.set(quote.blockhash, { lastValidBlockHeight: quote.lastValidBlockHeight, expiresAt: now + ISSUED_BLOCKHASH_TTL_MS });
    return quote;
  }

  private async validateOnChain(
    transaction: Transaction, action: "place" | "cashout", owner: PublicKey, delegate: PublicKey,
  ): Promise<number> {
    const instruction = transaction.instructions.find((entry) => entry.programId.equals(this.programId))!;
    const roundAddress = instruction.keys[action === "place" ? 1 : 0]?.pubkey;
    if (!roundAddress) throw new PlayRelayError(400, "missing round account");
    const playAddress = pda(this.programId, Buffer.from("play"), owner.toBuffer());
    const sessionAddress = pda(this.programId, Buffer.from("play_session"), owner.toBuffer());
    const playBetAddress = pda(this.programId, Buffer.from("play_bet"), roundAddress.toBuffer(), owner.toBuffer());
    const addresses = [this.vaultAddress, roundAddress, playAddress, sessionAddress, playBetAddress];
    const { context, value } = await this.connection.getMultipleAccountsInfoAndContext(addresses, "confirmed");
    const [vaultInfo, roundInfo, playInfo, sessionInfo, playBetInfo] = value;
    const vault = decodeVault(requireProgramAccount(vaultInfo, this.programId, "vault"));
    const round = decodeRound(requireProgramAccount(roundInfo, this.programId, "round"));
    const play = decodePlayAccount(requireProgramAccount(playInfo, this.programId, "play balance"));
    const session = decodePlaySession(requireProgramAccount(sessionInfo, this.programId, "play session"));
    requireKey(play.owner, owner, "play owner");
    requireKey(session.owner, owner, "session owner");
    requireKey(session.delegate, delegate, "session delegate");
    requireKey(round.vault, this.vaultAddress, "round vault");
    requireKey(roundAddress, pda(this.programId, Buffer.from("round"), u64(round.id)), "round PDA");
    requireKey(this.vaultAddress, pda(this.programId, Buffer.from("vault")), "vault PDA");
    if (!session.active) throw new PlayRelayError(409, "play session was revoked");
    if (!vault.active || vault.activeRoundId !== round.id || round.state !== 0) {
      throw new PlayRelayError(409, "round is no longer open");
    }
    const slot = BigInt(context.slot);
    if (action === "place") {
      if (vault.paused || vault.chainRequiresRotation || slot + SLOT_MARGIN >= round.startSlot) {
        throw new PlayRelayError(409, "betting is closing; wait for the next round");
      }
      if (session.expiresAtSlot < round.endSlot || slot > session.expiresAtSlot) {
        throw new PlayRelayError(409, "play session expires before the flight ends");
      }
      if (playBetInfo) throw new PlayRelayError(409, "a play bet already exists for this round");
      requireAccounts(instruction, [
        { key: this.vaultAddress, writable: true, signer: false },
        { key: roundAddress, writable: true, signer: false },
        { key: playAddress, writable: true, signer: false },
        { key: sessionAddress, writable: true, signer: false },
        { key: playBetAddress, writable: true, signer: false },
        { key: delegate, writable: false, signer: true },
        { key: this.sponsorAddress, writable: true, signer: true },
        { key: SystemProgram.programId, writable: false, signer: false },
      ]);
      if (instruction.data.length !== 20 || !instruction.data.subarray(0, 8).equals(discriminator("global", "place_play_bet"))) {
        throw new PlayRelayError(400, "invalid play bet arguments");
      }
      const stake = instruction.data.readBigUInt64LE(8);
      const maxCashoutBps = instruction.data.readUInt32LE(16);
      if (stake < MIN_STAKE || stake > MAX_STAKE || stake > play.balance || stake > session.maxStake ||
          session.usedStake + stake > session.maxCumulativeStake) {
        throw new PlayRelayError(409, "stake exceeds balance or session limit");
      }
      if (maxCashoutBps < MIN_TARGET_BPS || maxCashoutBps > MAX_TARGET_BPS ||
          maxCashoutBps > multiplierAtSlot(round.endSlot - round.startSlot)) {
        throw new PlayRelayError(400, "invalid maximum cashout cap");
      }
      if (this.playBetRentLamports === null) {
        this.playBetRentLamports = await this.connection.getMinimumBalanceForRentExemption(PLAY_BET_ACCOUNT_BYTES, "confirmed");
      }
      return this.playBetRentLamports;
    }
    if (slot <= round.startSlot || slot + SLOT_MARGIN > round.endSlot || slot + SLOT_MARGIN > session.expiresAtSlot) {
      throw new PlayRelayError(409, "cashout window is closed or session expired");
    }
    requireAccounts(instruction, [
      { key: roundAddress, writable: false, signer: false },
      { key: playBetAddress, writable: true, signer: false },
      { key: sessionAddress, writable: false, signer: false },
      { key: delegate, writable: false, signer: true },
      { key: this.sponsorAddress, writable: true, signer: true },
    ]);
    if (instruction.data.length !== 8 || !instruction.data.equals(discriminator("global", "request_play_cashout"))) {
      throw new PlayRelayError(400, "invalid play cashout arguments");
    }
    const bet = decodePlayBet(requireProgramAccount(playBetInfo, this.programId, "play bet"));
    requireKey(bet.round, roundAddress, "play bet round");
    requireKey(bet.player, owner, "play bet owner");
    if (bet.settled || bet.requestedBps !== 0 || multiplierAtSlot(slot + SLOT_MARGIN - round.startSlot) > bet.maxCashoutBps) {
      throw new PlayRelayError(409, "cashout is already requested or beyond its cap");
    }
    return 0;
  }

  private reserve(digest: string, owner: string, action: string, lamports: number, lastValidBlockHeight: number,
    requestSha256: string, signature: string, signed: Buffer): StoredSubmission | null {
    const now = Date.now();
    this.store.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.findSubmission(digest);
      if (existing) { this.store.db.exec("COMMIT"); return existing; }
      const minute = this.store.db.prepare("SELECT COUNT(*) AS count FROM play_relay_submissions WHERE owner = ? AND created_at >= ?")
        .get(owner, now - 60_000) as { count: number };
      if (minute.count >= MAX_ACTIONS_PER_MINUTE) throw new PlayRelayError(429, "play relay rate limit reached");
      const player = this.store.db.prepare("SELECT COALESCE(SUM(reserved_lamports),0) AS spent FROM play_relay_submissions WHERE owner = ? AND created_at >= ?")
        .get(owner, now - 86_400_000) as { spent: number };
      const global = this.store.db.prepare("SELECT COALESCE(SUM(reserved_lamports),0) AS spent FROM play_relay_submissions WHERE created_at >= ?")
        .get(now - 86_400_000) as { spent: number };
      if (player.spent + lamports > this.playerDailyLamports || global.spent + lamports > this.globalDailyLamports) {
        throw new PlayRelayError(429, "play sponsor fee budget reached");
      }
      this.store.db.prepare("INSERT INTO play_relay_submissions(digest,owner,action,reserved_lamports,status,signature,last_valid_block_height,request_sha256,signed_transaction,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .run(digest, owner, action, lamports, "pending", signature, lastValidBlockHeight, requestSha256, signed, now);
      this.store.db.exec("COMMIT");
      return null;
    } catch (error) {
      this.store.db.exec("ROLLBACK");
      throw error;
    }
  }

  private findSubmission(digest: string): StoredSubmission | null {
    return this.store.db.prepare("SELECT owner, action, status, signature, last_valid_block_height, request_sha256, signed_transaction, last_broadcast_at FROM play_relay_submissions WHERE digest = ?")
      .get(digest) as StoredSubmission | undefined ?? null;
  }

  private async broadcastStored(digest: string, existing: StoredSubmission, action: "place" | "cashout", lastValidBlockHeight: number) {
    if (!existing.signature || !existing.signed_transaction) {
      throw new PlayRelayError(503, "prior play submission status is unknown; check the on-chain position before retrying", existing.signature ?? undefined);
    }
    const now = Date.now();
    // Claim at most one rebroadcast per second. All attempts use the identical
    // serialized transaction and signature already persisted in the budget row.
    const claimed = this.store.db.prepare(`UPDATE play_relay_submissions SET last_broadcast_at = ?
      WHERE digest = ? AND status != 'failed' AND (last_broadcast_at IS NULL OR last_broadcast_at < ?)`) 
      .run(now, digest, now - 1_000).changes;
    if (!claimed) return { signature: existing.signature, lastValidBlockHeight };
    try {
      const rpcSignature = await this.connection.sendRawTransaction(existing.signed_transaction, {
        skipPreflight: action === "cashout", preflightCommitment: "confirmed", maxRetries: 0,
      });
      if (rpcSignature !== existing.signature) throw new Error("RPC returned a different transaction signature");
      this.store.db.prepare("UPDATE play_relay_submissions SET status = 'submitted' WHERE digest = ?")
        .run(digest);
      return { signature: existing.signature, lastValidBlockHeight };
    } catch {
      throw new PlayRelayError(503, "play broadcast status is unknown; the identical signed transaction may be retried while eligible", existing.signature);
    }
  }

  private async previousResult(existing: StoredSubmission, digest: string, requestSha256: string,
    transaction: Transaction, delegate: PublicKey, owner: PublicKey, action: "place" | "cashout", lastValidBlockHeight: number) {
    if (existing.request_sha256 === null || existing.signed_transaction === null) {
      throw new PlayRelayError(503, "prior pre-upgrade play request cannot be safely rebroadcast; check the on-chain position", existing.signature ?? undefined);
    }
    if (existing.owner !== owner.toBase58() || existing.action !== action || existing.request_sha256 !== requestSha256) {
      throw new PlayRelayError(400, "play request bytes do not match original submission");
    }
    if (existing.last_valid_block_height !== lastValidBlockHeight) {
      throw new PlayRelayError(409, "play request blockhash expiry differs from the original submission");
    }
    if (existing.status === "failed") throw new PlayRelayError(409, "prior play transaction failed on-chain; sign a fresh transaction if the window remains open", existing.signature ?? undefined);
    if (existing.signature) {
      try {
        const status = await this.connection.getSignatureStatus(existing.signature, { searchTransactionHistory: true });
        if (status.value?.err) {
          this.store.db.prepare("UPDATE play_relay_submissions SET status = 'failed' WHERE digest = ?").run(digest);
          throw new PlayRelayError(409, "play transaction failed on-chain; sign a fresh transaction if the window remains open", existing.signature);
        }
        if (status.value && status.value.err === null) {
          this.store.db.prepare("UPDATE play_relay_submissions SET status = 'submitted' WHERE signature = ?")
            .run(existing.signature);
          return { signature: existing.signature, lastValidBlockHeight };
        }
      } catch (error) {
        if (error instanceof PlayRelayError) throw error;
        // An unavailable status RPC does not make identical-byte rebroadcast unsafe.
      }
    }
    let height: number;
    try { height = await this.connection.getBlockHeight("confirmed"); }
    catch { throw new PlayRelayError(503, "play blockhash validity is unknown; check the on-chain position", existing.signature ?? undefined); }
    if (height >= lastValidBlockHeight) {
      throw new PlayRelayError(503, "signed play blockhash expired and inclusion is unknown; check the on-chain position", existing.signature ?? undefined);
    }
    try { await this.validateOnChain(transaction, action, owner, delegate); }
    catch {
      throw new PlayRelayError(503, "prior play status is unknown and this action is no longer eligible; check the on-chain position", existing.signature ?? undefined);
    }
    return this.broadcastStored(digest, existing, action, lastValidBlockHeight);
  }

  async submit(body: Record<string, unknown>): Promise<{ signature: string; lastValidBlockHeight: number }> {
    await this.requireDeployment();
    if (body.action !== "place" && body.action !== "cashout") throw new PlayRelayError(400, "invalid play action");
    const owner = parseOwner(body.owner);
    const lastValidBlockHeight = body.lastValidBlockHeight;
    if (typeof lastValidBlockHeight !== "number" || !Number.isSafeInteger(lastValidBlockHeight) || lastValidBlockHeight < 1) {
      throw new PlayRelayError(400, "invalid blockhash expiry");
    }
    const raw = strictBase64(body.transactionBase64);
    let inspected: ReturnType<typeof inspectSponsoredPlayTransaction>;
    try { inspected = inspectSponsoredPlayTransaction(raw, this.sponsorAddress, this.programId); }
    catch (error) {
      if (error instanceof PlayRelayPolicyError) throw new PlayRelayError(400, error.message);
      throw error;
    }
    if ((body.action === "place" && inspected.action !== "place_play_bet") ||
        (body.action === "cashout" && inspected.action !== "request_play_cashout")) {
      throw new PlayRelayError(400, "play action does not match signed transaction");
    }
    const digest = createHash("sha256").update(inspected.transaction.serializeMessage()).digest("hex");
    const requestSha256 = createHash("sha256").update(raw).digest("hex");
    const earlier = this.findSubmission(digest);
    if (earlier) return this.previousResult(earlier, digest, requestSha256,
      inspected.transaction, inspected.delegate, owner, body.action, lastValidBlockHeight);
    const issued = this.issuedBlockhashes.get(inspected.transaction.recentBlockhash!);
    if (!issued || issued.expiresAt <= Date.now() || issued.lastValidBlockHeight !== lastValidBlockHeight) {
      throw new PlayRelayError(409, "play blockhash expired; request a fresh one");
    }
    if (await this.connection.getBlockHeight("confirmed") >= lastValidBlockHeight) {
      throw new PlayRelayError(409, "play blockhash expired; request a fresh one");
    }
    const rentLamports = await this.validateOnChain(inspected.transaction, body.action, owner, inspected.delegate);
    const budgetLamports = inspected.estimatedMaximumFeeLamports + rentLamports;
    if (!Number.isSafeInteger(budgetLamports) || budgetLamports <= 0) throw new PlayRelayError(503, "invalid sponsor cost quote");
    const sponsorBalance = await this.connection.getBalance(this.sponsorAddress, "confirmed");
    if (sponsorBalance < budgetLamports + this.sponsorReserveLamports) {
      throw new PlayRelayError(503, "play sponsor has insufficient fee balance");
    }
    inspected.transaction.partialSign(this.sponsor);
    const signed = inspected.transaction.serialize({ requireAllSignatures: true, verifySignatures: true });
    const signatureBytes = inspected.transaction.signatures[0]?.signature;
    if (!signatureBytes) throw new PlayRelayError(503, "sponsor signature was not produced");
    const signature = signatureBase58(signatureBytes);
    const existing = this.reserve(digest, owner.toBase58(), body.action, budgetLamports, lastValidBlockHeight,
      requestSha256, signature, signed);
    if (existing) return this.previousResult(existing, digest, requestSha256,
      inspected.transaction, inspected.delegate, owner, body.action, lastValidBlockHeight);
    return this.broadcastStored(digest, this.findSubmission(digest)!, body.action, lastValidBlockHeight);
  }
}
