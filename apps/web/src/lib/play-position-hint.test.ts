import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@solana/web3.js";
import { forgetPlayPositionHint, readPlayPositionHint, rememberPlayPositionHint } from "./play-position-hint.ts";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem(key: string) { return values.get(key) ?? null; },
    setItem(key: string, value: string) { values.set(key, value); },
    removeItem(key: string) { values.delete(key); },
    get raw() { return [...values.values()][0] ?? null; },
    set raw(value: string | null) { values.clear(); if (value !== null) values.set("parabola-play-position-hints-v1", value); },
  };
}

test("a saved round hint is bound to owner, program, and genesis", () => {
  const storage = memoryStorage();
  const owner = Keypair.generate().publicKey;
  const otherOwner = Keypair.generate().publicKey;
  const program = Keypair.generate().publicKey;
  const otherProgram = Keypair.generate().publicKey;
  rememberPlayPositionHint(owner, program, "devnet-genesis", "27", storage);
  assert.equal(readPlayPositionHint(owner, program, "devnet-genesis", storage), "27");
  assert.equal(readPlayPositionHint(otherOwner, program, "devnet-genesis", storage), null);
  assert.equal(readPlayPositionHint(owner, otherProgram, "devnet-genesis", storage), null);
  assert.equal(readPlayPositionHint(owner, program, "other-genesis", storage), null);
  forgetPlayPositionHint(owner, program, "devnet-genesis", "27", storage);
  assert.equal(readPlayPositionHint(owner, program, "devnet-genesis", storage), null);
});

test("invalid or malformed storage cannot supply a round hint", () => {
  const storage = memoryStorage();
  const owner = Keypair.generate().publicKey;
  const program = Keypair.generate().publicKey;
  rememberPlayPositionHint(owner, program, "genesis", "18446744073709551616", storage);
  assert.equal(readPlayPositionHint(owner, program, "genesis", storage), null);
  storage.raw = "not json";
  assert.equal(readPlayPositionHint(owner, program, "genesis", storage), null);
  storage.raw = JSON.stringify([{ owner: owner.toBase58(), program: program.toBase58(),
    genesis: "genesis", roundId: "00027", savedAt: Date.now() }]);
  assert.equal(readPlayPositionHint(owner, program, "genesis", storage), null);
});

test("a later attempted placement replaces only that wallet's bounded hint", () => {
  const storage = memoryStorage();
  const program = Keypair.generate().publicKey;
  const owner = Keypair.generate().publicKey;
  const second = Keypair.generate().publicKey;
  rememberPlayPositionHint(owner, program, "genesis", "7", storage);
  rememberPlayPositionHint(second, program, "genesis", "8", storage);
  rememberPlayPositionHint(owner, program, "genesis", "9", storage);
  assert.equal(readPlayPositionHint(owner, program, "genesis", storage), "9");
  assert.equal(readPlayPositionHint(second, program, "genesis", storage), "8");
  assert.ok((storage.raw?.length ?? 0) < 4096);
});
