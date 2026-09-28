import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { type AccountInfo, type Connection, Keypair, PublicKey, SystemProgram }
  from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "../src/cluster.ts";
import { createSourceOnlyV4SponsorRuntime }
  from "../src/referral-v4-runtime.ts";
import { initializeSourceOnlyV4SponsorJournal }
  from "../src/referral-v4-sponsor-bootstrap.ts";
import { V4SponsorLedger, V4_UNBOUND_CAMPAIGN }
  from "../src/referral-v4-sponsor-ledger.ts";
import { EngineStore } from "../src/store.ts";
import { ReferralService } from "../src/referrals.ts";
import { assertV4BindingAbi, attachSourceOnlyV4ControllerApi,
  createSourceOnlyV4CutoverRuntime }
  from "../src/v4-cutover-runtime.ts";
import { assertV4SharedRoundGatewayAbi } from "../src/solana.ts";

const bundle = new URL("../../../review-candidates/v4-devnet-2026-09-27/",
  import.meta.url);
const idlBytes = readFileSync(new URL("crash_bankroll.devnet.json", bundle));
const elf = readFileSync(new URL("crash_bankroll.so", bundle));
const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const programId = new PublicKey(DEVNET_PROGRAM_ID);
const dataAddress = PublicKey.findProgramAddressSync([programId.toBuffer()], loader)[0];
const [vaultAddress, vaultBump] = PublicKey.findProgramAddressSync([
  Buffer.from("vault")], programId);
const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const headerHash = Keypair.generate().publicKey.toBase58();
const previousHeaderHash = Keypair.generate().publicKey.toBase58();

test("V4 invite binding ABI matches the wallet instruction builder", () => {
  assert.doesNotThrow(() => assertV4BindingAbi(idlBytes, programId));
  const altered = JSON.parse(idlBytes.toString("utf8")) as {
    instructions: Array<{ name: string; accounts: Array<{ signer?: boolean }> }> };
  const binding = altered.instructions.find((item) => item.name === "bind_referrer");
  assert.ok(binding);
  binding.accounts[1]!.signer = false;
  assert.throws(() => assertV4BindingAbi(Buffer.from(JSON.stringify(altered)),
    programId), /binding instruction differs/);
});

test("V4 candidate preserves the shared round gateway ABI and legacy layouts", () => {
  assert.doesNotThrow(() => assertV4SharedRoundGatewayAbi(idlBytes,
    programId.toBase58()));
  const changedRound = JSON.parse(idlBytes.toString("utf8"));
  changedRound.instructions.find((item: { name: string }) =>
    item.name === "open_round").accounts[3].writable = false;
  assert.throws(() => assertV4SharedRoundGatewayAbi(
    Buffer.from(JSON.stringify(changedRound)), programId.toBase58()),
  /shared round gateway ABI differs/);
  const changedAccount = JSON.parse(idlBytes.toString("utf8"));
  changedAccount.types.find((item: { name: string }) =>
    item.name === "PlayBet").type.fields.pop();
  assert.throws(() => assertV4SharedRoundGatewayAbi(
    Buffer.from(JSON.stringify(changedAccount)), programId.toBase58()),
  /shared round gateway ABI differs/);
});

