import { createHash } from "node:crypto";
import {
  Connection, Keypair, PublicKey, Transaction, TransactionInstruction,
} from "@solana/web3.js";
import type { EngineStore } from "./store.ts";
import {
  decodePlayBet, decodeRound, decodeVault, MAX_BETS_PER_ROUND,
  PLAY_BET_ACCOUNT_BYTES, ROUND_ACCOUNT_BYTES,
} from "./solana.ts";

const RETENTION_SLOTS = 216_000n;
const VAULT_ACCOUNT_BYTES = 198;
const INSPECT_PER_PASS = 16;
const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function safeDiagnostic(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const endpoint = process.env.ENGINE_RPC_URL;
  return (endpoint ? message.replaceAll(endpoint, "[RPC endpoint]") : message)
    .replace(/https?:\/\/[^\s"']+/g, "[URL]");
}

function base58(bytes: Uint8Array): string {
  let value = BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
  let encoded = "";
  while (value > 0n) { encoded = BASE58[Number(value % 58n)] + encoded; value /= 58n; }
  let zeroes = 0;
  while (zeroes < bytes.length && bytes[zeroes] === 0) zeroes++;
  return "1".repeat(zeroes) + encoded;
}

function roundAddress(id: bigint, programId: PublicKey): [PublicKey, number] {
  const idBytes = Buffer.alloc(8);
  idBytes.writeBigUInt64LE(id);
  return PublicKey.findProgramAddressSync([Buffer.from("round"), idBytes], programId);
}

function playBetAddress(round: PublicKey, player: PublicKey, programId: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("play_bet"), round.toBuffer(), player.toBuffer()], programId,
  );
}

interface SweepRow {
  program_id: string;
  genesis_hash: string;
  sponsor: string;
  cursor_round: string;
  pending_signature: string | null;
  pending_bet: string | null;
  pending_round: string | null;
  pending_last_valid_block_height: number | null;
  pending_observed_slot: number | null;
  pending_rent_lamports: string | null;
}

export type PlayRentSweepResult =
  | { kind: "empty" | "scanned" | "pending" | "expired" | "failed" | "busy"; round?: string }
  | { kind: "submitted"; round: string; bet: string; signature: string }
  | { kind: "recovered"; round: string; bet: string; rentLamports: string };

/** One finalized round scan and at most one close transaction per pass.
 * The cursor wraps over all historical rounds; local engine round records are
 * not needed, so a restored engine DB can still discover open V2 PlayBets. */
export class PlayRentKeeper {
  private active: Promise<PlayRentSweepResult> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly config: {
    connection: Connection;
    store: EngineStore;
    programId: PublicKey;
    vaultAddress: PublicKey;
    genesisHash: string;
    sponsor: Keypair;
    assertLease: () => boolean;
    assertProgram: () => Promise<void>;
  };

  constructor(config: {
    connection: Connection;
    store: EngineStore;
    programId: PublicKey;
    vaultAddress: PublicKey;
    genesisHash: string;
    sponsor: Keypair;
    assertLease: () => boolean;
    assertProgram: () => Promise<void>;
  }) {
    this.config = config;
    const { programId, genesisHash, sponsor } = config;
    const db = config.store.db;
    db.exec(`CREATE TABLE IF NOT EXISTS play_rent_sweep (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      program_id TEXT NOT NULL,
      genesis_hash TEXT NOT NULL,
      sponsor TEXT NOT NULL,
      cursor_round TEXT NOT NULL,
      pending_signature TEXT,
      pending_bet TEXT,
      pending_round TEXT,
      pending_last_valid_block_height INTEGER,
      pending_observed_slot INTEGER,
      pending_rent_lamports TEXT
    )`);
    const existing = db.prepare("SELECT * FROM play_rent_sweep WHERE id = 1").get() as SweepRow | undefined;
    if (existing && (existing.program_id !== programId.toBase58() ||
        existing.genesis_hash !== genesisHash || existing.sponsor !== sponsor.publicKey.toBase58())) {
      throw new Error("PlayBet rent sweep database is bound to a different program, cluster, or sponsor");
    }
    if (!existing) db.prepare(`INSERT INTO play_rent_sweep
      (id, program_id, genesis_hash, sponsor, cursor_round)
      VALUES (1, ?, ?, ?, '-1')`).run(programId.toBase58(), genesisHash, sponsor.publicKey.toBase58());
  }

