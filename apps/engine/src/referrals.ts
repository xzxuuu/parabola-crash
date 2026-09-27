import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { Connection, PublicKey, type ParsedTransactionWithMeta } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, MAINNET_GENESIS_HASH, TESTNET_GENESIS_HASH } from "./cluster.ts";
import type { EngineStore } from "./store.ts";

const CHALLENGE_TTL_MS = 5 * 60_000;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const PLACE_BET_DISCRIMINATOR = createHash("sha256").update("global:place_bet").digest().subarray(0, 8);
const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const RESERVED_HANDLES = new Set([
  "admin", "administrator", "api", "dev", "help", "moderator", "official",
  "parabola", "phantom", "solana", "staff", "support", "system", "team",
]);

export type ReferralAction = "register" | "dashboard";

export class ReferralError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

function address(input: unknown, label: string): string {
  if (typeof input !== "string" || input.length < 32 || input.length > 44) {
    throw new ReferralError(400, `invalid ${label} address`);
  }
  try {
    const key = new PublicKey(input);
    if (key.toBase58() !== input) throw new Error("non-canonical address");
    return input;
  } catch { throw new ReferralError(400, `invalid ${label} address`); }
}

function handle(input: unknown): string {
  if (typeof input !== "string") throw new ReferralError(400, "invalid handle");
  if (!/^[A-Za-z0-9-]+$/.test(input)) {
    throw new ReferralError(400, "handle must use ASCII letters, digits, or hyphens");
  }
  const normalized = input.toLowerCase();
  if (normalized.length < 3 || normalized.length > 24 ||
      !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(normalized) || RESERVED_HANDLES.has(normalized)) {
    throw new ReferralError(400, "handle must be 3–24 ASCII letters, digits, or single hyphens; start with a letter; and not be reserved");
  }
  return normalized;
}

function signatureBytes(input: unknown): Buffer {
  if (typeof input !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(input)) {
    throw new ReferralError(400, "signature must be a base64-encoded 64-byte wallet signature");
  }
  const bytes = Buffer.from(input, "base64");
  if (bytes.length !== 64 || bytes.toString("base64") !== input) {
    throw new ReferralError(400, "invalid wallet signature encoding");
  }
  return bytes;
}

function verifyWalletSignature(wallet: string, message: string, encodedSignature: unknown): boolean {
  const key = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, new PublicKey(wallet).toBuffer()]),
    format: "der", type: "spki",
  });
  return verify(null, Buffer.from(message, "utf8"), key, signatureBytes(encodedSignature));
}

/** Decode the base58 instruction bytes without relying on an undeclared transitive package. */
function decodeBase58(value: string): Buffer {
  if (value.length === 0 || value.length > 256) throw new Error("invalid instruction bytes");
  let number = 0n;
  for (const character of value) {
    const digit = BASE58_ALPHABET.indexOf(character);
    if (digit < 0) throw new Error("invalid base58 instruction bytes");
    number = number * 58n + BigInt(digit);
  }
  const hex = number.toString(16);
  const bytes = number === 0n ? Buffer.alloc(0) : Buffer.from(hex.length % 2 ? `0${hex}` : hex, "hex");
  const zeros = value.match(/^1*/)?.[0].length ?? 0;
  return Buffer.concat([Buffer.alloc(zeros), bytes]);
}

interface ChallengeRow {
  wallet: string;
  action: ReferralAction;
  referrer: string | null;
  origin: string;
  message: string;
  expires_at: number;
}

interface BindingRow {
  wallet: string;
  referrer: string;
  registered_at_slot: string;
  registered_at: number;
}

interface HandleChallengeRow {
  wallet: string;
  handle: string;
  origin: string;
  message: string;
  expires_at: number;
}

interface HandleRow {
  handle: string;
  wallet: string;
}

export interface ReferralChallenge {
  nonce: string;
  message: string;
  expiresAt: number;
}

