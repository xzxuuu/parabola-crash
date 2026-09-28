import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readFileSync, readSync }
  from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PublicKey } from "@solana/web3.js";
import { DEVNET_PROGRAM_ID } from "./cluster.ts";
import { REVIEW_CANDIDATE_V4_IDL_SHA256 }
  from "./referral-v4-deployment-gate.ts";
import type { V4CashoutReview } from "./referral-v4-cashout-quote.ts";
import { V4_UNBOUND_CAMPAIGN, type V4SponsorLedgerLimits }
  from "./referral-v4-sponsor-ledger.ts";

export type V4EngineConfig = Readonly<{
  programDataSha256: string;
  idlBytes: Uint8Array;
  journalPath: string;
  sponsorKeyPath: string;
  sponsor: string;
  campaignIdHash: Uint8Array;
  policyHash: Uint8Array;
  limits: V4SponsorLedgerLimits;
  cashoutReview: V4CashoutReview;
}>;

const SHA256 = /^[0-9a-f]{64}$/;
const DECIMAL = /^(0|[1-9][0-9]*)$/;
const U64_MAX = (1n << 64n) - 1n;
function fail(reason: string): never { throw new Error(`V4 engine config: ${reason}`); }
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("expected an object");
  return value as Record<string, unknown>;
}
function exactKeys(value: Record<string, unknown>, names: readonly string[]) {
  if (Object.keys(value).sort().join(",") !== [...names].sort().join(",")) {
    fail("fields differ from the reviewed schema");
  }
}
function decimal(value: unknown, name: string, minimum = 0n): bigint {
  if (typeof value !== "string" || !DECIMAL.test(value)) fail(`${name} must be canonical decimal`);
  const parsed = BigInt(value);
  if (parsed < minimum || parsed > U64_MAX) fail(`${name} is outside u64`);
  return parsed;
}
function count(value: unknown, name: string, maximum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 ||
      (value as number) > maximum) fail(`${name} is outside policy bounds`);
  return value as number;
}
function privateFile(path: unknown, name: string): Buffer {
  if (typeof path !== "string" || !isAbsolute(path)) fail(`${name} must be an absolute path`);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) {
    fail(`${name} must be an owner-only regular file`);
  }
  const parent = lstatSync(dirname(path));
  if (!parent.isDirectory() || parent.isSymbolicLink() ||
      (parent.mode & 0o077) !== 0) {
    fail(`${name} parent directory must be owner-only`);
  }
  return readFileSync(path);
}
function reviewedIdlFile(path: unknown): Buffer {
  if (typeof path !== "string" || !isAbsolute(path)) {
    fail("candidate IDL must be an absolute path");
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 250_000) {
    fail("candidate IDL must be a regular reviewed file");
  }
  return readFileSync(path);
}
function address(value: unknown, name: string): string {
  if (typeof value !== "string") fail(`${name} is invalid`);
  let parsed: PublicKey;
  try { parsed = new PublicKey(value); }
  catch { fail(`${name} is invalid`); }
  if (parsed!.equals(PublicKey.default) || parsed!.toBase58() !== value) {
    fail(`${name} is invalid`);
  }
  return value;
}

/** Runtime and maintenance may reopen a journal, never silently bootstrap a
 * replacement after a path typo or loss. First creation is a separate,
 * reviewed provisioning operation. */
export function assertExistingV4SponsorJournal(path: string): void {
  if (!isAbsolute(path)) fail("journal path must be absolute");
  let stat: ReturnType<typeof lstatSync>;
  try { stat = lstatSync(path); }
  catch { fail("existing sponsor journal is required"); }
  if (!stat!.isFile() || stat!.isSymbolicLink() ||
      (stat!.mode & 0o077) !== 0 || stat!.size < 100) {
    fail("existing sponsor journal must be an owner-only SQLite file");
  }
  const parent = lstatSync(dirname(path));
  if (!parent.isDirectory() || parent.isSymbolicLink() ||
      (parent.mode & 0o077) !== 0) {
    fail("existing sponsor journal directory must be owner-only");
  }
  let descriptor: number;
  try { descriptor = openSync(path, "r"); }
  catch { fail("existing sponsor journal is unavailable"); }
  try {
    const header = Buffer.alloc(16);
    if (readSync(descriptor!, header, 0, header.length, 0) !== header.length ||
        !header.equals(Buffer.from("SQLite format 3\0"))) {
      fail("existing sponsor journal has no SQLite header");
    }
  } finally { closeSync(descriptor!); }
  let db: DatabaseSync;
  try { db = new DatabaseSync(path, { readOnly: true }); }
  catch { fail("existing sponsor journal could not be read"); }
  try {
    const metadata = db!.prepare(`SELECT name FROM sqlite_master
      WHERE type='table' AND name='v4_sponsor_meta'`).get() as
      { name: string } | undefined;
    const binding = metadata && db!.prepare(`SELECT settings
      FROM v4_sponsor_meta WHERE id=1`).get() as
      { settings: unknown } | undefined;
    if (!metadata || typeof binding?.settings !== "string") {
      fail("existing sponsor journal has no V4 binding");
    }
  } catch {
    fail("existing sponsor journal has no V4 binding");
  } finally { db!.close(); }
}

/** This loader reads no RPC credential or signer key. The sponsor runtime
 * separately validates the signer file under its exclusive journal lock. */
