/** Read-only Devnet parser smoke. It creates a synthetic unsigned intent in
 * memory against the CURRENT live program, never signs or sends, and never
 * treats the result as a real V4 absence or release approval. */
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from '../apps/engine/src/cluster.ts';
import { V4SponsorLedger } from '../apps/engine/src/referral-v4-sponsor-ledger.ts';
import { proveV4SponsorPlacementAbsent, V4SponsorAbsenceError }
  from '../apps/engine/src/referral-v4-sponsor-absence.ts';

const root = resolve(import.meta.dirname, '..');
function privateRpc(file) {
  const path = resolve(root, 'target/devnet', file);
  if ((statSync(path).mode & 0o077) !== 0) throw Error('private RPC file is not owner-only');
  const url = readFileSync(path, 'utf8').trim();
  if (new URL(url).protocol !== 'https:') throw Error('private RPC requires HTTPS');
  return new Connection(url, { commitment: 'finalized' });
}
const address = () => Keypair.generate().publicKey.toBase58();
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
  const program = new PublicKey(DEVNET_PROGRAM_ID);
  const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
  const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], loader);
  const account = await rpcs[0].getAccountInfo(programData, 'finalized');
  if (!account) throw Error('current program data is unavailable');
  const pin = createHash('sha256').update(account.data).digest('hex');
  const heads = await Promise.all(rpcs.map((rpc) => rpc.getSlot('finalized')));
  const head = Math.min(...heads);
  if (Math.abs(heads[0] - heads[1]) > 32) throw Error('provider heads differ');
  const produced = await rpcs[0].getBlocks(head - 12, head - 5, 'finalized');
  if (produced.length < 5) throw Error('short finalized parser window is unavailable');
  const [floorSlot, observedSlot] = produced;
  const floor = await rpcs[0].getParsedBlock(floorSlot, {
    commitment: 'finalized', maxSupportedTransactionVersion: 1,
    transactionDetails: 'full', rewards: false,
  });
  if (!floor || floor.blockHeight === null) throw Error('parser floor is unavailable');
  const sponsor = Keypair.generate();
  const tx = new Transaction({ feePayer: sponsor.publicKey,
    recentBlockhash: floor.blockhash });
  tx.add(SystemProgram.transfer({ fromPubkey: sponsor.publicKey,
    toPubkey: Keypair.generate().publicKey, lamports: 1 }));
  const journal = new V4SponsorLedger(':memory:', {
    genesisHash: DEVNET_GENESIS_HASH, programId: DEVNET_PROGRAM_ID,
    programDataSha256: pin, sponsor: sponsor.publicKey.toBase58(),
  }, limits);
  try {
    // Deliberately short artificial expiry limits this to a few real blocks.
    // It is an RPC/parser exercise, not a quote or real placement.
    const admission = journal.reserve({ campaign: 'smoke', round: address(),
      owner: address(), referrer: address(), epochIndex: 1n,
      playBetAddress: address(), ownerVolumeAddress: address(),
      message: tx.serializeMessage(),
      lastValidBlockHeight: BigInt(floor.blockHeight + 2),
      firstOwnerInEpoch: true, ownerRentLamports: 100n,
      playBetRentLamports: 200n, maximumFeeLamports: 10n,
      observedSponsorBalanceLamports: 100_000n,
      observedSlot: BigInt(observedSlot),
      observedBlockHeight: BigInt(floor.blockHeight + 1),
      finalizedFloorSlot: BigInt(floorSlot),
      finalizedFloorBlockHeight: BigInt(floor.blockHeight),
      finalizedFloorBlockhash: floor.blockhash,
    }, Date.now());
    const proof = await proveV4SponsorPlacementAbsent(journal,
      admission.key, rpcs[0], rpcs[1]);
    process.stdout.write(`${JSON.stringify({ mode: 'synthetic-parser-smoke',
      readOnly: true, programDataSha256: pin, fromSlot: proof.fromSlot,
      throughSlot: proof.throughSlot, terminalHeight: proof.terminalBlockHeight,
      blockDigest: proof.blockDigest })}\n`);
  } finally { journal.close(); }
}

main().catch((error) => {
  const message = error instanceof V4SponsorAbsenceError
    ? error.message : 'provider or synthetic parser smoke unavailable';
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
