import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type RoundPhase = "prepared" | "betting" | "live" | "settling" | "revealed" | "refunded";

export interface RoundRecord {
  id: string;
  phase: RoundPhase;
  chainId: number;
  chainIndex: number;
  chainAnchor: string;
  commitment: string;
  roundAddress: string | null;
  startSlot: string | null;
  endSlot: string | null;
  entropySlotHash: string | null;
  openSignature: string | null;
  entropySignature: string | null;
  revealSignature: string | null;
  seedHex: string | null;
  crashMultiplierBps: number | null;
  createdAt: number;
  revealedAt: number | null;
  settlementComplete: boolean;
}

interface ChainRow {
  id: number;
  anchor: string;
  length: number;
  next_index: number;
}

interface RoundRow {
  id: string;
  phase: RoundPhase;
  chain_id: number;
  chain_index: number;
  chain_anchor: string;
  commitment: string;
  round_address: string | null;
  start_slot: string | null;
  end_slot: string | null;
  entropy_slot_hash: string | null;
  open_signature: string | null;
  entropy_signature: string | null;
  reveal_signature: string | null;
  seed_hex: string | null;
  crash_bps: number | null;
  created_at: number;
  opened_at: number | null;
  revealed_at: number | null;
  settlement_complete: number;
}

const SHA256_BYTES = 32;

export function sha256(value: Uint8Array): Buffer {
  return createHash("sha256").update(value).digest();
}

export function parseEncryptionKey(hex: string | undefined): Buffer {
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error("ENGINE_SEED_KEY_HEX must contain exactly 32 random bytes in hex");
  }
  return Buffer.from(hex, "hex");
}

function encryptSeed(seed: Buffer, key: Buffer, chainId: number, index: number) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(`crash-seed-chain-v1:${chainId}:${index}`));
  const ciphertext = Buffer.concat([cipher.update(seed), cipher.final()]);
  return { nonce, ciphertext, tag: cipher.getAuthTag() };
}

function decryptSeed(row: { nonce: Uint8Array; ciphertext: Uint8Array; tag: Uint8Array }, key: Buffer, chainId: number, index: number) {
  const decipher = createDecipheriv("aes-256-gcm", key, row.nonce);
  decipher.setAAD(Buffer.from(`crash-seed-chain-v1:${chainId}:${index}`));
  decipher.setAuthTag(row.tag);
  const seed = Buffer.concat([decipher.update(row.ciphertext), decipher.final()]);
  if (seed.length !== SHA256_BYTES) throw new Error("decrypted seed has invalid length");
  return seed;
}

function mapRound(row: RoundRow): RoundRecord {
  return {
    id: row.id,
    phase: row.phase,
    chainId: row.chain_id,
    chainIndex: row.chain_index,
    chainAnchor: row.chain_anchor,
    commitment: row.commitment,
    roundAddress: row.round_address,
    startSlot: row.start_slot,
    endSlot: row.end_slot,
    entropySlotHash: row.entropy_slot_hash,
    openSignature: row.open_signature,
    entropySignature: row.entropy_signature,
    revealSignature: row.reveal_signature,
    seedHex: row.seed_hex,
    crashMultiplierBps: row.crash_bps,
    createdAt: row.created_at,
    revealedAt: row.revealed_at,
    settlementComplete: row.settlement_complete === 1,
  };
}

export class EngineStore {
  readonly db: DatabaseSync;
  private readonly key: Buffer;

