import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PublicKey, type AccountInfo, type Connection } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH } from "./cluster.ts";
import { loadV4DeploymentReview, loadV4GameActivation,
  verifyV4UnboundSponsorCapabilities,
  type V4ActivationPins }
  from "./v4-game-activation.ts";

const programId = new PublicKey("9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB");
const sponsor = new PublicKey("13a4gQmKp2vcgvH2QFniZ65Ui9Wsc9ZSvpikEpsH6i4u");
const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const programDataAddress = PublicKey.findProgramAddressSync([
  programId.toBytes(),
], loader)[0];
const idlBytes = readFileSync(new URL(
  "../../../../review-candidates/v4-devnet-2026-09-27/crash_bankroll.devnet.json",
  import.meta.url));
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const programDataBytes = Buffer.alloc(80, 9);
programDataBytes.writeUInt32LE(3, 0);
programDataBytes.writeBigUInt64LE(50n, 4);
const programBytes = Buffer.alloc(36);
programBytes.writeUInt32LE(2, 0);
programDataAddress.toBuffer().copy(programBytes, 4);
const pins: V4ActivationPins = {
  enabled: true, network: "devnet", programId: programId.toBase58(),
  programDataSha256: sha256(programDataBytes), idlSha256: sha256(idlBytes),
  campaignIdHash: "11".repeat(32), policyHash: "22".repeat(32),
  allowMainnetTransactions: false,
};
const account = (data: Buffer, executable: boolean): AccountInfo<Buffer> => ({
  data, owner: loader, executable, lamports: 1, rentEpoch: 0,
});
function fixture(overrides: {
  pins?: Partial<V4ActivationPins>;
  genesisHash?: string;
  programOwner?: PublicKey;
  programData?: Uint8Array;
  placement?: Record<string, unknown>;
  cashout?: Record<string, unknown>;
  unbound?: Record<string, unknown>;
} = {}) {
  const capability = { version: 4, enabled: true,
    programId: pins.programId, genesisHash: DEVNET_GENESIS_HASH,
    sponsor: sponsor.toBase58(), programDataSha256: pins.programDataSha256,
    idlSha256: pins.idlSha256 };
  const calls: string[] = [];
  const fetcher: typeof fetch = async (url) => {
    calls.push(String(url));
    const body = String(url).endsWith("/unbound-placement-capabilities")
      ? { ...capability, ...overrides.unbound }
      : String(url).endsWith("/placement-capabilities")
      ? { ...capability, ...overrides.placement }
      : { ...capability, ...overrides.cashout };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const connection = {
    getGenesisHash: async () => overrides.genesisHash ?? DEVNET_GENESIS_HASH,
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[], options: unknown) => {
      assert.deepEqual(keys.map((key) => key.toBase58()), [
        programId.toBase58(), programDataAddress.toBase58(),
      ]);
      assert.deepEqual(options, { commitment: "finalized" });
      return { context: { slot: 100 }, value: [
        { ...account(programBytes, true),
          owner: overrides.programOwner ?? loader },
        account(Buffer.from(overrides.programData ?? programDataBytes), false),
      ] };
    },
  } as Pick<Connection, "getGenesisHash" | "getMultipleAccountsInfoAndContext">;
  const input = { connection, engineUrl: "http://localhost:8788",
    idlBytes, pins: { ...pins, ...overrides.pins }, fetcher };
  return { input, calls };
}

test("exact deployment, IDL, network, and both gateways form one review", async () => {
  const { input, calls } = fixture();
  const result = await loadV4GameActivation(input);
  assert.equal(result.review.reviewedProgramDataSha256, pins.programDataSha256);
  assert.equal(result.review.reviewedIdlSha256, pins.idlSha256);
  assert.equal(result.review.genesisHash, DEVNET_GENESIS_HASH);
  assert.equal(result.sponsor.toBase58(), sponsor.toBase58());
  assert.equal(result.finalizedSlot, 100);
  assert.equal(calls.length, 2);
});