export function loadV4EngineConfig(path: string): V4EngineConfig {
  const raw = privateFile(path, "config");
  if (raw.length === 0 || raw.length > 16_384) fail("config size is invalid");
  let parsed: Record<string, unknown>;
  try { parsed = record(JSON.parse(raw.toString("utf8"))); }
  catch { fail("config JSON is invalid"); }
  exactKeys(parsed!, ["programDataSha256", "idlPath", "journalPath",
    "sponsorKeyPath", "sponsor", "campaignIdHash", "policyHash",
    "limits", "cashoutReview"]);
  if (typeof parsed!.programDataSha256 !== "string" ||
      !SHA256.test(parsed!.programDataSha256)) fail("ProgramData pin is invalid");
  const idlBytes = reviewedIdlFile(parsed!.idlPath);
  if (createHash("sha256").update(idlBytes).digest("hex") !==
      REVIEW_CANDIDATE_V4_IDL_SHA256) fail("candidate IDL differs from reviewed bytes");
  for (const name of ["journalPath", "sponsorKeyPath"] as const) {
    if (typeof parsed![name] !== "string" || !isAbsolute(parsed![name] as string)) {
      fail(`${name} must be an absolute path`);
    }
  }
  const campaignHex = parsed!.campaignIdHash;
  const policyHex = parsed!.policyHash;
  if (typeof campaignHex !== "string" || typeof policyHex !== "string" ||
      !SHA256.test(campaignHex) || !SHA256.test(policyHex) ||
      /^0+$/.test(campaignHex) || /^0+$/.test(policyHex)) {
    fail("campaign or policy hash is invalid");
  }
  const campaignIdHash = Buffer.from(campaignHex, "hex");
  const policyHash = Buffer.from(policyHex, "hex");
  const escrow = PublicKey.findProgramAddressSync([
    Buffer.from("referral_escrow_v4"), campaignIdHash,
  ], new PublicKey(DEVNET_PROGRAM_ID))[0].toBase58();
  const limitsRaw = record(parsed!.limits);
  const unboundEnabled = Object.hasOwn(limitsRaw,
    "unboundCampaignPermanentLamports");
  exactKeys(limitsRaw, ["rollingDayPermanentLamports",
    "outstandingPlayBetRentLamports", "minimumWalletReserveLamports",
    "uniqueOwnersPerEpoch", "uniqueOwnersPerReferrerEpoch",
    "ownerActionsPerWindow", "referrerActionsPerWindow",
    "globalActionsPerWindow", "actionWindowMs",
    "campaignPermanentLamports",
    ...(unboundEnabled ? ["unboundCampaignPermanentLamports"] : [])]);
  const limits: V4SponsorLedgerLimits = {
    rollingDayPermanentLamports: decimal(limitsRaw.rollingDayPermanentLamports,
      "rolling day cap", 1n),
    outstandingPlayBetRentLamports: decimal(limitsRaw.outstandingPlayBetRentLamports,
      "outstanding bet rent cap", 1n),
    minimumWalletReserveLamports: decimal(limitsRaw.minimumWalletReserveLamports,
      "sponsor wallet reserve", 1_000_000n),
    uniqueOwnersPerEpoch: count(limitsRaw.uniqueOwnersPerEpoch, "epoch owners", 1_024),
    uniqueOwnersPerReferrerEpoch: count(limitsRaw.uniqueOwnersPerReferrerEpoch,
      "referrer owners", 1_024),
    ownerActionsPerWindow: count(limitsRaw.ownerActionsPerWindow, "owner actions", 100_000),
    referrerActionsPerWindow: count(limitsRaw.referrerActionsPerWindow,
      "referrer actions", 100_000),
    globalActionsPerWindow: count(limitsRaw.globalActionsPerWindow,
      "global actions", 100_000),
    actionWindowMs: count(limitsRaw.actionWindowMs, "action window", 86_400_000),
    campaigns: { [escrow]: { permanentLamports:
      decimal(limitsRaw.campaignPermanentLamports, "campaign cap", 1n) },
      ...(unboundEnabled ? { [V4_UNBOUND_CAMPAIGN]: {
        permanentLamports: decimal(limitsRaw.unboundCampaignPermanentLamports,
          "unbound campaign cap", 1n) } } : {}) },
  };
  if (Object.values(limits.campaigns).some((campaign) =>
    campaign.permanentLamports > limits.rollingDayPermanentLamports)) {
    fail("campaign cap exceeds the global daily cap");
  }
  const cashoutRaw = record(parsed!.cashoutReview);
  exactKeys(cashoutRaw, ["minimumSponsorReserveLamports",
    "minimumRemainingSlots", "minimumRemainingBlockHeights"]);
  const cashoutReview: V4CashoutReview = {
    minimumSponsorReserveLamports: decimal(cashoutRaw.minimumSponsorReserveLamports,
      "cashout sponsor reserve", 1_000_000n),
    minimumRemainingSlots: decimal(cashoutRaw.minimumRemainingSlots,
      "cashout remaining slots", 2n),
    minimumRemainingBlockHeights: decimal(cashoutRaw.minimumRemainingBlockHeights,
      "cashout remaining block heights", 20n),
  };
  return Object.freeze({ programDataSha256: parsed!.programDataSha256 as string,
    idlBytes: Uint8Array.from(idlBytes), journalPath: parsed!.journalPath as string,
    sponsorKeyPath: parsed!.sponsorKeyPath as string,
    sponsor: address(parsed!.sponsor, "sponsor"), campaignIdHash,
    policyHash, limits, cashoutReview });
}
