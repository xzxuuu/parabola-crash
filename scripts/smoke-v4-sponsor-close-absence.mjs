/** Read-only Devnet close-absence parser smoke. The placement and unsigned
 * close exist only in memory. A synthetic placement is signed locally to
 * exercise journal transitions; no transaction is broadcast or real sponsor
 * reservation released. */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Connection, Keypair, PublicKey, SystemProgram, Transaction }
  from '@solana/web3.js';
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID }
  from '../apps/engine/src/cluster.ts';
import { V4SponsorLedger }
  from '../apps/engine/src/referral-v4-sponsor-ledger.ts';
import { proveV4SponsorCloseAbsent, resolveProvenAbsentV4SponsorClose,
  auditDurableV4SponsorCloseAbsenceTranscript, V4SponsorCloseAbsenceError }
  from '../apps/engine/src/referral-v4-sponsor-close-absence.ts';

const root = resolve(import.meta.dirname, '..');
function privateRpc(file) {
  const path = resolve(root, 'target/devnet', file);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) {
    throw Error('private RPC file is not owner-only');
  }
  const url = readFileSync(path, 'utf8').trim();
  if (new URL(url).protocol !== 'https:') throw Error('private RPC requires HTTPS');
  return new Connection(url, { commitment: 'finalized',
    fetch: (input, init = {}) => {
      const timeout = AbortSignal.timeout(15_000);
      const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
      return fetch(input, { ...init, signal });
    } });
}
const address = () => Keypair.generate().publicKey.toBase58();
const hash = (data) => createHash('sha256').update(data).digest('hex');
const limits = {
  rollingDayPermanentLamports: 100_000n,
  outstandingPlayBetRentLamports: 100_000n,
  minimumWalletReserveLamports: 100n,
  uniqueOwnersPerEpoch: 10, uniqueOwnersPerReferrerEpoch: 10,
  ownerActionsPerWindow: 10, referrerActionsPerWindow: 10,
  globalActionsPerWindow: 10, actionWindowMs: 60_000,
  campaigns: { smoke: { permanentLamports: 100_000n } },
};