export interface ReferralRegistration {
  wallet: string;
  referrer: string;
  registeredAtSlot: string;
  eligibleAfterSlot: string;
  registeredAt: number;
  status: "registered" | "already-registered";
}

export interface ReferralDashboard {
  source: "confirmed-solana-transaction-proofs";
  network: "devnet" | "localnet";
  programId: string;
  wallet: string;
  handle: string | null;
  referralCode: string;
  invitePath: string;
  referredWallets: number;
  activeReferredWallets: number;
  attributedBetCount: number;
  attributedStakeLamports: string;
  proofCoverage: "submitted-transactions-only";
  rewards: { status: "not-enabled"; claimableLamports: "0" };
  binding: { referrer: string; registeredAtSlot: string } | null;
}

export interface ReferralHandleClaim {
  wallet: string;
  handle: string;
  status: "claimed" | "already-owned";
  invitePath: string;
}

interface VerifiedBet {
  wallet: string;
  stakeLamports: string;
  roundAddress: string;
  instructionIndex: number;
}

/** Each bet receipt must be checked against a successful, confirmed program transaction. */
export function verifiedPlaceBets(
  transaction: ParsedTransactionWithMeta,
  programId: PublicKey,
  vaultAddress: PublicKey,
): VerifiedBet[] {
  if (!transaction.meta || transaction.meta.err !== null || !Number.isSafeInteger(transaction.slot)) return [];
  const signers = new Set(transaction.transaction.message.accountKeys.filter((key) => key.signer).map((key) => key.pubkey.toBase58()));
  const result: VerifiedBet[] = [];
  for (const [instructionIndex, instruction] of transaction.transaction.message.instructions.entries()) {
    if (!("accounts" in instruction) || instruction.programId.toBase58() !== programId.toBase58()) continue;
    if (instruction.accounts.length < 5 || instruction.accounts[0].toBase58() !== vaultAddress.toBase58()) continue;
    let data: Buffer;
    try { data = decodeBase58(instruction.data); } catch { continue; }
    if (data.length !== 28 || !data.subarray(0, 8).equals(PLACE_BET_DISCRIMINATOR)) continue;
    const round = instruction.accounts[1];
    const bet = instruction.accounts[2];
    const player = instruction.accounts[3];
    const wallet = player.toBase58();
    if (!signers.has(wallet)) continue;
    const nonce = data.readBigUInt64LE(8);
    const stake = data.readBigUInt64LE(16);
    const maxCashoutBps = data.readUInt32LE(24);
    if (stake === 0n || maxCashoutBps < 10_000) continue;
    const nonceBytes = Buffer.alloc(8);
    nonceBytes.writeBigUInt64LE(nonce);
    const [expectedBet] = PublicKey.findProgramAddressSync(
      [Buffer.from("bet"), round.toBuffer(), player.toBuffer(), nonceBytes], programId,
    );
    if (!expectedBet.equals(bet)) continue;
    result.push({ wallet, stakeLamports: stake.toString(), roundAddress: round.toBase58(), instructionIndex });
  }
  return result;
}

export function verifiedReferralNetwork(rpcUrl: string, genesisHash: string, allowLocalnet = false): "devnet" | "localnet" {
  const url = new URL(rpcUrl);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!loopback && url.protocol !== "https:") {
    throw new Error("remote referral RPC requires HTTPS");
  }
  if (loopback && url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("local referral RPC requires HTTP or HTTPS");
  }
  if (genesisHash === DEVNET_GENESIS_HASH) return "devnet";
  if (genesisHash === MAINNET_GENESIS_HASH || genesisHash === TESTNET_GENESIS_HASH) {
    throw new Error("referral pilot cannot run against Mainnet or Testnet genesis, including through a loopback proxy");
  }
  if (!loopback) throw new Error("referral pilot requires canonical Devnet genesis");
  if (!allowLocalnet) throw new Error("referral pilot requires Devnet genesis; localnet requires explicit ENGINE_REFERRALS_ALLOW_LOCALNET=1");
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(genesisHash)) throw new Error("localnet RPC returned an invalid genesis hash");
  return "localnet";
}

