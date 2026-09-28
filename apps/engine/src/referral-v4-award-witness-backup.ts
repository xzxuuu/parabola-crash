/** An independently stored encrypted copy of the latest award signature
 * witness. It is never installed into a live journal by this module. */
import { createCipheriv, createDecipheriv, createHash, randomBytes }
  from "node:crypto";
import { closeSync, fsyncSync, linkSync, lstatSync, openSync,
  readFileSync, realpathSync, rmSync, writeSync }
  from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { v4AwardWitnessPath } from "./referral-v4-award-witness.ts";

const MAGIC = Buffer.from("PAV4WIT1");
const MAX_PLAIN = 16 * 1024;
const HEADER = MAGIC.length + 12;
const TAG = 16;
const SHA = /^[0-9a-f]{64}$/;
function privateDirectory(path: string): void {
  const item = lstatSync(path);
  if (!item.isDirectory() || item.isSymbolicLink() ||
      (item.mode & 0o077) !== 0) {
    throw new Error("V4 award witness archive directory must be owner-only");
  }
}
function privateFile(path: string): void {
  privateDirectory(dirname(path));
  const item = lstatSync(path);
  if (!item.isFile() || item.isSymbolicLink() || item.nlink !== 1 ||
      (item.mode & 0o077) !== 0 ||
      realpathSync(path) !== join(realpathSync(dirname(path)), basename(path))) {
    throw new Error("V4 award witness archive input must be owner-only");
  }
}
function key(path: string): Buffer {
  privateFile(path);
  const bytes = readFileSync(path);
  if (bytes.length !== 32) throw new Error("V4 award witness key is invalid");
  return bytes;
}
function durablePublish(path: string, bytes: Buffer): void {
  const parent = dirname(path);
  privateDirectory(parent);
  const staging = join(parent, `.v4-award-witness-${randomBytes(8)
    .toString("hex")}.tmp`);
  try {
    const fd = openSync(staging, "wx", 0o600);
    try {
      if (writeSync(fd, bytes) !== bytes.length) {
        throw new Error("V4 award witness archive write was incomplete");
      }
      fsyncSync(fd);
    } finally { closeSync(fd); }
    linkSync(staging, path);
    const directory = openSync(parent, "r");
    try { fsyncSync(directory); } finally { closeSync(directory); }
  } finally { rmSync(staging, { force: true }); }
}
const sha = (bytes: Uint8Array) => createHash("sha256")
  .update(bytes).digest("hex");

export function encryptV4AwardWitnessCheckpoint(journalPath: string,
  encryptedPath: string, keyPath: string): Readonly<{
    plaintextSha256: string; encryptedSha256: string; bytes: number;
  }> {
  const witnessPath = resolve(v4AwardWitnessPath(journalPath));
  privateFile(witnessPath);
  const plain = readFileSync(witnessPath);
  if (plain.length === 0 || plain.length > MAX_PLAIN) {
    throw new Error("V4 award witness size is invalid");
  }
  const secret = key(resolve(keyPath));
  try {
    const nonce = randomBytes(12);
    const header = Buffer.concat([MAGIC, nonce]);
    const cipher = createCipheriv("aes-256-gcm", secret, nonce);
    cipher.setAAD(header);
    const encrypted = Buffer.concat([header, cipher.update(plain),
      cipher.final(), cipher.getAuthTag()]);
    durablePublish(resolve(encryptedPath), encrypted);
    return Object.freeze({ plaintextSha256: sha(plain),
      encryptedSha256: sha(encrypted), bytes: encrypted.length });
  } finally { secret.fill(0); }
}

export function restoreV4AwardWitnessCheckpoint(encryptedPath: string,
  witnessPath: string, keyPath: string,
  expectedSha256?: string): string {
  const source = resolve(encryptedPath);
  privateFile(source);
  const encrypted = readFileSync(source);
  if (encrypted.length <= HEADER + TAG ||
      encrypted.length > HEADER + MAX_PLAIN + TAG ||
      !encrypted.subarray(0, MAGIC.length).equals(MAGIC) ||
      expectedSha256 !== undefined &&
        (!SHA.test(expectedSha256) || sha(encrypted) !== expectedSha256)) {
    throw new Error("V4 award witness checkpoint is malformed or changed");
  }
  const secret = key(resolve(keyPath));
  try {
    const header = encrypted.subarray(0, HEADER);
    const decipher = createDecipheriv("aes-256-gcm", secret,
      header.subarray(MAGIC.length));
    decipher.setAAD(header);
    decipher.setAuthTag(encrypted.subarray(-TAG));
    const plain = Buffer.concat([decipher.update(
      encrypted.subarray(HEADER, -TAG)), decipher.final()]);
    if (plain.length === 0 || plain.length > MAX_PLAIN) {
      throw new Error("V4 award witness checkpoint plaintext is invalid");
    }
    durablePublish(resolve(witnessPath), plain);
    return sha(plain);
  } finally { secret.fill(0); }
}
