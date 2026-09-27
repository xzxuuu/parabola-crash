import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PublicKey } from "@solana/web3.js";
import { exitGuardPda, vaultPda } from "./solana-program.ts";

const idl = JSON.parse(readFileSync(new URL("../../../../packages/idl/crash_bankroll.json", import.meta.url), "utf8")) as {
  address: string;
  instructions: Array<{ name: string; accounts: Array<{ name: string; writable?: boolean; pda?: { seeds: Array<{ kind: string; value?: number[]; path?: string }> } }> }>;
};

test("claim account metas and ExitGuard PDA follow the tracked IDL", () => {
  const programId = new PublicKey(idl.address);
  for (const name of ["settle_bet", "refund_bet"]) {
    const instruction = idl.instructions.find((item) => item.name === name);
    assert.ok(instruction, `${name} must be in the IDL`);
    assert.deepEqual(instruction.accounts.map((account) => account.name), ["vault", "exit_guard", "round", "bet", "player"]);
    const exitGuard = instruction.accounts[1];
    assert.equal(exitGuard.writable, true);
    assert.deepEqual(exitGuard.pda?.seeds, [
      { kind: "const", value: Array.from(new TextEncoder().encode("exit_guard")) },
      { kind: "account", path: "vault" },
    ]);
  }
  const expected = PublicKey.findProgramAddressSync([new TextEncoder().encode("exit_guard"), vaultPda(programId).toBytes()], programId)[0];
  assert.equal(exitGuardPda(programId).toBase58(), expected.toBase58());
});