  start(intervalMs = 30_000): void {
    if (this.timer || !Number.isSafeInteger(intervalMs) || intervalMs < 5_000) {
      throw new Error("invalid PlayBet rent sweep interval");
    }
    const tick = () => void this.runOnce().then((result) => {
      if (result.kind === "submitted" || result.kind === "recovered") {
        process.stdout.write(JSON.stringify({ event: "play_rent_sweep", ...result }) + "\n");
      }
    }, (error) => {
      process.stderr.write(`PlayBet rent sweep paused: ${safeDiagnostic(error)}\n`);
    });
    this.timer = setInterval(tick, intervalMs);
    this.timer.unref();
    tick();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.active?.catch(() => {});
  }

  runOnce(): Promise<PlayRentSweepResult> {
    if (this.active) return Promise.resolve({ kind: "busy" });
    const active = this.sweep();
    this.active = active;
    void active.finally(() => { if (this.active === active) this.active = null; }).catch(() => {});
    return active;
  }

  private row(): SweepRow {
    const row = this.config.store.db.prepare("SELECT * FROM play_rent_sweep WHERE id = 1").get() as SweepRow | undefined;
    if (!row || row.program_id !== this.config.programId.toBase58() ||
        row.genesis_hash !== this.config.genesisHash ||
        row.sponsor !== this.config.sponsor.publicKey.toBase58()) {
      throw new Error("PlayBet rent sweep identity changed");
    }
    return row;
  }

  private setCursor(round: bigint): void {
    this.config.store.db.prepare("UPDATE play_rent_sweep SET cursor_round = ? WHERE id = 1")
      .run(round.toString());
  }

  private clearPending(): void {
    this.config.store.db.prepare(`UPDATE play_rent_sweep SET pending_signature = NULL,
      pending_bet = NULL, pending_round = NULL, pending_last_valid_block_height = NULL,
      pending_observed_slot = NULL, pending_rent_lamports = NULL WHERE id = 1`).run();
  }

  private async reconcilePending(row: SweepRow): Promise<PlayRentSweepResult> {
    const { connection, programId } = this.config;
    if (!row.pending_signature || !row.pending_bet || !row.pending_round ||
        row.pending_last_valid_block_height === null || row.pending_observed_slot === null ||
        !row.pending_rent_lamports) {
      throw new Error("incomplete pending PlayBet close journal");
    }
    const betAddress = new PublicKey(row.pending_bet);
    if (await connection.getGenesisHash() !== this.config.genesisHash) {
      throw new Error("PlayBet rent sweep RPC cluster changed during close reconciliation");
    }
    const result = await connection.getAccountInfoAndContext(betAddress, "finalized");
    if (!Number.isSafeInteger(result.context.slot) || result.context.slot < row.pending_observed_slot) {
      throw new Error("finalized PlayBet close read regressed behind the pre-send account snapshot");
    }
    if (!result.value) {
      await this.config.assertProgram();
      this.clearPending();
      this.setCursor(BigInt(row.pending_round) + 1n);
      return { kind: "recovered", round: row.pending_round, bet: row.pending_bet,
        rentLamports: row.pending_rent_lamports };
    }
    if (!result.value.owner.equals(programId) || result.value.data.length !== PLAY_BET_ACCOUNT_BYTES) {
      throw new Error("pending PlayBet account owner or size changed");
    }
    const bet = decodePlayBet(result.value.data);
    const [journalRound] = roundAddress(BigInt(row.pending_round), programId);
    const [canonical, bump] = playBetAddress(bet.round, bet.player, programId);
    if (!bet.round.equals(journalRound) || !canonical.equals(betAddress) || bet.bump !== bump ||
        !bet.rentPayer.equals(this.config.sponsor.publicKey) || !bet.settled) {
      throw new Error("pending PlayBet account no longer matches the journal");
    }
    const status = (await connection.getSignatureStatuses([row.pending_signature],
      { searchTransactionHistory: true })).value[0];
    if (status?.err && status.confirmationStatus === "finalized") {
      this.clearPending();
      return { kind: "failed", round: row.pending_round };
    }
    if (status?.confirmationStatus === "finalized" && result.context.slot < status.slot) {
      return { kind: "pending", round: row.pending_round };
    }
    if (status?.confirmationStatus === "finalized") {
      throw new Error("finalized close signature still has a live PlayBet account");
    }
    const height = await connection.getBlockHeight("finalized");
    if (!Number.isSafeInteger(height) || height < 0) throw new Error("invalid finalized block height");
    if (height > row.pending_last_valid_block_height) {
      this.clearPending();
      return { kind: "expired", round: row.pending_round };
    }
    return { kind: "pending", round: row.pending_round };
  }

