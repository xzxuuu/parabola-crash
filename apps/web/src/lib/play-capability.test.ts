import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { BN, BorshAccountsCoder, type Idl } from "@coral-xyz/anchor";
import { PublicKey } from "@solana/web3.js";
import { assertPlayCapability, assertPlayIdl, bindPlayPreviewIdl, parsePlayCapability } from "./play-capability.ts";

const programId = new PublicKey("5h1JXxJmqywbq1sPJipTTNWrwje9zPDb7BajcYhGFqEX");
const sponsor = new PublicKey("11111111111111111111111111111111");
const response = { version: 2, enabled: true, reason: "", programId: programId.toBase58(), genesisHash: "devnet-genesis", sponsor: sponsor.toBase58() };

test("Play Balance capability requires an exact program and network match", () => {
  const capability = parsePlayCapability(response);
  assert.equal(assertPlayCapability(capability, programId, "devnet-genesis").toBase58(), sponsor.toBase58());
  assert.throws(() => assertPlayCapability(capability, programId, "another-network"), /do not match/);
  assert.throws(() => assertPlayCapability({ ...capability, enabled: false, reason: "V2 not deployed" }, programId, "devnet-genesis"), /V2 not deployed/);
  assert.equal(parsePlayCapability({ version: 2, enabled: false, reason: "V2 not deployed", programId: "", genesisHash: "", sponsor: "" }).reason, "V2 not deployed");
  assert.throws(() => parsePlayCapability({ ...response, sponsor: "not-a-key" }), /invalid program or sponsor/);
  assert.throws(() => parsePlayCapability({ ...response, enabled: "true" }), /incomplete/);
});

const generatedIdl = new URL("../../../../packages/idl/crash_bankroll.v2.preview.json", import.meta.url);
test("generated V2 IDL covers every Play Balance action and account", { skip: !existsSync(generatedIdl) }, () => {
  const idl = JSON.parse(readFileSync(generatedIdl, "utf8")) as Idl;
  assert.doesNotThrow(() => assertPlayIdl(idl));
  assert.throws(() => assertPlayIdl({ ...idl, instructions: idl.instructions.filter((instruction) => instruction.name !== "request_play_cashout") }), /does not include/);
  assert.throws(() => assertPlayIdl({ ...idl, instructions: idl.instructions.map((instruction) => instruction.name === "fund_play"
    ? { ...instruction, discriminator: [0, 0, 0, 0, 0, 0, 0, 0] } : instruction) }), /unexpected fund_play/);
});

test("localnet preview ABI binds to Devnet only after capability and genesis verification", { skip: !existsSync(generatedIdl) }, () => {
  const idl = JSON.parse(readFileSync(generatedIdl, "utf8")) as Idl;
  const devnetProgram = new PublicKey("9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB");
  assert.notEqual(idl.address, devnetProgram.toBase58());
  const capability = parsePlayCapability({ ...response, programId: devnetProgram.toBase58() });
  const bound = bindPlayPreviewIdl(idl, capability, devnetProgram, "devnet-genesis");
  assert.equal(bound.address, devnetProgram.toBase58());
  assert.equal(idl.address, programId.toBase58(), "the fixture IDL must not be mutated");
  assert.throws(() => bindPlayPreviewIdl(idl, capability, devnetProgram, "wrong-genesis"), /do not match/);
  assert.throws(() => bindPlayPreviewIdl(idl, capability, programId, "devnet-genesis"), /do not match/);
  assert.throws(() => bindPlayPreviewIdl(idl, { ...capability, enabled: false }, devnetProgram, "devnet-genesis"), /unavailable/);
});

test("PlayBet owner scan offsets match the generated V2 account layout", { skip: !existsSync(generatedIdl) }, async () => {
  const idl = JSON.parse(readFileSync(generatedIdl, "utf8")) as Idl;
  const coder = new BorshAccountsCoder(idl);
  const player = new PublicKey("SysvarC1ock11111111111111111111111111111111");
  const data = await coder.encode("PlayBet", {
    round: programId, player, delegate: sponsor, rent_payer: sponsor,
    stake: new BN(10_000_000), max_cashout_bps: 20_000, max_payout: new BN(20_000_000),
    requested_bps: 0, cashout_slot: new BN(0), payout: new BN(0), settled_slot: new BN(0), settled: false, bump: 1,
  });
  assert.equal(data.length, 186);
  assert.deepEqual(data.subarray(40, 72), player.toBuffer());
  assert.equal(data[184], 0);
});