  constructor(path: string, key: Buffer) {
    if (key.length !== SHA256_BYTES) throw new Error("invalid encryption key length");
    this.key = Buffer.from(key);
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      if (existsSync(path) && (statSync(path).mode & 0o077) !== 0) {
        throw new Error(`database permissions are too broad: ${path}; set mode 0600`);
      }
    }
    this.db = new DatabaseSync(path, { timeout: 5000 });
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS chains (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        anchor TEXT NOT NULL UNIQUE,
        length INTEGER NOT NULL CHECK(length > 0),
        next_index INTEGER NOT NULL DEFAULT 0 CHECK(next_index >= 0),
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS seeds (
        chain_id INTEGER NOT NULL REFERENCES chains(id),
        idx INTEGER NOT NULL,
        nonce BLOB NOT NULL,
        ciphertext BLOB NOT NULL,
        tag BLOB NOT NULL,
        PRIMARY KEY(chain_id, idx)
      );
      CREATE TABLE IF NOT EXISTS rounds (
        id TEXT PRIMARY KEY,
        phase TEXT NOT NULL,
        chain_id INTEGER NOT NULL REFERENCES chains(id),
        chain_index INTEGER NOT NULL,
        chain_anchor TEXT NOT NULL,
        commitment TEXT NOT NULL,
        round_address TEXT,
        start_slot TEXT,
        end_slot TEXT,
        entropy_slot_hash TEXT,
        open_signature TEXT,
        entropy_signature TEXT,
        reveal_signature TEXT,
        seed_hex TEXT,
        crash_bps INTEGER,
        created_at INTEGER NOT NULL,
        opened_at INTEGER,
        revealed_at INTEGER,
        settlement_complete INTEGER NOT NULL DEFAULT 0,
        UNIQUE(chain_id, chain_index)
      );
      CREATE INDEX IF NOT EXISTS rounds_created_at ON rounds(created_at DESC);
      CREATE TABLE IF NOT EXISTS leases (
        name TEXT PRIMARY KEY,
        holder TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);
    const columns = this.db.prepare("PRAGMA table_info(rounds)").all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "settlement_complete")) {
      this.db.exec("ALTER TABLE rounds ADD COLUMN settlement_complete INTEGER NOT NULL DEFAULT 0");
    }
    if (!columns.some((column) => column.name === "opened_at")) {
      this.db.exec("ALTER TABLE rounds ADD COLUMN opened_at INTEGER");
    }
    // Historical rows predate the explicit open time. A closed round is
    // conservatively counted through its reveal time for the first 24 hours
    // after migration; an active opened round counts from this startup.
    this.db.prepare(`UPDATE rounds SET opened_at = CASE
      WHEN phase IN ('revealed','refunded') THEN COALESCE(revealed_at, created_at)
      ELSE ? END WHERE round_address IS NOT NULL AND opened_at IS NULL`).run(Date.now());
  }

  close() {
    try { this.db.close(); }
    finally { this.key.fill(0); }
  }

  acquireLease(name: string, holder: string, ttlMs: number, now = Date.now()) {
    if (!name || !holder || !Number.isSafeInteger(ttlMs) || ttlMs < 1000) throw new Error("invalid lease parameters");
    this.transaction(() => {
      const existing = this.db.prepare("SELECT holder, expires_at FROM leases WHERE name = ?").get(name) as { holder: string; expires_at: number } | undefined;
      if (existing && existing.holder !== holder && existing.expires_at > now) {
        throw new Error(`another engine process holds the ${name} lease`);
      }
      this.db.prepare("INSERT INTO leases(name,holder,expires_at) VALUES (?,?,?) ON CONFLICT(name) DO UPDATE SET holder=excluded.holder, expires_at=excluded.expires_at")
        .run(name, holder, now + ttlMs);
    });
  }

  renewLease(name: string, holder: string, ttlMs: number, now = Date.now()): boolean {
    const result = this.db.prepare("UPDATE leases SET expires_at = ? WHERE name = ? AND holder = ? AND expires_at > ?")
      .run(now + ttlMs, name, holder, now);
    return result.changes === 1;
  }

  ownsLease(name: string, holder: string, now = Date.now()): boolean {
    const row = this.db.prepare("SELECT 1 FROM leases WHERE name = ? AND holder = ? AND expires_at > ?")
      .get(name, holder, now);
    return Boolean(row);
  }

  releaseLease(name: string, holder: string) {
    this.db.prepare("DELETE FROM leases WHERE name = ? AND holder = ?").run(name, holder);
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Provision once, before vault initialization. Anchor is the first on-chain next_seed_commitment. */
  provisionChain(length: number, rotation = false): { anchor: string; length: number; chainId: number } {
    if (!Number.isSafeInteger(length) || length < 2 || length > 1_000_000) {
      throw new Error("seed chain length must be between 2 and 1,000,000");
    }
    return this.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM chains LIMIT 1").get() && !rotation) {
        throw new Error("seed chain already provisioned; explicit rotation is required");
      }
      if (this.getActiveRound()) {
        throw new Error("cannot provision a new seed chain while a round is active");
      }
      const tail = randomBytes(SHA256_BYTES);
      const result = this.db.prepare("INSERT INTO chains(anchor, length, next_index, created_at) VALUES ('pending', ?, 0, ?)").run(length, Date.now());
      const chainId = Number(result.lastInsertRowid);
      const insert = this.db.prepare("INSERT INTO seeds(chain_id, idx, nonce, ciphertext, tag) VALUES (?, ?, ?, ?, ?)");
      let current: Buffer = tail;
      for (let index = length - 1; index >= 0; index--) {
        const next = sha256(current);
        const encrypted = encryptSeed(current, this.key, chainId, index);
        insert.run(chainId, index, encrypted.nonce, encrypted.ciphertext, encrypted.tag);
        current.fill(0);
        current = next;
      }
      const anchor = current.toString("hex");
      current.fill(0);
      this.db.prepare("UPDATE chains SET anchor = ? WHERE id = ?").run(anchor, chainId);
      return { anchor, length, chainId };
    });
  }

  getChain(): { anchor: string; length: number; nextIndex: number; chainId: number } | null {
    const row = this.db.prepare("SELECT * FROM chains ORDER BY id DESC LIMIT 1").get() as ChainRow | undefined;
    return row ? { anchor: row.anchor, length: row.length, nextIndex: row.next_index, chainId: row.id } : null;
  }

  getFirstChain(): { anchor: string; length: number; nextIndex: number; chainId: number } | null {
    const row = this.db.prepare("SELECT * FROM chains ORDER BY id ASC LIMIT 1").get() as ChainRow | undefined;
    return row ? { anchor: row.anchor, length: row.length, nextIndex: row.next_index, chainId: row.id } : null;
  }

  /** Fail startup before a live round can time out because its seed is unreadable. */
  assertRequiredSeedAvailable() {
    const active = this.getActiveRound();
    if (active) {
      const seed = this.getSecretSeed(active.id);
      seed.fill(0);
      return;
    }
    const chain = this.getChain();
    if (!chain || chain.nextIndex >= chain.length) return;
    let expectedCommitment = chain.anchor;
    if (chain.nextIndex > 0) {
      const previous = this.db.prepare("SELECT phase, seed_hex FROM rounds WHERE chain_id = ? AND chain_index = ?")
        .get(chain.chainId, chain.nextIndex - 1) as { phase: RoundPhase; seed_hex: string | null } | undefined;
      if (!previous) throw new Error("previous seed-chain round is missing");
      // A cancelled round must be refunded and followed by an admin rotation;
      // it has no revealed seed to link against.
      if (previous.phase === "refunded") return;
      if (previous.phase !== "revealed" || !previous.seed_hex) throw new Error("previous seed-chain round is not revealed");
      expectedCommitment = previous.seed_hex;
    }
    const seed = this.readSeed(chain.chainId, chain.nextIndex);
    try {
      if (sha256(seed).toString("hex") !== expectedCommitment) {
        throw new Error("next encrypted seed fails chain linkage verification");
      }
    } finally {
      seed.fill(0);
    }
  }

  getActiveRound(): RoundRecord | null {
    const row = this.db.prepare("SELECT * FROM rounds WHERE phase NOT IN ('revealed','refunded') ORDER BY created_at DESC LIMIT 1").get() as RoundRow | undefined;
    return row ? mapRound(row) : null;
  }

  getRound(id: string): RoundRecord | null {
    const row = this.db.prepare("SELECT * FROM rounds WHERE id = ?").get(id) as RoundRow | undefined;
    return row ? mapRound(row) : null;
  }

  listRounds(limit = 20): RoundRecord[] {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    return (this.db.prepare("SELECT * FROM rounds ORDER BY created_at DESC LIMIT ?").all(safeLimit) as unknown as RoundRow[]).map(mapRound);
  }

  /** Counts confirmed Round accounts, including those recovered after a restart. */
  countOpenedRoundsSince(sinceMs: number): number {
    if (!Number.isSafeInteger(sinceMs) || sinceMs < 0) throw new Error("invalid round budget window");
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM rounds WHERE round_address IS NOT NULL AND opened_at >= ?")
      .get(sinceMs) as { count: number };
    return row.count;
  }

  getSettlementCandidate(): RoundRecord | null {
    const row = this.db.prepare("SELECT * FROM rounds WHERE phase IN ('revealed','refunded') AND settlement_complete = 0 ORDER BY created_at ASC, id ASC LIMIT 1")
      .get() as RoundRow | undefined;
    return row ? mapRound(row) : null;
  }

  markSettlementComplete(id: string) {
    const result = this.db.prepare("UPDATE rounds SET settlement_complete = 1 WHERE id = ? AND phase IN ('revealed','refunded')")
      .run(id);
    if (result.changes !== 1) throw new Error("cannot mark settlement complete before round closes");
  }

  reserveRound(id: string, expectedCommitment: string): RoundRecord {
    if (!/^(0|[1-9][0-9]*)$/.test(id) || !/^[0-9a-f]{64}$/.test(expectedCommitment)) {
      throw new Error("invalid round id or commitment");
    }
    return this.transaction(() => {
      const active = this.getActiveRound();
      if (active) {
        if (active.id !== id || active.commitment !== expectedCommitment) throw new Error("active round conflicts with on-chain vault state");
        return active;
      }
      if (this.getRound(id)) throw new Error("round id has already been used");
      const chain = this.getChain();
      if (!chain) throw new Error("seed chain is not provisioned");
      if (chain.nextIndex >= chain.length) throw new Error("seed chain exhausted; governance rotation required");
      const seed = this.readSeed(chain.chainId, chain.nextIndex);
      const commitment = sha256(seed).toString("hex");
      seed.fill(0);
      if (commitment !== expectedCommitment) throw new Error("next encrypted seed does not match on-chain vault commitment");
      if (chain.nextIndex > 0) {
        const previous = this.db.prepare("SELECT seed_hex FROM rounds WHERE chain_id = ? AND chain_index = ?").get(chain.chainId, chain.nextIndex - 1) as { seed_hex: string | null } | undefined;
        if (!previous?.seed_hex || previous.seed_hex !== commitment) {
          throw new Error("previous round is not revealed or seed chain linkage is broken");
        }
      }
      const createdAt = Date.now();
      this.db.prepare("INSERT INTO rounds(id,phase,chain_id,chain_index,chain_anchor,commitment,created_at) VALUES (?, 'prepared', ?, ?, ?, ?, ?)")
        .run(id, chain.chainId, chain.nextIndex, chain.anchor, commitment, createdAt);
      this.db.prepare("UPDATE chains SET next_index = next_index + 1 WHERE id = ?").run(chain.chainId);
      return this.getRound(id)!;
    });
  }

  private readSeed(chainId: number, index: number): Buffer {
    const row = this.db.prepare("SELECT nonce, ciphertext, tag FROM seeds WHERE chain_id = ? AND idx = ?").get(chainId, index) as { nonce: Uint8Array; ciphertext: Uint8Array; tag: Uint8Array } | undefined;
    if (!row) throw new Error("encrypted seed is missing");
    return decryptSeed(row, this.key, chainId, index);
  }

  getSecretSeed(roundId: string): Buffer {
    const round = this.getRound(roundId);
    if (!round) throw new Error("round not found");
    const seed = this.readSeed(round.chainId, round.chainIndex);
    if (sha256(seed).toString("hex") !== round.commitment) {
      seed.fill(0);
      throw new Error("stored seed fails round commitment verification");
    }
    return seed;
  }

  recordOpen(id: string, startSlot: string, endSlot: string, roundAddress: string, signature: string | null) {
    this.updatePhase(id, "prepared", "betting", "start_slot = ?, end_slot = ?, round_address = ?, open_signature = ?, opened_at = ?", [startSlot, endSlot, roundAddress, signature, Date.now()]);
  }

  recordLive(id: string) {
    this.updatePhase(id, "betting", "live", "phase = 'live'", []);
  }

  recordEntropy(id: string, entropySlotHash: string, signature: string | null) {
    if (!/^[0-9a-f]{64}$/.test(entropySlotHash)) throw new Error("invalid entropy hash");
    const result = this.db.prepare("UPDATE rounds SET entropy_slot_hash = ?, entropy_signature = ? WHERE id = ? AND phase IN ('betting','live','settling') AND (entropy_slot_hash IS NULL OR entropy_slot_hash = ?)")
      .run(entropySlotHash, signature, id, entropySlotHash);
    if (result.changes !== 1) throw new Error("cannot record entropy for this round");
  }

  recordSettling(id: string) {
    const current = this.getRound(id);
    if (current?.phase === "settling") return;
    this.updatePhase(id, "live", "settling", "phase = 'settling'", []);
  }

  recordReveal(id: string, seedHex: string, crashBps: number, signature: string | null) {
    if (!/^[0-9a-f]{64}$/.test(seedHex) || !Number.isSafeInteger(crashBps)) throw new Error("invalid reveal");
    const current = this.getRound(id);
    if (!current || sha256(Buffer.from(seedHex, "hex")).toString("hex") !== current.commitment) {
      throw new Error("revealed seed does not match committed round");
    }
    this.updatePhase(id, "settling", "revealed", "seed_hex = ?, crash_bps = ?, reveal_signature = ?, revealed_at = ?", [seedHex, crashBps, signature, Date.now()]);
  }

  recordRefund(id: string, signature: string | null) {
    const current = this.getRound(id);
    if (!current || current.phase === "revealed") throw new Error("cannot refund a revealed round");
    this.db.prepare("UPDATE rounds SET phase = 'refunded', reveal_signature = ?, revealed_at = ? WHERE id = ?")
      .run(signature, Date.now(), id);
  }

  private updatePhase(id: string, from: RoundPhase, to: RoundPhase, assignments: string, values: Array<string | number | null>) {
    const result = this.db.prepare(`UPDATE rounds SET phase = ?, ${assignments} WHERE id = ? AND phase = ?`).run(to, ...values, id, from);
    if (result.changes !== 1) throw new Error(`invalid phase transition ${from} -> ${to} for round ${id}`);
  }
}
