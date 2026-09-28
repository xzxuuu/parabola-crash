import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createHash } from "node:crypto";
import { Keypair, PublicKey, type Connection } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH } from "./cluster.ts";
import { InMemoryPlaySession, type V4PreparedSponsoredPlacement }
  from "./play-session.ts";
import { createActivatedV4PlayFlow,
  createActivatedV4UnboundPlacementClient,
  createActivatedV4UnboundPlayFlow }
  from "./v4-game-browser.ts";
import type { V4GameActivation } from "./v4-game-activation.ts";

const programId = Keypair.generate().publicKey;
const owner = Keypair.generate().publicKey;
const sponsor = Keypair.generate().publicKey;
const session = new InMemoryPlaySession({ programId, owner,
  genesisHash: DEVNET_GENESIS_HASH, expiresAtSlot: 300n,
  maxStake: 20_000_000n, maxCumulativeStake: 100_000_000n }, 10n);
const idlBytes = readFileSync(new URL(
  "../../../../review-candidates/v4-devnet-2026-09-27/crash_bankroll.devnet.json",
  import.meta.url));
const idlSha256 = createHash("sha256").update(idlBytes).digest("hex");
const activation: V4GameActivation = {
  review: { programId, genesisHash: DEVNET_GENESIS_HASH,
    reviewedProgramDataSha256: "ab".repeat(32),
    reviewedIdlSha256: idlSha256, idlBytes,
    campaignIdHash: Uint8Array.from({ length: 32 }, () => 1),
    policyHash: Uint8Array.from({ length: 32 }, () => 2) },
  sponsor, finalizedSlot: 100,
};
const signed = Uint8Array.from([1, 2, 3]);
const round = PublicKey.findProgramAddressSync([
  Buffer.from("round"), Buffer.alloc(8)], programId)[0];
const playBet = PublicKey.findProgramAddressSync([
  Buffer.from("play_bet_v4"), round.toBuffer(), owner.toBuffer()],
  programId)[0];
const prepared: V4PreparedSponsoredPlacement = {
  kind: "source-only-v4-placement-candidate",
  owner, delegate: session.delegate, sponsor,
  round, roundId: 0n,
  playBet,
  escrow: Keypair.generate().publicKey,
  stake: 10_000_000n, maxCashoutBps: 20_000,
  programDataSha256: activation.review.reviewedProgramDataSha256,
  idlSha256, serializedTransaction: signed,
  transactionBase64: "AQID", lastValidBlockHeight: 1_000,
};
const connection = {} as Connection;

test("reviewed V4 candidate binds to one source-only play flow", () => {
  const flow = createActivatedV4PlayFlow({ activation, session, prepared,
    connection, engineOrigin: "http://localhost:8788" });
  assert.equal(flow.cashoutState, "idle");
  flow.dispose();
  assert.equal(flow.cashoutState, "closed");
});

test("browser binding rejects mismatched release, sponsor, and delegate", () => {
  for (const change of [
    { programDataSha256: "cd".repeat(32) },
    { idlSha256: "ef".repeat(32) },
    { sponsor: Keypair.generate().publicKey },
    { delegate: Keypair.generate().publicKey },
  ]) {
    assert.throws(() => createActivatedV4PlayFlow({ activation, session,
      prepared: { ...prepared, ...change }, connection,
      engineOrigin: "http://localhost:8788" }));
  }
});

test("browser binding refuses an engine URL with path or credentials", () => {
  assert.throws(() => createActivatedV4PlayFlow({ activation, session,
    prepared, connection, engineOrigin: "https://user:pass@example.com/relay" }));
});

test("unbound browser assembly uses the separate placement route", () => {
  const unbound = { ...prepared,
    kind: "source-only-v4-unbound-placement-candidate" as const,
    playBet: PublicKey.findProgramAddressSync([
      Buffer.from("play_bet"), round.toBuffer(), owner.toBuffer()],
      programId)[0] };
  const client = createActivatedV4UnboundPlacementClient({ activation,
    session, prepared: unbound, engineOrigin: "http://localhost:8788" });
  assert.equal(client.state, "idle");
  const flow = createActivatedV4UnboundPlayFlow({ activation,
    session, prepared: unbound, connection,
    engineOrigin: "http://localhost:8788" });
  assert.equal(flow.cashoutState, "idle");
  flow.dispose();
  assert.throws(() => createActivatedV4UnboundPlacementClient({ activation,
    session, prepared: { ...unbound,
      sponsor: Keypair.generate().publicKey },
    engineOrigin: "http://localhost:8788" }), /differ/);
});