function rpc(endpoint: string, program: AccountInfo<Buffer>,
  data: AccountInfo<Buffer>, vault: AccountInfo<Buffer>): Connection {
  return {
    rpcEndpoint: endpoint,
    async getGenesisHash() { return DEVNET_GENESIS_HASH; },
    async getAccountInfo(address: PublicKey, commitment?: string) {
      assert.equal(commitment, "finalized");
      if (address.equals(programId)) return program;
      if (address.equals(dataAddress)) return data;
      if (address.equals(vaultAddress)) return vault;
      return null;
    },
    async getSlot(commitment?: string) {
      assert.equal(commitment, "finalized");
      return 500_000;
    },
    async getFirstAvailableBlock() { return 100_000; },
    async getSignaturesForAddress() { return []; },
    async getBlocks() { return [499_998]; },
    async getBlock() { return { blockhash: headerHash,
      previousBlockhash: previousHeaderHash, parentSlot: 499_997,
      blockHeight: 400_000 }; },
    async sendRawTransaction() { throw new Error("unexpected broadcast"); },
  } as unknown as Connection;
}

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "v4-runtime-"));
  const sponsor = Keypair.generate();
  const operator = Keypair.generate();
  const keyPath = join(directory, "sponsor.json");
  writeFileSync(keyPath, JSON.stringify(Array.from(sponsor.secretKey)),
    { mode: 0o600 });
  const programBytes = Buffer.alloc(36);
  programBytes.writeUInt32LE(2, 0);
  dataAddress.toBuffer().copy(programBytes, 4);
  const dataBytes = Buffer.concat([Buffer.alloc(45), elf, Buffer.alloc(16)]);
  dataBytes.writeUInt32LE(3, 0);
  dataBytes.writeBigUInt64LE(123n, 4);
  dataBytes[12] = 1;
  const account = (bytes: Buffer, executable: boolean): AccountInfo<Buffer> =>
    ({ data: bytes, owner: loader, executable, lamports: 1, rentEpoch: 0 });
  const program = account(programBytes, true);
  const data = account(dataBytes, false);
  const vaultBytes = Buffer.alloc(198);
  createHash("sha256").update("account:Vault").digest().copy(vaultBytes, 0, 0, 8);
  operator.publicKey.toBuffer().copy(vaultBytes, 40);
  vaultBytes[197] = vaultBump;
  const vault: AccountInfo<Buffer> = { data: vaultBytes, owner: programId,
    executable: false, lamports: 1, rentEpoch: 0 };
  const primary = rpc("https://one.example/rpc", program, data, vault);
  const audit = rpc("https://two.example/rpc", program, data, vault);
  const campaignIdHash = createHash("sha256").update("campaign").digest();
  const policyHash = createHash("sha256").update("policy").digest();
  const escrow = PublicKey.findProgramAddressSync([
    Buffer.from("referral_escrow_v4"), campaignIdHash,
  ], programId)[0].toBase58();
  const input = { providers: [primary, audit] as const,
    archivalProviders: [primary, audit] as const,
    programDataSha256: digest(dataBytes), idlBytes: Uint8Array.from(idlBytes),
    journalPath: join(directory, "sponsor.sqlite"),
    sponsorKeyPath: keyPath, sponsor: sponsor.publicKey.toBase58(),
    limits: { rollingDayPermanentLamports: 100_000n,
      outstandingPlayBetRentLamports: 100_000n,
      minimumWalletReserveLamports: 100n,
      uniqueOwnersPerEpoch: 10, uniqueOwnersPerReferrerEpoch: 10,
      ownerActionsPerWindow: 10, referrerActionsPerWindow: 10,
      globalActionsPerWindow: 10, actionWindowMs: 60_000,
      campaigns: { [escrow]: { permanentLamports: 100_000n } } },
    campaignIdHash, policyHash,
    cashoutReview: { minimumSponsorReserveLamports: 100n } };
  return { directory, input, keyPath, data, vault, operator };
}

