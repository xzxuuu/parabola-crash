#!/usr/bin/env node
/**
 * Permissionless referral claim worker. It only spends the relayer's transaction
 * fees; the program transfers an already reserved award to its saved referrer.
 * Never treat a broadcast as paid. This worker reports payment only after it
 * reads the claimed award from a finalized bank.
 *
 * REFERRAL_RPC_URL=... node scripts/claim-referral-awards.mjs --escrow <PDA>
 * REFERRAL_RPC_URL=... REFERRAL_CLAIM_PAYER=... node scripts/claim-referral-awards.mjs --escrow <PDA> --run
 * Use --award <PDA> to claim one known award without scanning the program.
 * Add --watch to keep scanning. Mainnet and Testnet are intentionally refused.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import * as anchor from '@coral-xyz/anchor';
import { Connection, Keypair, PublicKey, Transaction } from '@solana/web3.js';

const DEVNET_PROGRAM = '9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB';
const LOCALNET_PROGRAM = '5h1JXxJmqywbq1sPJipTTNWrwje9zPDb7BajcYhGFqEX';
const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const TESTNET_GENESIS = '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY';
const LOADER = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const AWARD_DISC = createHash('sha256').update('account:ReferralAward').digest().subarray(0, 8);
const U64_MAX = (1n << 64n) - 1n;

function parseArgs(args) {
  const options = { run: false, watch: false, intervalMs: 15_000 };
  for (let i = 0; i < args.length; i += 1) {
    const item = args[i];
    if (item === '--run') options.run = true;
    else if (item === '--watch') options.watch = true;
    else if (item === '--escrow' || item === '--award' || item === '--idl' || item === '--interval-ms') {
      if (!args[i + 1]) throw new Error(`missing ${item} value`);
      const value = args[++i];
      if (item === '--escrow') options.escrow = value;
      else if (item === '--award') options.award = value;
      else if (item === '--idl') options.idl = value;
      else options.intervalMs = Number(value);
    } else throw new Error(`unknown argument: ${item}`);
  }
  if (!options.escrow) throw new Error('usage: --escrow <referral escrow PDA> [--run] [--watch] [--idl <generated IDL>]');
  if (options.watch && options.award) throw new Error('--watch and --award cannot be combined');
  if (!Number.isSafeInteger(options.intervalMs) || options.intervalMs < 5_000 || options.intervalMs > 300_000) {
    throw new Error('--interval-ms must be from 5000 to 300000');
  }
  return options;
}

function address(text, label) {
  const key = new PublicKey(text);
  if (key.toBase58() !== text) throw new Error(`noncanonical ${label}`);
  return key;
}

function readPayer(file) {
  if (!file) throw new Error('REFERRAL_CLAIM_PAYER is required with --run');
  const path = resolve(file);
  const link = lstatSync(path);
  const info = statSync(path);
  if (link.isSymbolicLink() || !info.isFile() || (info.mode & 0o077) !== 0 ||
      (process.getuid && info.uid !== process.getuid())) {
    throw new Error('relayer keypair must be an owner-only regular file');
  }
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(raw) || raw.length !== 64 || raw.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw new Error('invalid relayer keypair file');
  }
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

function asBigInt(value, label) {
  const result = BigInt(value.toString());
  if (result < 0n || result > U64_MAX) throw new Error(`invalid ${label}`);
  return result;
}

async function verifyNetworkAndBinary(connection, programId, rpcUrl) {
  const genesis = await connection.getGenesisHash();
  if (genesis === MAINNET_GENESIS || genesis === TESTNET_GENESIS) {
    throw new Error('referral claim worker is limited to Devnet and localnet');
  }
  if (programId.toBase58() === DEVNET_PROGRAM) {
    if (genesis !== DEVNET_GENESIS) throw new Error('Devnet program and RPC genesis mismatch');
    const pin = process.env.REFERRAL_PROGRAMDATA_SHA256?.toLowerCase();
    if (!pin || !/^[0-9a-f]{64}$/.test(pin)) {
      throw new Error('REFERRAL_PROGRAMDATA_SHA256 is required for Devnet claims');
    }
    const program = await connection.getAccountInfo(programId, 'finalized');
    const [programDataAddress] = PublicKey.findProgramAddressSync([programId.toBuffer()], LOADER);
    if (!program || !program.executable || !program.owner.equals(LOADER) ||
        program.data.readUInt32LE(0) !== 2 ||
        !program.data.subarray(4, 36).equals(programDataAddress.toBuffer())) {
      throw new Error('Devnet executable does not match the upgradeable program');
    }
    const programData = await connection.getAccountInfo(programDataAddress, 'finalized');
    if (!programData || !programData.owner.equals(LOADER) || programData.data.readUInt32LE(0) !== 3 ||
        createHash('sha256').update(programData.data).digest('hex') !== pin) {
      throw new Error('Devnet ProgramData fingerprint mismatch');
    }
  } else if (programId.toBase58() === LOCALNET_PROGRAM) {
    const host = new URL(rpcUrl).hostname;
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(host) || genesis === DEVNET_GENESIS ||
        !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(genesis)) {
      throw new Error('localnet fixture requires a loopback RPC and unique genesis');
    }
  } else throw new Error('unsupported referral program ID');
}

async function finalizedAccount(program, addressKey, kind) {
  const response = await program.provider.connection.getAccountInfoAndContext(addressKey, 'finalized');
  if (!response.value || !response.value.owner.equals(program.programId)) return null;
  const decoded = program.coder.accounts.decode(kind, response.value.data);
  return { ...decoded, contextSlot: BigInt(response.context.slot), lamports: BigInt(response.value.lamports) };
}

async function findUnclaimed(program, escrowKey) {
  const accounts = await program.provider.connection.getProgramAccounts(program.programId, {
    commitment: 'finalized',
    filters: [
      { memcmp: { offset: 0, bytes: anchor.utils.bytes.bs58.encode(AWARD_DISC) } },
      { memcmp: { offset: 8, bytes: escrowKey.toBase58() } },
    ],
  });
  return accounts.flatMap(({ pubkey, account }) => {
    if (!account.owner.equals(program.programId)) throw new Error('unowned award account in scan');
    const award = program.coder.accounts.decode('referralAward', account.data);
    if (!award.escrow.equals(escrowKey) || award.claimed) return [];
    return [{ address: pubkey, award }];
  }).sort((a, b) => a.address.toBase58().localeCompare(b.address.toBase58()));
}

async function claimOne(program, escrowKey, entry, payer, run) {
  const { address: awardKey } = entry;
  const award = await finalizedAccount(program, awardKey, 'referralAward');
  if (!award || award.claimed) return { award: awardKey.toBase58(), status: 'already-claimed-or-gone' };
  const epoch = asBigInt(award.epochIndex, 'award epoch');
  const epochBytes = Buffer.alloc(8);
  epochBytes.writeBigUInt64LE(epoch);
  const [expectedAward] = PublicKey.findProgramAddressSync(
    [Buffer.from('referral_award'), escrowKey.toBuffer(), epochBytes, award.owner.toBuffer()], program.programId);
  if (!awardKey.equals(expectedAward) || !award.escrow.equals(escrowKey) ||
      award.owner.equals(award.referrer) || asBigInt(award.amount, 'award amount') === 0n) {
    throw new Error(`invalid immutable award account ${awardKey.toBase58()}`);
  }
  const escrow = await finalizedAccount(program, escrowKey, 'referralEscrow');
  if (!escrow || asBigInt(escrow.reserved, 'escrow reserved') < asBigInt(award.amount, 'award amount')) {
    throw new Error('escrow missing or under-reserved');
  }
  const summary = {
    award: awardKey.toBase58(), owner: award.owner.toBase58(),
    referrer: award.referrer.toBase58(), amountLamports: award.amount.toString(),
    epochIndex: epoch.toString(),
  };
  if (!run) return { ...summary, status: 'ready-not-submitted' };
  assert.ok(payer);
  const ix = await program.methods.claimReferralAward().accountsStrict({
    escrow: escrowKey, award: awardKey, referrer: award.referrer,
  }).instruction();
  const blockhash = await program.provider.connection.getLatestBlockhash('finalized');
  const transaction = new Transaction({ feePayer: payer.publicKey, recentBlockhash: blockhash.blockhash }).add(ix);
  let signature = null;
  try {
    signature = await program.provider.connection.sendTransaction(transaction, [payer], {
      preflightCommitment: 'confirmed', maxRetries: 3,
    });
    const confirmation = await program.provider.connection.confirmTransaction({ signature, ...blockhash }, 'finalized');
    if (confirmation.value.err) throw new Error('claim transaction failed');
  } catch (error) {
    // A timeout, another relayer's successful claim, and a genuine failure can
    // look alike. The finalized account, never the send result, decides state.
    const after = await finalizedAccount(program, awardKey, 'referralAward');
    if (after?.claimed) return { ...summary, status: 'claimed-on-chain', claimedSlot: after.claimedSlot.toString() };
    throw error;
  }
  const [after, tx] = await Promise.all([
    finalizedAccount(program, awardKey, 'referralAward'),
    program.provider.connection.getTransaction(signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 }),
  ]);
  if (!after?.claimed || !tx || tx.meta?.err || BigInt(tx.slot) < award.contextSlot ||
      asBigInt(after.claimedSlot, 'claim slot') < BigInt(tx.slot)) {
    throw new Error('claim was sent but finalized award/transaction proof is incomplete');
  }
  return { ...summary, status: 'paid-finalized', signature, claimedSlot: after.claimedSlot.toString() };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const rpcUrl = process.env.REFERRAL_RPC_URL;
  if (!rpcUrl || !/^https?:$/.test(new URL(rpcUrl).protocol)) throw new Error('REFERRAL_RPC_URL is required');
  const idlBytes = readFileSync(resolve(options.idl ?? 'target/idl/crash_bankroll.json'));
  const idlHash = createHash('sha256').update(idlBytes).digest('hex');
  if (options.run && process.env.REFERRAL_IDL_SHA256?.toLowerCase() !== idlHash) {
    throw new Error('referral claim IDL is not pinned by REFERRAL_IDL_SHA256');
  }
  const idl = JSON.parse(idlBytes.toString('utf8'));
  const claim = idl.instructions?.find((entry) => entry.name === 'claim_referral_award');
  const award = idl.accounts?.find((entry) => entry.name === 'ReferralAward');
  const escrowLayout = idl.accounts?.find((entry) => entry.name === 'ReferralEscrow');
  if (!claim || !award || !escrowLayout || claim.args?.length !== 0 ||
      JSON.stringify(claim.accounts?.map((entry) => entry.name)) !==
        JSON.stringify(['escrow', 'award', 'referrer']) ||
      !Buffer.from(claim.discriminator ?? []).equals(
        createHash('sha256').update('global:claim_referral_award').digest().subarray(0, 8)) ||
      !Buffer.from(award.discriminator ?? []).equals(AWARD_DISC) ||
      !Buffer.from(escrowLayout.discriminator ?? []).equals(
        createHash('sha256').update('account:ReferralEscrow').digest().subarray(0, 8))) {
    throw new Error('IDL referral claim ABI does not match the reviewed program');
  }
  const programId = address(process.env.REFERRAL_PROGRAM_ID || idl.address, 'program ID');
  const escrowKey = address(options.escrow, 'escrow');
  const connection = new Connection(rpcUrl, { commitment: 'finalized' });
  await verifyNetworkAndBinary(connection, programId, rpcUrl);
  const payer = options.run ? readPayer(process.env.REFERRAL_CLAIM_PAYER || '') : null;
  const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(payer || Keypair.generate()), {
    commitment: 'finalized', preflightCommitment: 'confirmed',
  });
  const program = new anchor.Program({ ...idl, address: programId.toBase58() }, provider);
  const escrow = await finalizedAccount(program, escrowKey, 'referralEscrow');
  if (!escrow) throw new Error('referral escrow is not a finalized account of this program');
  const [derivedEscrow] = PublicKey.findProgramAddressSync(
    [Buffer.from('referral_escrow'), Buffer.from(escrow.campaignIdHash)], programId);
  if (!escrowKey.equals(derivedEscrow)) throw new Error('referral escrow PDA mismatch');
  let stop = false;
  process.on('SIGINT', () => { stop = true; });
  process.on('SIGTERM', () => { stop = true; });
  do {
    if (options.watch) await verifyNetworkAndBinary(connection, programId, rpcUrl);
    const beforeScan = options.award ? null : await finalizedAccount(program, escrowKey, 'referralEscrow');
    const entries = options.award
      ? [{ address: address(options.award, 'award') }]
      : await findUnclaimed(program, escrowKey);
    if (!options.award) {
      const afterScan = await finalizedAccount(program, escrowKey, 'referralEscrow');
      const scannedReserved = entries.reduce((sum, entry) =>
        sum + asBigInt(entry.award.amount, 'unclaimed award amount'), 0n);
      const stable = beforeScan && afterScan && [
        'totalFunded', 'available', 'reserved', 'totalPaid', 'totalWithdrawn', 'nextEpochIndex',
      ].every((field) => asBigInt(beforeScan[field], `escrow ${field}`) ===
        asBigInt(afterScan[field], `escrow ${field}`));
      if (!beforeScan || !afterScan ||
          !stable ||
          scannedReserved !== asBigInt(afterScan.reserved, 'escrow reserved')) {
        throw new Error('award scan does not reconcile with finalized escrow reserve; use --award for targeted recovery');
      }
    }
    for (const entry of entries) {
      if (stop) break;
      try {
        process.stdout.write(JSON.stringify(await claimOne(program, escrowKey, entry, payer, options.run)) + '\n');
      } catch (error) {
        process.stderr.write(`claim failed for ${entry.address.toBase58()}: ${error instanceof Error ? error.message : String(error)}\n`);
        if (!options.watch) process.exitCode = 1;
      }
    }
    if (entries.length === 0 && !options.watch) process.stdout.write(JSON.stringify({ status: 'no-unclaimed-awards' }) + '\n');
    if (options.watch && !stop) await delay(options.intervalMs);
  } while (options.watch && !stop);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  const safe = process.env.REFERRAL_RPC_URL
    ? message.replaceAll(process.env.REFERRAL_RPC_URL, '[RPC URL]') : message;
  process.stderr.write(`referral claim worker stopped: ${safe}\n`);
  process.exitCode = 1;
});
