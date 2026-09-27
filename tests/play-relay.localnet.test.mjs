import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import * as anchor from '@coral-xyz/anchor';
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import { PlayRelay } from '../apps/engine/src/play-relay.ts';
import { EngineStore } from '../apps/engine/src/store.ts';

const idl = JSON.parse(readFileSync(process.env.CONTRACT_TEST_IDL_PATH ?? new URL('../target/idl/crash_bankroll.json', import.meta.url)));
const programId = new PublicKey(idl.address);
const bn = (value) => new anchor.BN(value.toString());
const pda = (...seeds) => PublicKey.findProgramAddressSync(seeds, programId)[0];

function u64le(value) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
}

async function waitForSlot(connection, target) {
  for (let attempts = 0; attempts < 300; attempts++) {
    const slot = await connection.getSlot('confirmed');
    if (slot >= target) return;
    await delay(150);
  }
  throw new Error(`slot ${target} did not arrive`);
}

test('browser delegate click is sponsored and records on-chain bet and cashout', { timeout: 180_000 }, async () => {
  const provider = anchor.AnchorProvider.env();
  provider.opts.commitment = 'confirmed';
  provider.opts.preflightCommitment = 'confirmed';
  anchor.setProvider(provider);
  const program = new anchor.Program(idl, provider);
  const connection = provider.connection;
  const admin = provider.wallet.publicKey;
  const operator = Keypair.generate();
  const staker = Keypair.generate();
  const owner = Keypair.generate();
  const delegate = Keypair.generate();
  const sponsor = Keypair.generate();
  for (const [keypair, amount] of [
    [operator, 2 * LAMPORTS_PER_SOL], [staker, 2 * LAMPORTS_PER_SOL],
    [owner, LAMPORTS_PER_SOL], [sponsor, LAMPORTS_PER_SOL],
  ]) {
    await provider.sendAndConfirm(new Transaction().add(SystemProgram.transfer({
      fromPubkey: admin, toPubkey: keypair.publicKey, lamports: amount,
    })));
  }
  assert.equal(await connection.getBalance(delegate.publicKey, 'confirmed'), 0);

  const seed = randomBytes(32);
  const commitment = createHash('sha256').update(seed).digest();
  const vault = pda(Buffer.from('vault'));
  const exitGuard = pda(Buffer.from('exit_guard'), vault.toBuffer());
  const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
  const programDataAddress = PublicKey.findProgramAddressSync([programId.toBuffer()], loader)[0];
  const position = pda(Buffer.from('position'), staker.publicKey.toBuffer());
  const play = pda(Buffer.from('play'), owner.publicKey.toBuffer());
  const session = pda(Buffer.from('play_session'), owner.publicKey.toBuffer());
  const round = pda(Buffer.from('round'), u64le(0));
  const playBet = pda(Buffer.from('play_bet'), round.toBuffer(), owner.publicKey.toBuffer());
  await program.methods.initializeVault(operator.publicKey, admin, [...commitment], 25)
    .accountsStrict({ vault, programData: programDataAddress, admin, payer: admin, systemProgram: SystemProgram.programId }).rpc();
  await program.methods.initializeExitGuard()
    .accountsStrict({ vault, exitGuard, admin, payer: admin, systemProgram: SystemProgram.programId }).rpc();
  await program.methods.deposit(bn(LAMPORTS_PER_SOL), bn(LAMPORTS_PER_SOL))
    .accountsStrict({ vault, position, staker: staker.publicKey, systemProgram: SystemProgram.programId })
    .signers([staker]).rpc();
  await program.methods.fundOperatorBond(bn(LAMPORTS_PER_SOL))
    .accountsStrict({ vault, operator: operator.publicKey, systemProgram: SystemProgram.programId })
    .signers([operator]).rpc();
  await program.methods.fundAndAuthorizePlay(bn(100_000_000), delegate.publicKey,
    bn((await connection.getSlot('confirmed')) + 1_000), bn(20_000_000), bn(20_000_000))
    .accountsStrict({ play, session, owner: owner.publicKey, systemProgram: SystemProgram.programId })
    .signers([owner]).rpc();
  const start = (await connection.getSlot('confirmed')) + 45;
  await program.methods.openRound(bn(0), bn(start), bn(60))
    .accountsStrict({ vault, exitGuard, round, operator: operator.publicKey, systemProgram: SystemProgram.programId })
    .signers([operator]).rpc();

  const programDataInfo = await connection.getAccountInfo(programDataAddress, 'confirmed');
  assert.ok(programDataInfo);
  const store = new EngineStore(':memory:', randomBytes(32));
  try {
    const relay = new PlayRelay({
      connection, store, programId, vaultAddress: vault,
      genesisHash: await connection.getGenesisHash(), sponsor,
      expectedProgramDataSha256: createHash('sha256').update(programDataInfo.data).digest('hex'),
    });
    assert.equal((await relay.capabilities()).enabled, true);
    const sponsorBefore = await connection.getBalance(sponsor.publicKey, 'confirmed');
    const quote = await relay.blockhash();
    const betIx = await program.methods.placePlayBet(bn(10_000_000), 20_000)
      .accountsStrict({ vault, round, play, session, playBet,
        delegate: delegate.publicKey, sponsor: sponsor.publicKey, systemProgram: SystemProgram.programId })
      .instruction();
    const betTx = new Transaction({ feePayer: sponsor.publicKey, recentBlockhash: quote.blockhash }).add(betIx);
    betTx.partialSign(delegate);
    assert.equal(betTx.signatures[0].signature, null, 'browser never holds the sponsor key');
    const betSubmission = await relay.submit({
      action: 'place', owner: owner.publicKey.toBase58(), lastValidBlockHeight: quote.lastValidBlockHeight,
      transactionBase64: betTx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64'),
    });
    const betConfirmation = await connection.confirmTransaction({
      ...quote, signature: betSubmission.signature,
    }, 'confirmed');
    assert.equal(betConfirmation.value.err, null);
    assert.equal((await program.account.playBet.fetch(playBet)).stake.toNumber(), 10_000_000);
    assert.equal((await program.account.playAccount.fetch(play)).balance.toNumber(), 90_000_000);
    assert.ok(await connection.getBalance(sponsor.publicKey, 'confirmed') < sponsorBefore);
    assert.equal(await connection.getBalance(delegate.publicKey, 'confirmed'), 0);

    await waitForSlot(connection, start + 3);
    const cashQuote = await relay.blockhash();
    const cashIx = await program.methods.requestPlayCashout()
      .accountsStrict({ round, playBet, session, authority: delegate.publicKey, sponsor: sponsor.publicKey })
      .instruction();
    const cashTx = new Transaction({ feePayer: sponsor.publicKey, recentBlockhash: cashQuote.blockhash }).add(cashIx);
    cashTx.partialSign(delegate);
    const cashSubmission = await relay.submit({
      action: 'cashout', owner: owner.publicKey.toBase58(), lastValidBlockHeight: cashQuote.lastValidBlockHeight,
      transactionBase64: cashTx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64'),
    });
    const cashConfirmation = await connection.confirmTransaction({
      ...cashQuote, signature: cashSubmission.signature,
    }, 'confirmed');
    assert.equal(cashConfirmation.value.err, null);
    const recorded = await program.account.playBet.fetch(playBet);
    assert.ok(recorded.requestedBps > 10_000);
    assert.ok(recorded.cashoutSlot.toNumber() > start);
    assert.equal(await connection.getBalance(delegate.publicKey, 'confirmed'), 0);
  } finally {
    store.close();
  }
});