test("source-only V4 runtime assembles one journal and matched gateways after deployment review", async () => {
  const f = fixture();
  try {
    const runtime = await createSourceOnlyV4SponsorRuntime(f.input);
    try {
      assert.deepEqual(runtime.placement.capabilities(),
        runtime.cashout.capabilities());
      assert.equal(runtime.placement.capabilities().sponsor, f.input.sponsor);
      assert.equal(runtime.unboundPlacement, null,
        "unbound ingress must require an explicit private campaign cap");
      assert.equal(runtime.retentionAtStartup.status, "healthy");
      assert.equal((await runtime.closeMaintenance.runOnce()).kind, "idle");
      await assert.rejects(createSourceOnlyV4SponsorRuntime(f.input),
        /already active or lock is unavailable/);
    } finally { runtime.close(); }
    const reopened = await createSourceOnlyV4SponsorRuntime(f.input);
    await reopened.shutdown();
    assert.equal(reopened.admissionOpen(), false);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("source-only V4 runtime admits unbound route only with its own campaign cap", async () => {
  const f = fixture();
  try {
    f.input.limits.campaigns[V4_UNBOUND_CAMPAIGN] = {
      permanentLamports: 20_000n,
    };
    const runtime = await createSourceOnlyV4SponsorRuntime(f.input);
    try {
      assert.ok(runtime.unboundPlacement);
      assert.deepEqual(runtime.unboundPlacement.capabilities(),
        runtime.cashout.capabilities());
    } finally { await runtime.shutdown(); }
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("first-time sponsor journal bootstrap publishes once for an unfunded new key", async () => {
  const f = fixture();
  try {
    const result = await initializeSourceOnlyV4SponsorJournal(f.input);
    assert.equal(result.sponsor, f.input.sponsor);
    assert.ok(existsSync(f.input.journalPath));
    assert.ok(existsSync(result.markerPath));
    assert.ok(!existsSync(`${f.input.journalPath}-wal`));
    const runtime = await createSourceOnlyV4SponsorRuntime(f.input);
    await runtime.shutdown();
    await assert.rejects(initializeSourceOnlyV4SponsorJournal(f.input),
      /existing journal, lock, or marker/);
    rmSync(f.input.journalPath);
    rmSync(`${f.input.journalPath}.worker-lock.sqlite`);
    await assert.rejects(initializeSourceOnlyV4SponsorJournal(f.input),
      /existing journal, lock, or marker/,
      "a surviving key marker must block bootstrap after journal loss");
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("bootstrap refuses sponsor wallet history before creating a journal", async () => {
  const f = fixture();
  try {
    const primary = { ...f.input.providers[0],
      getSignaturesForAddress: async () => [{ signature: "prior" }] } as
      unknown as Connection;
    await assert.rejects(initializeSourceOnlyV4SponsorJournal({ ...f.input,
      providers: [primary, f.input.providers[1]] }),
    /new and unfunded/);
    assert.ok(!existsSync(f.input.journalPath));
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("bootstrap abandons staging if the sponsor becomes funded before publication", async () => {
  const f = fixture();
  try {
    let sponsorReads = 0;
    const base = f.input.providers[0];
    const primary = { ...base,
      getAccountInfo: async (address: PublicKey,
        commitment?: Parameters<Connection["getAccountInfo"]>[1]) => {
        if (address.toBase58() === f.input.sponsor && ++sponsorReads === 2) {
          return { data: Buffer.alloc(0), owner: SystemProgram.programId,
            executable: false, lamports: 1, rentEpoch: 0 };
        }
        return base.getAccountInfo(address, commitment);
      } } as Connection;
    await assert.rejects(initializeSourceOnlyV4SponsorJournal({ ...f.input,
      providers: [primary, f.input.providers[1]] }), /new and unfunded/);
    assert.ok(!existsSync(f.input.journalPath));
    assert.ok(!existsSync(`${f.input.sponsorKeyPath}.v4-journal-initialized`));
    assert.ok(!readdirSync(f.directory).some((name) => name.includes(".bootstrap-")));
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("recovery mode accepts exact recovery halts but never opens placement admission", async () => {
  const f = fixture();
  try {
    const initial = await createSourceOnlyV4SponsorRuntime(f.input);
    await initial.shutdown();
    const identity = { genesisHash: DEVNET_GENESIS_HASH,
      programId: DEVNET_PROGRAM_ID, programDataSha256: f.input.programDataSha256,
      sponsor: f.input.sponsor };
    let journal = new V4SponsorLedger(f.input.journalPath, identity,
      f.input.limits);
    journal.reserve({ campaign: Object.keys(f.input.limits.campaigns)[0]!,
      round: Keypair.generate().publicKey.toBase58(),
      owner: Keypair.generate().publicKey.toBase58(),
      referrer: Keypair.generate().publicKey.toBase58(),
      playBetAddress: Keypair.generate().publicKey.toBase58(),
      ownerVolumeAddress: Keypair.generate().publicKey.toBase58(),
      epochIndex: 1n, message: Buffer.from([1]),
      lastValidBlockHeight: 500_100n, firstOwnerInEpoch: false,
      ownerRentLamports: 0n, playBetRentLamports: 100n,
      maximumFeeLamports: 5n, observedSponsorBalanceLamports: 10_000n,
      observedSlot: 499_999n, observedBlockHeight: 400_001n,
      finalizedFloorSlot: 499_998n,
      finalizedFloorBlockHeight: 400_000n,
      finalizedFloorBlockhash: headerHash }, Date.now());
    journal.close();
    const recovery = await createSourceOnlyV4SponsorRuntime({ ...f.input,
      recoveryMode: true });
    assert.equal(recovery.admissionOpen(), false);
    assert.ok(recovery.recovery);
    assert.equal((await recovery.recovery.runOnce("receipt")).kind, "needs_absence");
    await recovery.shutdown();
    journal = new V4SponsorLedger(f.input.journalPath, identity,
      f.input.limits);
    journal.halt("provider disagreement requires manual review");
    journal.close();
    await assert.rejects(createSourceOnlyV4SponsorRuntime({ ...f.input,
      recoveryMode: true }), /requires reconciliation/);
    journal = new V4SponsorLedger(f.input.journalPath, identity,
      f.input.limits);
    journal.halt("V4 sponsor absence proof in progress; pending intent remains held");
    journal.close();
    const resumedProof = await createSourceOnlyV4SponsorRuntime({ ...f.input,
      recoveryMode: true });
    assert.equal(resumedProof.admissionOpen(), false);
    await resumedProof.shutdown();
    (f.input.archivalProviders[1] as unknown as {
      getFirstAvailableBlock: () => Promise<number>;
    }).getFirstAvailableBlock = async () => 499_000;
    const shallowRecovery = await createSourceOnlyV4SponsorRuntime({ ...f.input,
      recoveryMode: true });
    assert.equal(shallowRecovery.retentionAtStartup.status, "blocked");
    assert.equal(shallowRecovery.admissionOpen(), false);
    await shallowRecovery.shutdown();
    await assert.rejects(createSourceOnlyV4SponsorRuntime(f.input),
      /recovery window is not healthy/);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("source-only V4 runtime fails before gateway on wrong key and releases worker lock", async () => {
  const f = fixture();
  try {
    const correctKey = readFileSync(f.keyPath);
    writeFileSync(f.keyPath, JSON.stringify(Array.from(Keypair.generate().secretKey)),
      { mode: 0o600 });
    await assert.rejects(createSourceOnlyV4SponsorRuntime(f.input),
      /differs from journal sponsor/);
    writeFileSync(f.keyPath, correctKey, { mode: 0o600 });
    const recovered = await createSourceOnlyV4SponsorRuntime(f.input);
    recovered.close();
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("source-only V4 runtime cannot create a sponsor journal against V2 code", async () => {
  const f = fixture();
  try {
    f.data.data[45] ^= 1;
    f.input.programDataSha256 = digest(f.data.data);
    await assert.rejects(createSourceOnlyV4SponsorRuntime(f.input),
      /same staged executable/);
    assert.equal(existsSync(f.input.journalPath), false);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("source-only V4 runtime pins caller bytes before asynchronous deployment reads", async () => {
  const f = fixture();
  try {
    const startup = createSourceOnlyV4SponsorRuntime(f.input);
    f.input.idlBytes.fill(0);
    f.input.campaignIdHash.fill(0);
    f.input.policyHash.fill(0);
    const runtime = await startup;
    try {
      assert.equal(runtime.placement.capabilities().idlSha256,
        digest(idlBytes));
      assert.deepEqual(runtime.placement.capabilities(),
        runtime.cashout.capabilities());
    } finally { runtime.close(); }
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("source-only V4 runtime rejects a shallow archival provider before creating a journal", async () => {
  const f = fixture();
  try {
    (f.input.archivalProviders[1] as unknown as {
      getFirstAvailableBlock: () => Promise<number>;
    }).getFirstAvailableBlock = async () => 499_000;
    await assert.rejects(createSourceOnlyV4SponsorRuntime(f.input),
      /recovery window is not healthy/);
    assert.equal(existsSync(f.input.journalPath), false);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("source-only V4 runtime rechecks retention with journal floors before opening admission", async () => {
  const f = fixture();
  try {
    let reads = 0;
    (f.input.archivalProviders[1] as unknown as {
      getFirstAvailableBlock: () => Promise<number>;
    }).getFirstAvailableBlock = async () => ++reads === 1 ? 100_000 : 499_000;
    await assert.rejects(createSourceOnlyV4SponsorRuntime(f.input),
      /recovery window is not healthy/);
    assert.equal(reads, 2);
    assert.equal(existsSync(f.input.journalPath), true);
    (f.input.archivalProviders[1] as unknown as {
      getFirstAvailableBlock: () => Promise<number>;
    }).getFirstAvailableBlock = async () => 100_000;
    const recovered = await createSourceOnlyV4SponsorRuntime(f.input);
    recovered.close();
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("source-only V4 runtime redacts archival transport errors", async () => {
  const f = fixture();
  try {
    (f.input.archivalProviders[1] as unknown as {
      getFirstAvailableBlock: () => Promise<number>;
    }).getFirstAvailableBlock = async () => {
      throw new Error("https://two.example/rpc?api-key=secret-value");
    };
    await assert.rejects(createSourceOnlyV4SponsorRuntime(f.input), (error) =>
      error instanceof Error &&
      error.message === "V4 runtime archival retention evidence is unavailable");
    assert.equal(existsSync(f.input.journalPath), false);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("source-only V4 runtime pauses placement when archival block headers diverge", async () => {
  const f = fixture();
  try {
    let mismatch = false;
    (f.input.archivalProviders[1] as unknown as {
      getBlock: () => Promise<object>;
    }).getBlock = async () => ({ blockhash: mismatch
      ? Keypair.generate().publicKey.toBase58() : headerHash,
    previousBlockhash: previousHeaderHash, parentSlot: 499_997,
    blockHeight: 400_000 });
    const runtime = await createSourceOnlyV4SponsorRuntime(f.input);
    try {
      mismatch = true;
      await assert.rejects(runtime.refreshRetention(),
        /retention evidence is unavailable/);
      assert.equal(runtime.admissionOpen(), false);
      assert.equal(runtime.placement.capabilities().enabled, false);
      mismatch = false;
      assert.equal((await runtime.refreshRetention()).status, "healthy");
      assert.equal(runtime.admissionOpen(), true);
    } finally { runtime.close(); }
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("source-only V4 runtime pauses and resumes new admission as retention changes", async () => {
  const f = fixture();
  try {
    let first = 100_000;
    (f.input.archivalProviders[1] as unknown as {
      getFirstAvailableBlock: () => Promise<number>;
    }).getFirstAvailableBlock = async () => first;
    const runtime = await createSourceOnlyV4SponsorRuntime(f.input);
    try {
      assert.equal(runtime.admissionOpen(), true);
      first = 499_000;
      assert.equal((await runtime.refreshRetention()).status, "blocked");
      assert.equal(runtime.admissionOpen(), false);
      assert.equal(runtime.placement.capabilities().enabled, false);
      first = 100_000;
      assert.equal((await runtime.refreshRetention()).status, "healthy");
      assert.equal(runtime.admissionOpen(), true);
      assert.equal(runtime.placement.capabilities().enabled, true);
    } finally { runtime.close(); }
    assert.equal(runtime.admissionOpen(), false);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("V4 cutover assembles matched settlement and sponsor under one operator lease", async () => {
  const f = fixture();
  f.input.limits.campaigns[V4_UNBOUND_CAMPAIGN] = { permanentLamports: 100_000n };
  const store = new EngineStore(":memory:", randomBytes(32));
  const operator = f.operator;
  let leaseHeld = true;
  try {
    const runtime = await createSourceOnlyV4CutoverRuntime({
      ...f.input, store, operator,
      expectedOperatorAddress: operator.publicKey.toBase58(),
      assertLease: () => leaseHeld,
    });
    let attached: ReturnType<typeof attachSourceOnlyV4ControllerApi> | null = null;
    try {
      assert.equal(runtime.admissionOpen(), true);
      assert.equal(typeof runtime.settlement.runOnce, "function");
      assert.deepEqual(runtime.placement.capabilities(),
        runtime.cashout.capabilities());
      const gateway = {
        connection: f.input.providers[0], programId,
        operatorAddress: operator.publicKey.toBase58(),
      } as Parameters<typeof attachSourceOnlyV4ControllerApi>[0]["gateway"];
      assert.throws(() => attachSourceOnlyV4ControllerApi({ runtime, store,
        gateway: { ...gateway, connection: f.input.providers[1] },
        allowedOrigins: ["http://localhost:3000"] }),
      /gateway differs/);
      assert.throws(() => attachSourceOnlyV4ControllerApi({ runtime, store,
        gateway: { ...gateway, operatorAddress: f.input.sponsor },
        allowedOrigins: ["http://localhost:3000"] }),
      /gateway differs/);
      attached = attachSourceOnlyV4ControllerApi({ runtime, store,
        gateway, allowedOrigins: ["http://localhost:3000"],
        paidPlacementEnabled: true,
        referrals: new ReferralService(store, f.input.providers[0],
          programId, vaultAddress, "devnet") });
      assert.equal(attached.api.address(), null);
      await attached.api.listen("127.0.0.1", 0);
      try {
        const address = attached.api.address();
        assert.ok(address && typeof address !== "string");
        const response = await fetch(`http://127.0.0.1:${address.port}/api/play-v4/placement-capabilities`,
          { headers: { Origin: "http://localhost:3000" } });
        assert.equal(response.status, 200);
        assert.equal((await response.json()).programId, DEVNET_PROGRAM_ID);
        const binding = await fetch(`http://127.0.0.1:${address.port}/api/referrals/binding-capabilities`,
          { headers: { Origin: "http://localhost:3000" } });
        assert.equal(binding.status, 200);
        assert.deepEqual(await binding.json(), { version: 1, enabled: true,
          reason: "Pinned on-chain referral binding is available.",
          programId: DEVNET_PROGRAM_ID, genesisHash: DEVNET_GENESIS_HASH });
        const archival = f.input.archivalProviders[1] as unknown as {
          getFirstAvailableBlock: () => Promise<number>;
        };
        const originalFirstAvailableBlock = archival.getFirstAvailableBlock;
        archival.getFirstAvailableBlock = async () => 499_000;
        try {
          assert.equal((await runtime.refreshRetention()).status, "blocked");
          const paused = await fetch(`http://127.0.0.1:${address.port}/api/play-v4/placement-capabilities`,
            { headers: { Origin: "http://localhost:3000" } });
          assert.equal((await paused.json()).enabled, false);
        } finally { archival.getFirstAvailableBlock = originalFirstAvailableBlock; }
        assert.equal((await runtime.refreshRetention()).status, "healthy");
        assert.equal(runtime.placement.capabilities().enabled, true);
        leaseHeld = false;
        assert.equal(runtime.admissionOpen(), false);
        const leasePaused = await fetch(`http://127.0.0.1:${address.port}/api/play-v4/placement-capabilities`,
          { headers: { Origin: "http://localhost:3000" } });
        assert.equal((await leasePaused.json()).enabled, false);
        assert.equal(runtime.unboundPlacement?.capabilities().enabled, false);
        // Existing paid bets still need their cashout route while accepted
        // HTTP work drains; only new placement admission closes immediately.
        assert.equal(runtime.cashout.capabilities().enabled, true);
      } finally {
        await attached.shutdown();
        await attached.shutdown(); // Shutdown is idempotent after the HTTP server closes.
        assert.equal(runtime.admissionOpen(), false);
      }
    } finally { if (!attached) await runtime.shutdown(); }
    const reopened = await createSourceOnlyV4SponsorRuntime(f.input);
    await reopened.shutdown();
  } finally {
    store.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("V4 shutdown closes new placement admission before draining HTTP", async () => {
  const f = fixture();
  f.input.limits.campaigns[V4_UNBOUND_CAMPAIGN] = { permanentLamports: 100_000n };
  const store = new EngineStore(":memory:", randomBytes(32));
  let runtime: Awaited<ReturnType<typeof createSourceOnlyV4CutoverRuntime>> | null = null;
  let attached: ReturnType<typeof attachSourceOnlyV4ControllerApi> | null = null;
  try {
    runtime = await createSourceOnlyV4CutoverRuntime({
      ...f.input, store, operator: f.operator,
      expectedOperatorAddress: f.operator.publicKey.toBase58(),
      assertLease: () => true,
    });
    attached = attachSourceOnlyV4ControllerApi({ runtime, store,
      gateway: { connection: f.input.providers[0], programId,
        operatorAddress: f.operator.publicKey.toBase58() } as Parameters<
          typeof attachSourceOnlyV4ControllerApi>[0]["gateway"],
      allowedOrigins: ["http://localhost:3000"],
      referrals: new ReferralService(store, f.input.providers[0],
        programId, vaultAddress, "devnet"),
    });
    await attached.api.listen("127.0.0.1", 0);
    const address = attached.api.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    const paid = await fetch(`${base}/api/play-v4/placement-capabilities`);
    assert.deepEqual(await paid.json(), { version: 4, enabled: false,
      reason: "V4 placement has not been enabled on this deployment" });
    const standard = await fetch(`${base}/api/play-v4/unbound-placement-capabilities`);
    assert.equal((await standard.json()).enabled, true);
    const binding = await fetch(`${base}/api/referrals/binding-capabilities`);
    assert.equal((await binding.json()).enabled, false);
    assert.equal(runtime.placement.capabilities().enabled, true);
    const stopping = attached.shutdown();
    assert.equal(runtime.admissionOpen(), false);
    assert.equal(runtime.placement.capabilities().enabled, false);
    assert.equal(runtime.cashout.capabilities().enabled, true);
    await stopping;
  } finally {
    if (attached) await attached.shutdown();
    else await runtime?.shutdown();
    store.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("V4 cutover rejects signer mismatch before creating a sponsor journal", async () => {
  const f = fixture();
  const store = new EngineStore(":memory:", randomBytes(32));
  const operator = f.operator;
  try {
    await assert.rejects(createSourceOnlyV4CutoverRuntime({
      ...f.input, store, operator,
      expectedOperatorAddress: f.input.sponsor,
      assertLease: () => true,
    }), /distinct verified signers/);
    assert.equal(existsSync(f.input.journalPath), false);
  } finally {
    store.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("V4 cutover rejects an operator absent from the finalized Vault before journaling", async () => {
  const f = fixture();
  const store = new EngineStore(":memory:", randomBytes(32));
  const wrongOperator = Keypair.generate();
  try {
    await assert.rejects(createSourceOnlyV4CutoverRuntime({
      ...f.input, store, operator: wrongOperator,
      expectedOperatorAddress: wrongOperator.publicKey.toBase58(),
      assertLease: () => true,
    }), /finalized Vault or operator differs/);
    assert.equal(existsSync(f.input.journalPath), false);
  } finally {
    store.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("V4 cutover rejects finalized Vault disagreement between providers", async () => {
  const f = fixture();
  const store = new EngineStore(":memory:", randomBytes(32));
  const audit = f.input.providers[1] as unknown as {
    getAccountInfo: (address: PublicKey, commitment: string) =>
      Promise<AccountInfo<Buffer> | null>;
  };
  const original = audit.getAccountInfo.bind(audit);
  audit.getAccountInfo = async (address, commitment) => {
    const account = await original(address, commitment);
    if (!address.equals(vaultAddress) || !account) return account;
    const changed = Buffer.from(account.data);
    changed[184] ^= 1;
    return { ...account, data: changed };
  };
  try {
    await assert.rejects(createSourceOnlyV4CutoverRuntime({
      ...f.input, store, operator: f.operator,
      expectedOperatorAddress: f.operator.publicKey.toBase58(),
      assertLease: () => true,
    }), /finalized Vault or operator differs/);
    assert.equal(existsSync(f.input.journalPath), false);
  } finally {
    store.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("V4 cutover drains and releases sponsor worker if operator lease is lost", async () => {
  const f = fixture();
  const store = new EngineStore(":memory:", randomBytes(32));
  const operator = f.operator;
  let leaseHeld = true;
  let reads = 0;
  (f.input.archivalProviders[1] as unknown as {
    getFirstAvailableBlock: () => Promise<number>;
  }).getFirstAvailableBlock = async () => {
    if (++reads === 2) leaseHeld = false;
    return 100_000;
  };
  try {
    await assert.rejects(createSourceOnlyV4CutoverRuntime({
      ...f.input, store, operator,
      expectedOperatorAddress: operator.publicKey.toBase58(),
      assertLease: () => leaseHeld,
    }), /operator lease was lost/);
    assert.equal(reads, 2);
    const recovered = await createSourceOnlyV4SponsorRuntime(f.input);
    await recovered.shutdown();
  } finally {
    store.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});