async function main() {
  const rpcs = [privateRpc('private-rpc-url.txt'),
    privateRpc('private-audit-rpc-url.txt')];
  if (new URL(rpcs[0].rpcEndpoint).hostname ===
      new URL(rpcs[1].rpcEndpoint).hostname) {
    throw Error('independent RPC hosts are required');
  }
  const genesis = await Promise.all(rpcs.map((rpc) => rpc.getGenesisHash()));
  if (genesis.some((value) => value !== DEVNET_GENESIS_HASH)) {
    throw Error('provider is not canonical Devnet');
  }
  const program = new PublicKey(DEVNET_PROGRAM_ID);
  const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
  const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], loader);
  const data = await rpcs[0].getAccountInfo(programData, 'finalized');
  if (!data) throw Error('current ProgramData is unavailable');
  const pin = hash(data.data);
  const heads = await Promise.all(rpcs.map((rpc) => rpc.getSlot('finalized')));
  if (Math.abs(heads[0] - heads[1]) > 32) throw Error('provider heads differ');
  const head = Math.min(...heads);
  const produced = await rpcs[0].getBlocks(head - 12, head - 5, 'finalized');
  if (produced.length < 5) throw Error('short finalized close window is unavailable');
  const [floorSlot, observedSlot] = produced;
  const floor = await rpcs[0].getParsedBlock(floorSlot, {
    commitment: 'finalized', maxSupportedTransactionVersion: 1,
    transactionDetails: 'full', rewards: false,
  });
  if (!floor || floor.blockHeight === null) throw Error('close floor is unavailable');
  const sponsor = Keypair.generate();
  const journal = new V4SponsorLedger(':memory:', {
    genesisHash: DEVNET_GENESIS_HASH, programId: DEVNET_PROGRAM_ID,
    programDataSha256: pin, sponsor: sponsor.publicKey.toBase58(),
  }, limits);
  try {
    const placement = new Transaction({ feePayer: sponsor.publicKey,
      recentBlockhash: floor.blockhash });
    placement.add(SystemProgram.transfer({ fromPubkey: sponsor.publicKey,
      toPubkey: Keypair.generate().publicKey, lamports: 1 }));
    const playBetAddress = address();
    const placed = journal.reserve({ campaign: 'smoke', round: address(),
      owner: address(), referrer: address(), epochIndex: 1n,
      playBetAddress, ownerVolumeAddress: address(),
      message: placement.serializeMessage(),
      lastValidBlockHeight: BigInt(floor.blockHeight - 2),
      firstOwnerInEpoch: true, ownerRentLamports: 100n,
      playBetRentLamports: 200n, maximumFeeLamports: 10n,
      observedSponsorBalanceLamports: 100_000n,
      observedSlot: BigInt(floorSlot - 4),
      observedBlockHeight: BigInt(floor.blockHeight - 4),
    }, Date.now());
    placement.sign(sponsor);
    const signed = journal.recordSigned(placed.key, placement.serialize(), {
      nowMs: Date.now(), observedBlockHeight: BigInt(floor.blockHeight - 3),
    });
    journal.recordFinalizedSuccess(placed.key, {
      signatureHex: signed.signatureHex,
      finalizedSlot: BigInt(floorSlot - 1),
      sponsorPreLamports: 100_000n, sponsorPostLamports: 99_692n,
      feeLamports: 8n, ownerRentLamports: 100n, playBetRentLamports: 200n,
    });
    const close = new Transaction({ feePayer: sponsor.publicKey,
      recentBlockhash: floor.blockhash });
    close.add({ programId: program,
      data: createHash('sha256').update('global:close_referral_play_bet_v4')
        .digest().subarray(0, 8),
      keys: [{ pubkey: new PublicKey(playBetAddress), isSigner: false,
        isWritable: true },
      { pubkey: sponsor.publicKey, isSigner: true, isWritable: true }] });
    const admitted = journal.reserveCloseFee({ placementKey: placed.key,
      message: close.serializeMessage(),
      lastValidBlockHeight: BigInt(floor.blockHeight + 2),
      observedSlot: BigInt(observedSlot),
      observedBlockHeight: BigInt(floor.blockHeight + 1),
      observedSponsorBalanceLamports: 100_000n,
      maximumFeeLamports: 5n, retentionSlot: BigInt(floorSlot),
      playBetDataSha256: 'a'.repeat(64),
      finalizedFloorSlot: BigInt(floorSlot),
      finalizedFloorBlockHeight: BigInt(floor.blockHeight),
      finalizedFloorBlockhash: floor.blockhash,
    }, Date.now());
    const proof = await proveV4SponsorCloseAbsent(journal,
      admitted.key, rpcs[0], rpcs[1]);
    resolveProvenAbsentV4SponsorClose(journal, proof);
    const replay = auditDurableV4SponsorCloseAbsenceTranscript(journal,
      admitted.key);
    if (journal.snapshot().outstandingPlayBetRentLamports !== 200n ||
        journal.pendingWalletCommitmentLamports() !== 0n) {
      throw Error('synthetic close liability accounting differs');
    }
    process.stdout.write(`${JSON.stringify({ mode: 'synthetic-close-parser-smoke',
      readOnly: true, currentProgramDataSha256: pin,
      fromSlot: proof.floorSlot, throughSlot: proof.throughSlot,
      terminalBlockHeight: proof.terminalBlockHeight,
      transcriptBlocks: replay.blockCount,
      closeFeeReleased: true, playBetRentStillHeld: true })}\n`);
  } finally { journal.close(); }
}

main().catch((error) => {
  const message = error instanceof V4SponsorCloseAbsenceError
    ? error.message : 'provider or synthetic close parser smoke unavailable';
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