  private async sweep(): Promise<PlayRentSweepResult> {
    const { connection, programId, vaultAddress, sponsor, assertLease, assertProgram, genesisHash } = this.config;
    if (!assertLease()) throw new Error("operator lease is not held for PlayBet rent sweep");
    const state = this.row();
    if (state.pending_signature) return this.reconcilePending(state);
    if (state.pending_bet || state.pending_round || state.pending_last_valid_block_height !== null ||
        state.pending_observed_slot !== null ||
        state.pending_rent_lamports) throw new Error("incomplete PlayBet close journal");

    const vaultInfo = await connection.getAccountInfoAndContext(vaultAddress, "finalized");
    if (!Number.isSafeInteger(vaultInfo.context.slot) || vaultInfo.context.slot < 0 ||
        !vaultInfo.value || !vaultInfo.value.owner.equals(programId) ||
        vaultInfo.value.data.length !== VAULT_ACCOUNT_BYTES ||
        !PublicKey.findProgramAddressSync([Buffer.from("vault")], programId)[0].equals(vaultAddress)) {
      throw new Error("PlayBet rent sweep vault account mismatch");
    }
    const vault = decodeVault(vaultInfo.value.data);
    const totalRounds = vault.nextRoundId;
    if (totalRounds === 0n) return { kind: "empty" };
    let cursor = BigInt(state.cursor_round);
    // A new keeper starts at the newest round, then wraps through history.
    if (cursor === -1n) cursor = totalRounds - 1n;
    if (cursor === totalRounds) cursor = 0n;
    if (cursor < 0n || cursor > totalRounds) throw new Error("PlayBet sweep cursor exceeds finalized vault round count");
    const [roundKey, roundBump] = roundAddress(cursor, programId);
    const roundInfo = await connection.getAccountInfoAndContext(roundKey, "finalized");
    if (!Number.isSafeInteger(roundInfo.context.slot) || roundInfo.context.slot < 0 ||
        !roundInfo.value || !roundInfo.value.owner.equals(programId) ||
        roundInfo.value.data.length !== ROUND_ACCOUNT_BYTES) {
      throw new Error(`PlayBet rent sweep round ${cursor} account mismatch`);
    }
    const round = decodeRound(roundInfo.value.data);
    if (!round.vault.equals(vaultAddress) || round.id !== cursor || round.bump !== roundBump) {
      throw new Error(`PlayBet rent sweep round ${cursor} identity mismatch`);
    }
    if (round.state === 0) {
      this.setCursor(cursor + 1n);
      return { kind: "scanned", round: cursor.toString() };
    }
    // Base58 "2" is the one-byte true flag. The round and rent-payer filters
    // bound this query to the on-chain admission cap of 4096 accounts.
    const response = await connection.getProgramAccounts(programId, {
      commitment: "finalized", dataSlice: { offset: 0, length: 0 },
      filters: [
        { dataSize: PLAY_BET_ACCOUNT_BYTES },
        { memcmp: { offset: 8, bytes: roundKey.toBase58() } },
        { memcmp: { offset: 104, bytes: sponsor.publicKey.toBase58() } },
        { memcmp: { offset: 184, bytes: "2" } },
      ],
    });
    if (!Array.isArray(response)) throw new Error("PlayBet scan returned an unexpected RPC shape");
    const candidates = response;
    if (candidates.length > MAX_BETS_PER_ROUND) throw new Error("PlayBet scan exceeds admission cap");
    const seen = new Set<string>();
    for (const candidate of candidates) {
      const address = candidate.pubkey.toBase58();
      if (seen.has(address) || !candidate.account.owner.equals(programId) ||
          !Number.isSafeInteger(candidate.account.lamports) || candidate.account.lamports <= 0) {
        throw new Error("invalid PlayBet scan candidate");
      }
      seen.add(address);
    }
    const selected = candidates.sort((a, b) => a.pubkey.toBase58().localeCompare(b.pubkey.toBase58()))
      .slice(0, INSPECT_PER_PASS);
    if (selected.length === 0) {
      this.setCursor(cursor + 1n);
      return { kind: "scanned", round: cursor.toString() };
    }
    const accounts = await connection.getMultipleAccountsInfoAndContext(
      selected.map((item) => item.pubkey),
      { commitment: "finalized", minContextSlot: Math.max(vaultInfo.context.slot, roundInfo.context.slot) },
    );
    if (accounts.value.length !== selected.length || !Number.isSafeInteger(accounts.context.slot) ||
        accounts.context.slot < Math.max(vaultInfo.context.slot, roundInfo.context.slot)) {
      throw new Error("invalid PlayBet account batch response");
    }
    let close: { address: PublicKey; rentLamports: number } | null = null;
    for (let index = 0; index < selected.length; index++) {
      const info = accounts.value[index];
      if (!info) continue; // A separate permissionless closer may have won the race.
      if (!info.owner.equals(programId) || info.data.length !== PLAY_BET_ACCOUNT_BYTES ||
          !Number.isSafeInteger(info.lamports) ||
          info.lamports !== selected[index].account.lamports) {
        throw new Error("PlayBet account changed during rent scan");
      }
      const bet = decodePlayBet(info.data);
      const [canonical, bump] = playBetAddress(roundKey, bet.player, programId);
      if (!bet.round.equals(roundKey) || !bet.rentPayer.equals(sponsor.publicKey) ||
          !bet.settled || bet.bump !== bump || !canonical.equals(selected[index].pubkey)) {
        throw new Error("PlayBet scan candidate failed canonical account checks");
      }
      if (!close && BigInt(accounts.context.slot) >= bet.settledSlot + RETENTION_SLOTS) {
        close = { address: selected[index].pubkey, rentLamports: info.lamports };
      }
    }
    if (!close) {
      this.setCursor(cursor + 1n);
      return { kind: "scanned", round: cursor.toString() };
    }
    if (!assertLease()) throw new Error("operator lease was lost before PlayBet close");
    if (await connection.getGenesisHash() !== genesisHash) throw new Error("PlayBet rent sweep RPC cluster changed");
    await assertProgram();
    const blockhash = await connection.getLatestBlockhash("finalized");
    if (!Number.isSafeInteger(blockhash.lastValidBlockHeight) || blockhash.lastValidBlockHeight < 0) {
      throw new Error("invalid PlayBet close blockhash expiry");
    }
    const ix = new TransactionInstruction({
      programId,
      keys: [
        { pubkey: close.address, isWritable: true, isSigner: false },
        { pubkey: sponsor.publicKey, isWritable: true, isSigner: false },
      ],
      data: createHash("sha256").update("global:close_play_bet").digest().subarray(0, 8),
    });
    const tx = new Transaction({ feePayer: sponsor.publicKey, recentBlockhash: blockhash.blockhash }).add(ix);
    tx.sign(sponsor);
    const feeQuote = await connection.getFeeForMessage(tx.compileMessage(), "finalized");
    const fee = feeQuote.value;
    if (!Number.isSafeInteger(fee) || fee === null || fee < 0 || close.rentLamports <= fee) {
      throw new Error("PlayBet rent close has no verified positive rent return");
    }
    const balance = await connection.getBalance(sponsor.publicKey, "finalized");
    if (!Number.isSafeInteger(balance) || balance < fee + 1_000_000) {
      throw new Error("PlayBet rent sponsor lacks a one-millisol fee reserve");
    }
    if (!assertLease()) throw new Error("operator lease was lost before PlayBet close send");
    const signature = base58(tx.signature!);
    this.config.store.db.prepare(`UPDATE play_rent_sweep SET pending_signature = ?, pending_bet = ?,
      pending_round = ?, pending_last_valid_block_height = ?, pending_observed_slot = ?,
      pending_rent_lamports = ? WHERE id = 1`)
      .run(signature, close.address.toBase58(), cursor.toString(), blockhash.lastValidBlockHeight,
        accounts.context.slot,
        close.rentLamports.toString());
    try {
      const returned = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 0 });
      if (returned !== signature) throw new Error("RPC returned a different PlayBet close signature");
    } catch {
      // The signed transaction may have reached the network. Keep its journal
      // until finalized account absence or finalized blockhash expiry proves it safe to retry.
      throw new Error("PlayBet close send is ambiguous; journal retained");
    }
    return { kind: "submitted", round: cursor.toString(), bet: close.address.toBase58(), signature };
  }
}