export class ReferralService {
  private readonly connection: Pick<Connection, "getSlot" | "getParsedTransaction">;
  private readonly store: EngineStore;
  private readonly programId: PublicKey;
  private readonly vaultAddress: PublicKey;
  readonly network: "devnet" | "localnet";

  get programIdString() { return this.programId.toBase58(); }
  get vaultAddressString() { return this.vaultAddress.toBase58(); }

  constructor(
    store: EngineStore,
    connection: Pick<Connection, "getSlot" | "getParsedTransaction">,
    programId: PublicKey,
    vaultAddress: PublicKey,
    network: "devnet" | "localnet",
  ) {
    this.store = store;
    this.connection = connection;
    this.programId = programId;
    this.vaultAddress = vaultAddress;
    this.network = network;
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS referral_challenges (
        nonce TEXT PRIMARY KEY,
        wallet TEXT NOT NULL,
        action TEXT NOT NULL CHECK(action IN ('register','dashboard')),
        referrer TEXT,
        origin TEXT NOT NULL,
        message TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS referral_challenges_expires ON referral_challenges(expires_at);
      CREATE TABLE IF NOT EXISTS referral_bindings (
        wallet TEXT PRIMARY KEY,
        referrer TEXT NOT NULL,
        registered_at_slot TEXT NOT NULL,
        registered_at INTEGER NOT NULL,
        CHECK(wallet <> referrer)
      );
      CREATE INDEX IF NOT EXISTS referral_bindings_referrer ON referral_bindings(referrer);
      CREATE TABLE IF NOT EXISTS referral_bets (
        signature TEXT NOT NULL,
        instruction_index INTEGER NOT NULL,
        wallet TEXT NOT NULL REFERENCES referral_bindings(wallet),
        referrer TEXT NOT NULL,
        round_address TEXT NOT NULL,
        stake_lamports TEXT NOT NULL,
        slot TEXT NOT NULL,
        PRIMARY KEY(signature, instruction_index)
      );
      CREATE INDEX IF NOT EXISTS referral_bets_referrer ON referral_bets(referrer);
      CREATE TABLE IF NOT EXISTS referral_handles (
        handle TEXT PRIMARY KEY COLLATE NOCASE,
        wallet TEXT NOT NULL UNIQUE,
        claimed_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS referral_handle_challenges (
        nonce TEXT PRIMARY KEY,
        wallet TEXT NOT NULL,
        handle TEXT NOT NULL,
        origin TEXT NOT NULL,
        message TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS referral_handle_challenges_expires ON referral_handle_challenges(expires_at);
    `);
  }

  handleForWallet(walletInput: unknown): { wallet: string; handle: string | null } {
    const wallet = address(walletInput, "wallet");
    const row = this.store.db.prepare("SELECT handle FROM referral_handles WHERE wallet = ?").get(wallet) as Pick<HandleRow, "handle"> | undefined;
    return { wallet, handle: row?.handle ?? null };
  }

  resolveRef(refInput: unknown): { wallet: string; handle: string | null; code: string } {
    if (typeof refInput !== "string") throw new ReferralError(400, "invalid referral code");
    if (refInput.length >= 32) {
      const wallet = address(refInput, "referrer");
      const claim = this.handleForWallet(wallet);
      return { wallet, handle: claim.handle, code: wallet };
    }
    const alias = handle(refInput);
    const row = this.store.db.prepare("SELECT wallet FROM referral_handles WHERE handle = ?").get(alias) as Pick<HandleRow, "wallet"> | undefined;
    if (!row) throw new ReferralError(404, "referral handle not found");
    return { wallet: row.wallet, handle: alias, code: alias };
  }

  createHandleChallenge(walletInput: unknown, handleInput: unknown, origin: string): ReferralChallenge & { handle: string } {
    const wallet = address(walletInput, "wallet");
    const alias = handle(handleInput);
    const existing = this.store.db.prepare("SELECT handle FROM referral_handles WHERE wallet = ?").get(wallet) as Pick<HandleRow, "handle"> | undefined;
    if (existing && existing.handle !== alias) throw new ReferralError(409, "wallet already owns a different permanent handle");
    const owner = this.store.db.prepare("SELECT wallet FROM referral_handles WHERE handle = ?").get(alias) as Pick<HandleRow, "wallet"> | undefined;
    if (owner && owner.wallet !== wallet) throw new ReferralError(409, "handle is already claimed");
    const nonce = randomBytes(24).toString("base64url");
    const expiresAt = Date.now() + CHALLENGE_TTL_MS;
    const message = [
      "PARABOLA referral handle v1", `Origin: ${origin}`, `Program: ${this.programId.toBase58()}`,
      `Network: ${this.network}`, "Action: claim-handle", `Wallet: ${wallet}`,
      `Handle: ${alias}`, `Nonce: ${nonce}`, `Expires: ${expiresAt}`,
      "This signature does not move funds or authorize a wager.",
    ].join("\n");
    this.store.db.prepare("DELETE FROM referral_handle_challenges WHERE expires_at < ?").run(Date.now());
    this.store.db.prepare("INSERT INTO referral_handle_challenges(nonce,wallet,handle,origin,message,expires_at) VALUES (?,?,?,?,?,?)")
      .run(nonce, wallet, alias, origin, message, expiresAt);
    return { nonce, message, expiresAt, handle: alias };
  }

  claimHandle(body: Record<string, unknown>, origin: string): ReferralHandleClaim {
    const wallet = address(body.wallet, "wallet");
    const alias = handle(body.handle);
    if (typeof body.nonce !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(body.nonce)) {
      throw new ReferralError(400, "invalid referral nonce");
    }
    const row = this.store.db.prepare("SELECT * FROM referral_handle_challenges WHERE nonce = ?")
      .get(body.nonce) as HandleChallengeRow | undefined;
    if (!row || row.wallet !== wallet || row.handle !== alias || row.origin !== origin || row.expires_at <= Date.now()) {
      throw new ReferralError(401, "handle challenge is missing, expired, or does not match");
    }
    if (!verifyWalletSignature(wallet, row.message, body.signature)) {
      throw new ReferralError(401, "wallet signature does not verify");
    }
    const deleted = this.store.db.prepare("DELETE FROM referral_handle_challenges WHERE nonce = ? AND expires_at > ?")
      .run(body.nonce, Date.now());
    if (deleted.changes !== 1) throw new ReferralError(401, "handle challenge has already been used");
    const existing = this.store.db.prepare("SELECT handle FROM referral_handles WHERE wallet = ?").get(wallet) as Pick<HandleRow, "handle"> | undefined;
    if (existing) {
      if (existing.handle !== alias) throw new ReferralError(409, "wallet already owns a different permanent handle");
      return { wallet, handle: alias, status: "already-owned", invitePath: `/?ref=${alias}` };
    }
    const result = this.store.db.prepare("INSERT OR IGNORE INTO referral_handles(handle,wallet,claimed_at) VALUES (?,?,?)")
      .run(alias, wallet, Date.now());
    if (result.changes !== 1) throw new ReferralError(409, "handle is already claimed");
    return { wallet, handle: alias, status: "claimed", invitePath: `/?ref=${alias}` };
  }

  createChallenge(walletInput: unknown, actionInput: unknown, referrerInput: unknown, origin: string): ReferralChallenge {
    const wallet = address(walletInput, "wallet");
    if (actionInput !== "register" && actionInput !== "dashboard") throw new ReferralError(400, "invalid referral action");
    const action = actionInput;
    const referrer = action === "register" ? address(referrerInput, "referrer") : null;
    if (action === "dashboard" && referrerInput != null) throw new ReferralError(400, "dashboard challenge does not accept a referrer");
    if (wallet === referrer) throw new ReferralError(400, "a wallet cannot refer itself");
    const nonce = randomBytes(24).toString("base64url");
    const expiresAt = Date.now() + CHALLENGE_TTL_MS;
    const message = [
      "PARABOLA referral pilot v1", `Origin: ${origin}`, `Program: ${this.programId.toBase58()}`,
      `Network: ${this.network}`, `Action: ${action}`, `Wallet: ${wallet}`,
      `Referrer: ${referrer ?? "none"}`, `Nonce: ${nonce}`, `Expires: ${expiresAt}`,
      "This signature does not move funds or authorize a wager.",
    ].join("\n");
    this.store.db.prepare("DELETE FROM referral_challenges WHERE expires_at < ?").run(Date.now());
    this.store.db.prepare("INSERT INTO referral_challenges(nonce,wallet,action,referrer,origin,message,expires_at) VALUES (?,?,?,?,?,?,?)")
      .run(nonce, wallet, action, referrer, origin, message, expiresAt);
    return { nonce, message, expiresAt };
  }

  private authenticate(body: Record<string, unknown>, action: ReferralAction, origin: string): { wallet: string; referrer: string | null } {
    const wallet = address(body.wallet, "wallet");
    const nonce = body.nonce;
    if (typeof nonce !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(nonce)) throw new ReferralError(400, "invalid referral nonce");
    const row = this.store.db.prepare("SELECT * FROM referral_challenges WHERE nonce = ?").get(nonce) as ChallengeRow | undefined;
    if (!row || row.wallet !== wallet || row.action !== action || row.origin !== origin || row.expires_at <= Date.now()) {
      throw new ReferralError(401, "referral challenge is missing, expired, or does not match");
    }
    if (action === "register" && body.referrer !== row.referrer) {
      throw new ReferralError(401, "referrer does not match the signed challenge");
    }
    if (!verifyWalletSignature(wallet, row.message, body.signature)) {
      throw new ReferralError(401, "wallet signature does not verify");
    }
    const deleted = this.store.db.prepare("DELETE FROM referral_challenges WHERE nonce = ? AND expires_at > ?").run(nonce, Date.now());
    if (deleted.changes !== 1) throw new ReferralError(401, "referral challenge has already been used");
    return { wallet, referrer: row.referrer };
  }

  async register(body: Record<string, unknown>, origin: string): Promise<ReferralRegistration> {
    const { wallet, referrer } = this.authenticate(body, "register", origin);
    if (!referrer) throw new ReferralError(400, "referrer is required");
    const existing = this.store.db.prepare("SELECT * FROM referral_bindings WHERE wallet = ?").get(wallet) as BindingRow | undefined;
    if (existing) {
      if (existing.referrer !== referrer) throw new ReferralError(409, "wallet is already bound to a different referrer");
      return this.registration(existing, "already-registered");
    }
    const slot = await this.connection.getSlot("confirmed");
    if (!Number.isSafeInteger(slot) || slot < 0) throw new Error("invalid confirmed slot");
    const registeredAt = Date.now();
    const result = this.store.db.prepare("INSERT OR IGNORE INTO referral_bindings(wallet,referrer,registered_at_slot,registered_at) VALUES (?,?,?,?)")
      .run(wallet, referrer, String(slot), registeredAt);
    const row = result.changes === 1
      ? { wallet, referrer, registered_at_slot: String(slot), registered_at: registeredAt }
      : this.store.db.prepare("SELECT * FROM referral_bindings WHERE wallet = ?").get(wallet) as unknown as BindingRow;
    if (row.referrer !== referrer) throw new ReferralError(409, "wallet is already bound to a different referrer");
    return this.registration(row, result.changes === 1 ? "registered" : "already-registered");
  }

  private registration(row: BindingRow, status: ReferralRegistration["status"]): ReferralRegistration {
    return {
      wallet: row.wallet, referrer: row.referrer,
      registeredAtSlot: row.registered_at_slot,
      eligibleAfterSlot: row.registered_at_slot,
      registeredAt: row.registered_at,
      status,
    };
  }

  dashboard(body: Record<string, unknown>, origin: string): ReferralDashboard {
    const { wallet } = this.authenticate(body, "dashboard", origin);
    const bindings = this.store.db.prepare("SELECT COUNT(*) AS count FROM referral_bindings WHERE referrer = ?")
      .get(wallet) as { count: number };
    const rows = this.store.db.prepare("SELECT wallet, stake_lamports FROM referral_bets WHERE referrer = ?")
      .all(wallet) as unknown as Array<{ wallet: string; stake_lamports: string }>;
    const binding = this.store.db.prepare("SELECT * FROM referral_bindings WHERE wallet = ?").get(wallet) as BindingRow | undefined;
    const alias = this.handleForWallet(wallet).handle;
    return {
      source: "confirmed-solana-transaction-proofs", network: this.network,
      programId: this.programId.toBase58(), wallet, handle: alias, referralCode: alias ?? wallet,
      invitePath: `/?ref=${alias ?? wallet}`, referredWallets: bindings.count,
      activeReferredWallets: new Set(rows.map((row) => row.wallet)).size,
      attributedBetCount: rows.length,
      attributedStakeLamports: rows.reduce((total, row) => total + BigInt(row.stake_lamports), 0n).toString(),
      proofCoverage: "submitted-transactions-only",
      rewards: { status: "not-enabled", claimableLamports: "0" },
      binding: binding ? { referrer: binding.referrer, registeredAtSlot: binding.registered_at_slot } : null,
    };
  }

  async recordBet(signatureInput: unknown): Promise<{ signature: string; verifiedInstructions: number; attributed: number; alreadyRecorded: number }> {
    if (typeof signatureInput !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signatureInput)) {
      throw new ReferralError(400, "invalid transaction signature");
    }
    const transaction = await this.connection.getParsedTransaction(signatureInput, {
      commitment: "confirmed", maxSupportedTransactionVersion: 0,
    });
    if (!transaction) throw new ReferralError(404, "confirmed transaction is not available from this RPC");
    if (transaction.transaction.signatures[0] !== signatureInput || transaction.meta?.err !== null) {
      throw new ReferralError(422, "transaction signature or execution did not verify");
    }
    const bets = verifiedPlaceBets(transaction, this.programId, this.vaultAddress);
    if (bets.length === 0) throw new ReferralError(422, "transaction contains no verified PARABOLA place_bet instruction");
    let attributed = 0;
    let alreadyRecorded = 0;
    for (const bet of bets) {
      const binding = this.store.db.prepare("SELECT * FROM referral_bindings WHERE wallet = ?").get(bet.wallet) as BindingRow | undefined;
      // The registration slot is a strict cutoff. Same-slot ordering cannot be
      // proven from these records, so only subsequent slots qualify.
      if (!binding || BigInt(transaction.slot) <= BigInt(binding.registered_at_slot)) continue;
      const result = this.store.db.prepare("INSERT OR IGNORE INTO referral_bets(signature,instruction_index,wallet,referrer,round_address,stake_lamports,slot) VALUES (?,?,?,?,?,?,?)")
        .run(signatureInput, bet.instructionIndex, bet.wallet, binding.referrer, bet.roundAddress, bet.stakeLamports, String(transaction.slot));
      if (result.changes === 1) attributed += 1;
      else alreadyRecorded += 1;
    }
    return { signature: signatureInput, verifiedInstructions: bets.length, attributed, alreadyRecorded };
  }
}
