import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { Keypair, Message, Transaction }
  from "@solana/web3.js";
import { V4CloseNotReadyError }
  from "../src/referral-v4-close-proof.ts";
import { V4SponsorCloseMaintenance }
  from "../src/referral-v4-close-maintenance.ts";
import type { V4SponsorLedger }
  from "../src/referral-v4-sponsor-ledger.ts";
import type { V4SponsorSerialWorker }
  from "../src/referral-v4-sponsor-serial-worker.ts";

const program = Keypair.generate().publicKey;
const sponsor = Keypair.generate().publicKey;
const bet = Keypair.generate().publicKey;
const hash = Keypair.generate().publicKey.toBase58();

function fixture(options: {
  pending?: { close_key: string; status: string };
  rows?: Array<{ intent_key: string; route_kind?: string;
    play_bet_address: string;
    finalized_slot: string }>;
  slot?: number;
  close?: (key: string) => Promise<unknown>;
} = {}) {
  const calls: string[] = [];
  const ledger = {
    identity: { programId: program.toBase58(), sponsor: sponsor.toBase58() },
    haltReason: () => null,
    db: { prepare: (sql: string) => ({
      get: () => { assert.match(sql, /v4_sponsor_close_intents/);
        return options.pending; },
      all: (offset = 0) => { assert.match(sql, /v4_sponsor_intents/);
        return (options.rows ?? []).slice(offset, offset + 8).map((row) => ({
          ...row, route_kind: row.route_kind ?? "referral" })); },
    }) },
  } as unknown as V4SponsorLedger;
  const worker = {
    retryClose: async (key: string) => { calls.push(`retry:${key}`);
      return { kind: "submitted", closeKey: key, signature: "saved" }; },
    closeSponsoredBet: async (key: string, message: Buffer) => {
      calls.push(`close:${key}`);
      const tx = Transaction.populate(Message.from(message));
      assert.equal(tx.feePayer?.toBase58(), sponsor.toBase58());
      assert.equal(tx.instructions.length, 1);
      assert.equal(tx.instructions[0]?.programId.toBase58(), program.toBase58());
      assert.equal(tx.instructions[0]?.keys[0]?.pubkey.toBase58(), bet.toBase58());
      const route = options.rows?.find((row) => row.intent_key === key)?.route_kind;
      const action = route === "unbound" ? "close_play_bet" :
        "close_referral_play_bet_v4";
      assert.deepEqual(tx.instructions[0]?.data, createHash("sha256")
        .update(`global:${action}`).digest().subarray(0, 8));
      return await options.close?.(key) ??
        { kind: "submitted", closeKey: key, signature: "new" };
    },
  } as unknown as V4SponsorSerialWorker;
  const rpc = {
    getSlot: async () => options.slot ?? 216_601,
    getLatestBlockhashAndContext: async () => ({ context: { slot: options.slot ?? 216_601 },
      value: { blockhash: hash, lastValidBlockHeight: 500 } }),
  };
  return { keeper: new V4SponsorCloseMaintenance(ledger, worker, rpc), calls };
}

test("an uncertain signed close is retried before any new close is signed", async () => {
  const f = fixture({ pending: { close_key: "saved-close", status: "signed" },
    rows: [{ intent_key: "other", play_bet_address: bet.toBase58(),
      finalized_slot: "600" }] });
  const result = await f.keeper.runOnce();
  assert.equal(result.kind, "retry");
  assert.deepEqual(f.calls, ["retry:saved-close"]);
});

test("an in-flight unsigned close cannot be re-signed by maintenance", async () => {
  const f = fixture({ pending: { close_key: "unsigned", status: "reserved_unsigned" } });
  assert.equal((await f.keeper.runOnce()).kind, "waiting");
  assert.deepEqual(f.calls, []);
});

test("close maintenance waits for retention and treats an early terminal proof as retryable", async () => {
  const rows = [{ intent_key: "placed", play_bet_address: bet.toBase58(),
    finalized_slot: "600" }];
  const early = fixture({ rows, slot: 216_599 });
  assert.equal((await early.keeper.runOnce()).kind, "waiting");
  assert.deepEqual(early.calls, []);
  const later = fixture({ rows, close: async () => {
    throw new V4CloseNotReadyError("terminal PlayBet before retention");
  } });
  assert.equal((await later.keeper.runOnce()).kind, "waiting");
  assert.deepEqual(later.calls, ["close:placed"]);
});

test("eligible close message has the sponsor payer and exact reviewed accounts", async () => {
  const f = fixture({ rows: [{ intent_key: "placed",
    play_bet_address: bet.toBase58(), finalized_slot: "600" }] });
  const result = await f.keeper.runOnce();
  assert.equal(result.kind, "close");
  assert.deepEqual(f.calls, ["close:placed"]);
});

test("unbound maintenance builds the legacy PlayBet close instruction", async () => {
  const f = fixture({ rows: [{ intent_key: "unbound",
    route_kind: "unbound", play_bet_address: bet.toBase58(),
    finalized_slot: "600" }] });
  assert.equal((await f.keeper.runOnce()).kind, "close");
  assert.deepEqual(f.calls, ["close:unbound"]);
});

test("an old unready page does not starve a later eligible close", async () => {
  const rows = Array.from({ length: 9 }, (_, index) => ({
    intent_key: `placed-${index}`, play_bet_address: bet.toBase58(),
    finalized_slot: "600",
  }));
  const f = fixture({ rows, close: async (key) => {
    if (key !== "placed-8") throw new V4CloseNotReadyError("still unsettled");
    return { kind: "submitted", closeKey: key, signature: "new" };
  } });
  assert.equal((await f.keeper.runOnce()).kind, "waiting");
  const result = await f.keeper.runOnce();
  assert.equal(result.kind, "close");
  assert.equal(f.calls.at(-1), "close:placed-8");
});
