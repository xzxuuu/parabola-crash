import { createCipheriv, createDecipheriv, randomBytes, createHash } from "node:crypto";
import { createReadStream, createWriteStream, lstatSync, mkdtempSync,
  openSync, closeSync, readSync, readFileSync, rmSync, statSync,
  writeFileSync, appendFileSync, linkSync, fsyncSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { backupV4SponsorJournal, type V4SponsorBackupResult }
  from "./referral-v4-sponsor-backup.ts";

/** Local encrypted snapshot format: 8-byte magic, 12-byte random GCM nonce,
 * ciphertext, 16-byte GCM tag. A 32-byte random key must be held separately. */
const MAGIC = Buffer.from("PBV4ENC1");
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + NONCE_BYTES;
function privateRegular(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) {
    throw new Error("V4 backup input requires an owner-only regular file");
  }
}
function privateDirectory(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) {
    throw new Error("V4 backup destination requires an owner-only directory");
  }
}
function keyBytes(path: string): Buffer {
  privateRegular(path);
  const bytes = readFileSync(path);
  if (bytes.length !== 32) throw new Error("V4 backup key must contain exactly 32 bytes");
  return bytes;
}
export function createV4SponsorBackupKey(path: string): void {
  const destination = resolve(path);
  privateDirectory(dirname(destination));
  writeFileSync(destination, randomBytes(32), { flag: "wx", mode: 0o600 });
}
async function fileSha256(path: string): Promise<string> {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest("hex");
}
export type V4EncryptedBackupResult = Readonly<V4SponsorBackupResult & {
  encryptedSha256: string; encryptedBytes: number;
}>;

export async function encryptV4SponsorJournalBackup(sourcePath: string,
  encryptedPath: string, keyPath: string): Promise<V4EncryptedBackupResult> {
  const destination = resolve(encryptedPath);
  privateDirectory(dirname(destination));
  const key = keyBytes(resolve(keyPath));
  const staging = mkdtempSync(join(dirname(destination), ".v4-encrypt-"));
  const plain = join(staging, "snapshot.sqlite");
  const encryptedStaged = join(staging, "archive.pbe");
  try {
    const summary = await backupV4SponsorJournal(sourcePath, plain);
    const nonce = randomBytes(NONCE_BYTES);
    const header = Buffer.concat([MAGIC, nonce]);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(header);
    const output = createWriteStream(encryptedStaged,
      { flags: "wx", mode: 0o600 });
    output.write(header);
    await pipeline(createReadStream(plain), cipher, output);
    appendFileSync(encryptedStaged, cipher.getAuthTag());
    privateRegular(encryptedStaged);
    const descriptor = openSync(encryptedStaged, "r");
    try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
    const encryptedSha256 = await fileSha256(encryptedStaged);
    const encryptedBytes = statSync(encryptedStaged).size;
    // Same-filesystem hard link publishes only a complete authenticated file
    // and refuses to replace an existing archive.
    linkSync(encryptedStaged, destination);
    const directory = openSync(dirname(destination), "r");
    try { fsyncSync(directory); } finally { closeSync(directory); }
    return Object.freeze({ ...summary, encryptedSha256, encryptedBytes });
  } finally {
    key.fill(0);
    rmSync(staging, { recursive: true, force: true });
  }
}

export async function restoreV4SponsorJournalBackup(encryptedPath: string,
  restoredPath: string, keyPath: string): Promise<V4SponsorBackupResult> {
  const encrypted = resolve(encryptedPath);
  const restored = resolve(restoredPath);
  privateRegular(encrypted);
  privateDirectory(dirname(restored));
  const key = keyBytes(resolve(keyPath));
  const staging = mkdtempSync(join(dirname(restored), ".v4-decrypt-"));
  const plain = join(staging, "decrypted.sqlite");
  try {
    const size = statSync(encrypted).size;
    if (!Number.isSafeInteger(size) || size <= HEADER_BYTES + TAG_BYTES) {
      throw new Error("V4 encrypted backup is truncated");
    }
    const fd = openSync(encrypted, "r");
    let header: Buffer; let tag: Buffer;
    try {
      header = Buffer.alloc(HEADER_BYTES);
      tag = Buffer.alloc(TAG_BYTES);
      if (readSync(fd, header, 0, HEADER_BYTES, 0) !== HEADER_BYTES ||
          readSync(fd, tag, 0, TAG_BYTES, size - TAG_BYTES) !== TAG_BYTES ||
          !header.subarray(0, MAGIC.length).equals(MAGIC)) {
        throw new Error("V4 encrypted backup header or tag is invalid");
      }
    } finally { closeSync(fd); }
    const decipher = createDecipheriv("aes-256-gcm", key,
      header.subarray(MAGIC.length));
    decipher.setAAD(header);
    decipher.setAuthTag(tag);
    await pipeline(createReadStream(encrypted,
      { start: HEADER_BYTES, end: size - TAG_BYTES - 1 }),
      decipher, createWriteStream(plain, { flags: "wx", mode: 0o600 }));
    // This makes a second, validated SQLite snapshot without overwriting an
    // existing restore target. Plaintext in staging is always removed.
    return await backupV4SponsorJournal(plain, restored);
  } finally {
    key.fill(0);
    rmSync(staging, { recursive: true, force: true });
  }
}
