import { createCipheriv, createDecipheriv, createHash, randomBytes }
  from "node:crypto";
import { appendFileSync, closeSync, createReadStream, createWriteStream,
  fsyncSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync,
  rmSync, statSync, writeFileSync, linkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { backupV4AwardJournal, restoreAuthenticatedV4AwardJournalImage,
  type V4AwardBackupResult }
  from "./referral-v4-award-backup.ts";

const MAGIC = Buffer.from("PAV4ENC1");
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + NONCE_BYTES;
function privateDirectory(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      (stat.mode & 0o077) !== 0) {
    throw new Error("V4 award backup directory must be owner-only");
  }
}
function privateRegular(path: string): void {
  const stat = lstatSync(path);
  privateDirectory(dirname(path));
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
      (stat.mode & 0o077) !== 0) {
    throw new Error("V4 award backup input must be an owner-only regular file");
  }
}
function keyBytes(path: string): Buffer {
  privateRegular(path);
  const bytes = readFileSync(path);
  if (bytes.length !== 32) {
    throw new Error("V4 award backup key must contain exactly 32 bytes");
  }
  return bytes;
}
export function createV4AwardBackupKey(path: string): void {
  const destination = resolve(path);
  privateDirectory(dirname(destination));
  writeFileSync(destination, randomBytes(32), { flag: "wx", mode: 0o600 });
  const fd = openSync(destination, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
  const directory = openSync(dirname(destination), "r");
  try { fsyncSync(directory); } finally { closeSync(directory); }
}
async function fileSha256(path: string): Promise<string> {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest("hex");
}
export type V4EncryptedAwardBackupResult = Readonly<V4AwardBackupResult & {
  encryptedSha256: string; encryptedBytes: number;
}>;

/** Award archives use a distinct format and key from the sponsor journal. */
export async function encryptV4AwardJournalBackup(sourcePath: string,
  encryptedPath: string, keyPath: string): Promise<V4EncryptedAwardBackupResult> {
  const destination = resolve(encryptedPath);
  privateDirectory(dirname(destination));
  const key = keyBytes(resolve(keyPath));
  const staging = mkdtempSync(join(dirname(destination), ".v4-award-encrypt-"));
  const plain = join(staging, "snapshot.sqlite");
  const encrypted = join(staging, "archive.pbe");
  try {
    const summary = await backupV4AwardJournal(sourcePath, plain);
    const nonce = randomBytes(NONCE_BYTES);
    const header = Buffer.concat([MAGIC, nonce]);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(header);
    const output = createWriteStream(encrypted,
      { flags: "wx", mode: 0o600 });
    output.write(header);
    await pipeline(createReadStream(plain), cipher, output);
    appendFileSync(encrypted, cipher.getAuthTag());
    privateRegular(encrypted);
    const fd = openSync(encrypted, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
    const encryptedSha256 = await fileSha256(encrypted);
    const encryptedBytes = statSync(encrypted).size;
    linkSync(encrypted, destination);
    const directory = openSync(dirname(destination), "r");
    try { fsyncSync(directory); } finally { closeSync(directory); }
    return Object.freeze({ ...summary, encryptedSha256, encryptedBytes });
  } finally {
    key.fill(0);
    rmSync(staging, { recursive: true, force: true });
  }
}

export async function restoreV4AwardJournalBackup(encryptedPath: string,
  restoredPath: string, keyPath: string): Promise<V4AwardBackupResult> {
  const encrypted = resolve(encryptedPath);
  const restored = resolve(restoredPath);
  privateRegular(encrypted);
  privateDirectory(dirname(restored));
  const key = keyBytes(resolve(keyPath));
  const staging = mkdtempSync(join(dirname(restored), ".v4-award-decrypt-"));
  const plain = join(staging, "decrypted.sqlite");
  try {
    const size = statSync(encrypted).size;
    if (!Number.isSafeInteger(size) || size <= HEADER_BYTES + TAG_BYTES) {
      throw new Error("V4 award encrypted backup is truncated");
    }
    const fd = openSync(encrypted, "r");
    let header: Buffer; let tag: Buffer;
    try {
      header = Buffer.alloc(HEADER_BYTES);
      tag = Buffer.alloc(TAG_BYTES);
      if (readSync(fd, header, 0, HEADER_BYTES, 0) !== HEADER_BYTES ||
          readSync(fd, tag, 0, TAG_BYTES, size - TAG_BYTES) !== TAG_BYTES ||
          !header.subarray(0, MAGIC.length).equals(MAGIC)) {
        throw new Error("V4 award encrypted backup header or tag differs");
      }
    } finally { closeSync(fd); }
    const decipher = createDecipheriv("aes-256-gcm", key,
      header.subarray(MAGIC.length));
    decipher.setAAD(header);
    decipher.setAuthTag(tag);
    await pipeline(createReadStream(encrypted,
      { start: HEADER_BYTES, end: size - TAG_BYTES - 1 }),
      decipher, createWriteStream(plain, { flags: "wx", mode: 0o600 }));
    return await restoreAuthenticatedV4AwardJournalImage(plain, restored);
  } finally {
    key.fill(0);
    rmSync(staging, { recursive: true, force: true });
  }
}