test("a finalized ProgramData deployed at slot zero remains valid", async () => {
  const initial = Buffer.from(programDataBytes);
  initial.writeBigUInt64LE(0n, 4);
  const pin = sha256(initial);
  const { input } = fixture({ programData: initial,
    pins: { programDataSha256: pin },
    placement: { programDataSha256: pin },
    cashout: { programDataSha256: pin } });
  assert.equal((await loadV4GameActivation(input)).review.reviewedProgramDataSha256,
    pin);
});

test("missing release switch or malformed pins fail before contacting gateways", async () => {
  for (const partial of [
    { enabled: false }, { programDataSha256: "" },
    { programDataSha256:
      "ebefa5f8bb2f808e482008de0e934dae74155bc0feb9b48ed87e820b42ea3f03" },
    { idlSha256: "ff".repeat(32) }, { policyHash: "00".repeat(32) },
  ]) {
    const { input, calls } = fixture({ pins: partial });
    await assert.rejects(loadV4GameActivation(input));
    assert.equal(calls.length, 0);
  }
});

test("V2 or unreviewed ProgramData cannot activate V4", async () => {
  for (const changes of [
    { programOwner: sponsor },
    { programData: Buffer.from(programDataBytes).fill(3, 40) },
    { genesisHash: "unexpected" },
  ]) {
    const { input, calls } = fixture(changes);
    await assert.rejects(loadV4GameActivation(input));
    assert.equal(calls.length, 0);
  }
});

test("one disabled or mismatched sponsor route fails closed", async () => {
  for (const changes of [
    { placement: { enabled: false } },
    { cashout: { enabled: false } },
    { cashout: { sponsor: programId.toBase58() } },
    { placement: { programDataSha256: "aa".repeat(32) } },
    { cashout: { idlSha256: "bb".repeat(32) } },
  ]) {
    await assert.rejects(loadV4GameActivation(fixture(changes).input));
  }
});

test("sponsor outage does not block the reviewed owner recovery identity", async () => {
  const { input } = fixture({ placement: { enabled: false },
    cashout: { enabled: false } });
  await assert.rejects(loadV4GameActivation(input));
  const recovery = await loadV4DeploymentReview(input);
  assert.equal(recovery.review.programId.toBase58(), programId.toBase58());
  assert.equal(recovery.review.reviewedProgramDataSha256,
    pins.programDataSha256);
});

test("engine origin is restricted before any capability request", async () => {
  const { input, calls } = fixture();
  await assert.rejects(loadV4GameActivation({ ...input,
    engineUrl: "https://example.com/relay?token=secret" }));
  assert.equal(calls.length, 0);
});

test("unbound activation remains available while paid placement is disabled", async () => {
  const ready = fixture({ placement: { enabled: false,
    reason: "V4 placement has not been enabled on this deployment" } });
  const deployment = await loadV4DeploymentReview(ready.input);
  const activation = await verifyV4UnboundSponsorCapabilities(deployment,
    ready.input.engineUrl, ready.input.fetcher);
  assert.equal(activation.sponsor.toBase58(), sponsor.toBase58());
  assert.equal(ready.calls.length, 2);
  assert.ok(ready.calls.some((url) =>
    url.endsWith("/unbound-placement-capabilities")));
  assert.ok(ready.calls.every((url) =>
    !url.endsWith("/placement-capabilities") ||
    url.endsWith("/unbound-placement-capabilities")));
  await assert.rejects(loadV4GameActivation(ready.input),
    /Invite play is not open yet/);
  for (const unbound of [{ enabled: false },
    { sponsor: programId.toBase58() },
    { idlSha256: "00".repeat(32) }]) {
    const f = fixture({ unbound });
    await assert.rejects(verifyV4UnboundSponsorCapabilities(
      await loadV4DeploymentReview(f.input),
      f.input.engineUrl, f.input.fetcher), /disabled or differs/);
  }
  const cashoutOff = fixture({ placement: { enabled: false },
    cashout: { enabled: false } });
  await assert.rejects(verifyV4UnboundSponsorCapabilities(
    await loadV4DeploymentReview(cashoutOff.input),
    cashoutOff.input.engineUrl, cashoutOff.input.fetcher),
  /disabled or differs/);
});
